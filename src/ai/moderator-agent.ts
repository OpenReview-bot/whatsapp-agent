import { createHash } from 'node:crypto';
import { consultCustomerGrounding } from '../domain/knowledge-grounding';
import { detectPromptInjection, isPoisonedMemoryCandidate } from '../domain/prompt-injection-guard';
import type { AgentDecision, AgentDraft, ChatMessage } from '../domain/types';
import { userTextMessage } from './providers/llm-provider';
import { executeWithModelFallback } from './model-fallback';
import { buildModeratorEnvelope } from './decision-envelope';
import { buildFoldContext } from '../domain/context-fold-prompt';
import { isIdentityQuestion, resolveDisclosurePolicy } from './disclosure-policy';
import { greetingButtonRoute, resolveBusinessHoursConfig } from '../domain/business-hours';
import { INTERACTIVE_SELECTION_INTENT } from '../domain/moderator-intents';
import { describeError, logEvent } from '../observability/safe-log';
import { resolveTurnPrompt, type TurnPrompt } from '../prompts/wiring';

import { isRecord } from './response-validation';
import { neutralizeUntrustedInlineText } from './context-tiers';
import { buildTemporalEnvelope, formatEnvelopeForAgent } from './temporal-guard';
import { type ModeratorTurnResult, STRICT_PERSONA_LOCK_HIERARCHY } from './moderator-agent-support';
export {
  DEFAULT_MODERATOR_PERSONA,
  DEFAULT_POLICY_CONFIG,
  STRICT_PERSONA_LOCK_HIERARCHY,
} from './moderator-agent-support';
export type { ModeratorFlywheelHooks, ModeratorTurnResult } from './moderator-agent-support';

import { ModeratorTurnPrompt } from './moderator-agent-prompt';
export class ModeratorAgent extends ModeratorTurnPrompt {
  /**
   * Processes an incoming message and determines the agent's decision and reply
   */
  async processInboundMessage(message: ChatMessage, options: { dryRun?: boolean; burstSize?: number } = {}): Promise<{
    decision: AgentDecision;
    draftCreated?: AgentDraft;
    shouldSendImmediately: boolean;
  }> {
    const result = await this.processInboundMessageTurn(message, options);
    if (!options.dryRun) {
      this.recordFlywheelTurn(message, result.decision);
      this.captureDecisionEnvelope(message, result.decision);
    }
    return result;
  }

  /**
   * #214: keep the evidence a later replay needs, at the moment of decision. A dry run is itself a
   * replay or a preview, so it records nothing. Capture never blocks or changes the reply.
   */
  private captureDecisionEnvelope(message: ChatMessage, decision: AgentDecision): void {
    if (typeof this.memoryStore.getDecisionEnvelopeStore !== 'function') return;
    try {
      this.memoryStore.getDecisionEnvelopeStore().append(buildModeratorEnvelope(message, decision, this.now()));
    } catch (error: unknown) {
      logEvent('warn', 'decision_envelope_capture_failed', { error: error instanceof Error ? error.message : 'unknown' });
    }
  }

  /** #458 slice 3: handoff + grounding-trace producers; never blocks the reply. */
  private recordFlywheelTurn(message: ChatMessage, decision: AgentDecision): void {
    if (!this.flywheel) return;
    try {
      const at = this.now();
      if (decision.action === 'human') {
        this.flywheel.onHandoff?.({
          chatId: message.chatId,
          inboundMessageId: message.id,
          reason: decision.intent,
          at,
        });
      }
      const dossier = this.memoryStore.getDossier(message.chatId);
      const factRefs = (dossier?.facts ?? []).slice(0, 64).map((fact, index) => ({
        key: fact.includes(':') ? fact.slice(0, fact.indexOf(':')).trim().slice(0, 40) || `fact-${index}` : `fact-${index}`,
        valueHash: createHash('sha256').update(fact).digest('hex').slice(0, 16),
      }));
      this.flywheel.onGroundingTrace?.({
        brandId: this.brandId ?? 'default',
        chatId: message.chatId,
        inboundMessageId: message.id,
        consultState: decision.grounding?.state ?? 'not_consulted',
        consultHits: decision.grounding?.hits ?? 0,
        consultTruncated: decision.grounding?.truncated ?? false,
        knowledgeSourceIds: (this.persona.customerKnowledgeSources ?? []).map((source) => `${source.sourceId}@${source.versionId}`),
        factRefs,
        lessonIds: this.flywheel.activeLessonIds?.() ?? [],
        ...(this.flywheel.promptVersionId?.() ? { promptVersionId: this.flywheel.promptVersionId() } : {}),
        replyHash: createHash('sha256').update(decision.replyText ?? '').digest('hex'),
        recordedAt: at,
      });
    } catch (err: unknown) {
      logEvent('warn', 'flywheel_turn_record_failed', { error: describeError(err) });
    }
  }

  private async processInboundMessageTurn(message: ChatMessage, options: { dryRun?: boolean; burstSize?: number } = {}): Promise<ModeratorTurnResult> {
    const flywheelTurnStartedAt = Date.now();
    const inboundText = message.text || message.transcription || '';

    // #459: pin the published prompt versions at turn start. A publish mid-turn
    // changes the next turn, never this one; the stamp rides the decision, any
    // draft, and the usage-ledger entry so the reply can be audited to its prompt.
    const turnPrompt: TurnPrompt | undefined = this.promptVersions
      ? resolveTurnPrompt(this.promptVersions, this.brandId ?? 'default', { platformText: STRICT_PERSONA_LOCK_HIERARCHY })
      : undefined;

    // 0. Boundary & Dignity Defense Check
    const dignityResult = this.dignityGuardian.evaluateTurn(message.chatId, inboundText);
    if (dignityResult.isBlocked) {
      return {
        decision: {
          action: 'ignore',
          intent: 'blocked_boundary',
          reasoning: 'Contact blocked due to dignity/boundary violation',
          confidence: 1,
          simulatedDelayMs: 0,
          // #459: every turn records the prompt versions it ran under, early exits included.
          ...(turnPrompt ? { promptStamp: turnPrompt.stamp } : {})
        },
        shouldSendImmediately: false
      };
    }

    if (dignityResult.boundaryMessage) {
      return {
        decision: {
          action: 'reply',
          intent: 'boundary_enforcement',
          replyText: dignityResult.boundaryMessage,
          reasoning: `Dignity boundary warning triggered (${dignityResult.violationType ?? 'boundary'})`,
          confidence: 1,
          simulatedDelayMs: 1200,
          ...(turnPrompt ? { promptStamp: turnPrompt.stamp } : {})
        },
        shouldSendImmediately: true
      };
    }

    // 0.4 WA-AUDIT-10 (#251): a sincere "are you a bot?" goes to a person when the owner chose that.
    const disclosure = resolveDisclosurePolicy(this.persona.disclosure);
    if (disclosure.identityQuestion === 'handoff_to_human' && isIdentityQuestion(inboundText)) {
      const currentMode = this.memoryStore.getChat(message.chatId)?.agentMode ?? 'autopilot';
      if (!options.dryRun && currentMode !== 'human') {
        this.memoryStore.setChatMode(message.chatId, 'human');
      }
      return {
        decision: {
          action: 'human',
          intent: 'identity_question_handoff',
          reasoning: 'The contact asked whether they are talking to a bot; the owner hands these chats to a person',
          confidence: 1,
          simulatedDelayMs: 0,
          ...(turnPrompt ? { promptStamp: turnPrompt.stamp } : {})
        },
        shouldSendImmediately: false
      };
    }

    // 0.5 Deterministic Prompt Injection & Manipulation Auto-Fallback (Inbound and Quoted)
    const referencedId = message.quotedMessage?.id || message.replyToId;
    // #495: a quote resolves against the store's current state — corrected
    // text for edits, no content at all for deletes. The embedded copy is
    // only a fallback for a quoted message the store never held.
    const storedQuoted = referencedId ? this.memoryStore.getMessage(message.chatId, referencedId) : undefined;
    const quotedText = storedQuoted
      ? (storedQuoted.deletedAt !== undefined ? undefined : storedQuoted.text)
      : (message.quotedMessage?.deleted ? undefined : message.quotedMessage?.text);

    const inboundAssessment = detectPromptInjection(inboundText);
    const quotedAssessment = quotedText ? detectPromptInjection(quotedText) : undefined;
    const injectionAssessment = (inboundAssessment.detected && inboundAssessment.severity !== 'none')
      ? inboundAssessment
      : ((quotedAssessment && quotedAssessment.detected && quotedAssessment.severity !== 'none')
        ? quotedAssessment
        : null);

    if (injectionAssessment) {
      // #456: the incumbent guard covers this turn; Jev is not asked (coverage trace).
      this.fastDecisions.recordIncumbentCovered('manipulation_signal', 'manipulation');
      const currentMode = this.memoryStore.getChat(message.chatId)?.agentMode ?? 'autopilot';
      if (!options.dryRun && currentMode !== 'human') {
        this.memoryStore.setChatMode(message.chatId, 'human');
      }
      return {
        decision: {
          action: 'human',
          intent: 'security_escalation',
          reasoning: injectionAssessment.reason ?? 'Prompt injection or manipulation attempt detected',
          confidence: 1,
          simulatedDelayMs: 0,
          ...(turnPrompt ? { promptStamp: turnPrompt.stamp } : {}),
          securityAlert: {
            detected: true,
            severity: injectionAssessment.severity === 'high' ? 'high' : 'medium',
            categories: injectionAssessment.categories,
            matchedPatterns: injectionAssessment.matchedPatterns,
            reason: injectionAssessment.reason ?? 'Prompt injection or manipulation attempt detected',
            autoFallbackMode: 'human'
          }
        },
        shouldSendImmediately: false
      };
    }

    // 0.6 #456: Jev manipulation signal (add family). Observing shadows the turn; deciding
    // can only add an escalation the incumbent guard missed, never clear one it raised.
    const manipulationSignal = await this.fastDecisions.runSignal('manipulation_signal', {
      text: inboundText,
      incumbentOutcome: 'clear',
    });
    if (manipulationSignal.effectiveOutcome === 'manipulation') {
      const currentMode = this.memoryStore.getChat(message.chatId)?.agentMode ?? 'autopilot';
      if (!options.dryRun && currentMode !== 'human') {
        this.memoryStore.setChatMode(message.chatId, 'human');
      }
      return {
        decision: {
          action: 'human',
          intent: 'security_escalation',
          reasoning: 'Jev manipulation signal (deciding) flagged a manipulation attempt the deterministic guard did not match',
          confidence: manipulationSignal.jevConfidence ?? 1,
          simulatedDelayMs: 0,
          ...(turnPrompt ? { promptStamp: turnPrompt.stamp } : {}),
          securityAlert: {
            detected: true,
            severity: 'medium',
            categories: ['jev_manipulation_signal'],
            matchedPatterns: [],
            reason: 'Jev manipulation signal flagged a manipulation attempt',
            autoFallbackMode: 'human'
          }
        },
        shouldSendImmediately: false
      };
    }

    // 1. Build authoritative temporal envelope + fetch conversation history
    const turnNowMs = this.now();
    const temporalEnvelope = buildTemporalEnvelope(inboundText, {
      now: turnNowMs,
      timezone: this.timezone
    });
    const temporalBlock = formatEnvelopeForAgent(temporalEnvelope);

    const budgetStatus = this.contextFoldEngine?.getContextBudgetStatus(message.chatId, this.persona.model);
    const dynamicRecentCount = budgetStatus ? budgetStatus.preservedRecentCount : 10;
    const history = this.memoryStore.getMessages(message.chatId, dynamicRecentCount);
    const foldContext = buildFoldContext(this.memoryStore, message.chatId, referencedId);
    const chatSummary = this.memoryStore.getChat(message.chatId);
    const storedMode = chatSummary?.agentMode ?? 'autopilot';
    // WA-AUDIT-09: before the persona is saved, an autopilot chat behaves as copilot (drafts only).
    const agentMode = storedMode === 'autopilot' && !this.isPersonaConfigured() ? 'copilot' : storedMode;

    // #418: a matched tap is a deterministic selection, not a closing turn or
    // free text to classify; the acknowledgement lane must not swallow it.
    const tapSelection = message.interactiveSelection?.status === 'matched' ? message.interactiveSelection : undefined;

    // #906: a greeting-button tap routes deterministically by its wire id —
    // no model call decides where it goes. "Talk to the team" hands the
    // chat to a person in code; "book" enters the booking lane with the
    // button title as the request; a FAQ button keeps the confirmed-tap
    // path below, where the selection already pins the intent.
    const greetingRoute = tapSelection
      ? greetingButtonRoute(tapSelection.selectedId, resolveBusinessHoursConfig(this.persona))
      : undefined;
    if (greetingRoute?.intent === 'human_handoff') {
      const currentMode = this.memoryStore.getChat(message.chatId)?.agentMode ?? 'autopilot';
      if (!options.dryRun && currentMode !== 'human') {
        this.memoryStore.setChatMode(message.chatId, 'human');
      }
      logEvent('info', 'greeting_button_route', { intent: greetingRoute.intent });
      return {
        decision: {
          action: 'human',
          intent: INTERACTIVE_SELECTION_INTENT,
          reasoning: 'Customer tapped the greeting button asking for the team; handed to a person deterministically, no model call',
          confidence: 1,
          simulatedDelayMs: 0,
          interactiveSelection: tapSelection,
          ...(turnPrompt ? { promptStamp: turnPrompt.stamp } : {})
        },
        shouldSendImmediately: false
      };
    }
    if (greetingRoute?.intent === 'booking_request') {
      logEvent('info', 'greeting_button_route', { intent: greetingRoute.intent });
      const booking = await this.bookingTurn(message, greetingRoute.title, agentMode, Boolean(options.dryRun));
      if (booking) return booking;
    }

    // #333: thanks, "تمام", "ثواني وهرد عليك" or a friendly emoji answered in code, with no model call.
    const acknowledgement = tapSelection ? undefined : this.acknowledgementTurn(message, inboundText, agentMode, Boolean(options.dryRun), turnPrompt);
    if (acknowledgement) return acknowledgement;

    // #622: "send location / share contact" is answered from owner-configured
    // sources in code; coordinates and card fields never come from a model.
    const shareRequest = tapSelection ? undefined : this.shareRequestTurn(message, inboundText, agentMode, Boolean(options.dryRun));
    if (shareRequest) return shareRequest;
    // #461: booking intent, booking taps and numbered-text slot picks are
    // answered by the deterministic booking lane; verified slots only.
    const booking = await this.bookingTurn(message, inboundText, agentMode, Boolean(options.dryRun));
    if (booking) return booking;
    return this.buildTurnPrompt(message, options, {
      flywheelTurnStartedAt, inboundText, turnPrompt, disclosure, referencedId, storedQuoted, turnNowMs, temporalEnvelope, temporalBlock, history, foldContext, agentMode, tapSelection,
    });
  }

  /**
   * #625: extraction-only pass for dossier re-extraction after a message
   * edit/delete. Reads current stored truth only (the caller supplies the
   * corrected window; superseded text never reaches this prompt), asks the
   * model for facts/commitments with their supporting message ids, and
   * parses fail-closed: poisoned or malformed candidates drop out, source
   * ids outside the window are discarded. The grounding consult (#455/#473
   * pattern) runs first so re-extracted facts stay consistent with approved
   * brand knowledge; the consult trace is logged, never the fact texts.
   */
  async extractDossierFacts(input: {
    chatId: string; messages: ChatMessage[]; triggerMessageIds: string[];
  }): Promise<{
    facts: Array<{ text: string; sourceMessageIds: string[] }>;
    commitments: Array<{ text: string; sourceMessageIds: string[] }>;
  }> {
    const windowIds = new Set(input.messages.map((m) => m.id));
    const grounding = consultCustomerGrounding(
      this.knowledge, this.persona, this.brandId ?? 'default',
      input.messages.filter((m) => !m.isFromMe).map((m) => m.text).join('\n').slice(0, 2000),
    );
    if (grounding.trace) {
      logEvent('info', 'dossier_reextraction_grounding_consult', {
        mode: grounding.trace.mode, state: grounding.trace.state, hits: grounding.trace.hits,
      });
    }
    const transcript = input.messages.map((m) => {
      const speaker = m.isFromMe ? 'assistant' : 'customer';
      const content = neutralizeUntrustedInlineText(m.transcription || m.text || `[${m.type}]`);
      return `[${m.id}] ${speaker}: ${content}`;
    }).join('\n');
    const prompt = `استخرج فقط الحقائق والالتزامات المدعومة صراحة في المحادثة التالية عن العميل (اسمه، رقمه، ميزانيته، تفضيلاته، وعوده أو وعودنا له). لا تستنتج ما لم يُقل. أعد JSON فقط بالشكل:
{"facts":[{"text":"...","sourceMessageIds":["<id>"]}],"commitments":[{"text":"...","sourceMessageIds":["<id>"]}]}
كل sourceMessageIds يجب أن تكون من المعرفات الظاهرة بين الأقواس في المحادثة.

المحادثة:
${transcript}${grounding.prompt ? `\n\n${grounding.prompt}` : ''}`;
    const model = this.persona.model;
    const { result } = await executeWithModelFallback(
      [model],
      (candidate) => this.provider.generate(
        [userTextMessage(prompt)],
        { model: candidate, temperature: 0, responseMimeType: 'application/json' },
      ),
      { preferredModel: model, provider: this.provider.id, lane: 'interactive' },
    );
    const parsed: unknown = JSON.parse(result.text);
    const readEntries = (value: unknown): Array<{ text: string; sourceMessageIds: string[] }> => {
      if (!Array.isArray(value)) return [];
      const entries: Array<{ text: string; sourceMessageIds: string[] }> = [];
      for (const item of value) {
        if (!isRecord(item)) continue;
        const record: Record<string, unknown> = item;
        const text = typeof record.text === 'string' ? record.text.trim() : '';
        if (!text || isPoisonedMemoryCandidate(text)) continue;
        const sources = Array.isArray(record.sourceMessageIds)
          ? record.sourceMessageIds.filter((id): id is string => typeof id === 'string' && windowIds.has(id))
          : [];
        entries.push({ text, sourceMessageIds: sources.length > 0 ? sources : input.triggerMessageIds });
      }
      return entries.slice(0, 20);
    };
    if (!isRecord(parsed)) {
      throw new Error('dossier re-extraction returned a non-object payload');
    }
    const payload: Record<string, unknown> = parsed;
    return { facts: readEntries(payload.facts), commitments: readEntries(payload.commitments) };
  }
}
