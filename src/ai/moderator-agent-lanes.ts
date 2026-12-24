import {
  decisionRuleTrace,
  ruleTrace,
  type ConditionalRule,
  type RuleSelection,
} from '../domain/conditional-rules';
import { ACKNOWLEDGEMENT_INTENT, SHARE_REQUEST_INTENT } from '../domain/moderator-intents';
import {
  detectShareRequest,
  resolveShareSelection,
  shareTextsFor,
  type ShareSelection,
} from '../domain/shareable-sources';
import type { BookingLanePort, BookingTrace, BookableService } from '../domain/booking-lane';
import type { InteractivePayload } from '../domain/interactive-message';
import type { BookingLocale } from '../agenda/booking-intent';
import { selectReaction } from '../domain/reaction-guard';
import { evaluatePermission } from '../domain/permission-engine';
import { planReplyBubbles } from '../domain/reply-pacing';
import type {
  AgentDecision,
  AgentDraft,
  AgentMode,
  AutonomyAction,
  ChatMessage,
} from '../domain/types';
import { formatWhatsAppMessage } from '../domain/whatsapp-formatter';
import { appendCustomerState, type CustomerTurnState } from '../domain/customer-state';
import type { RoutingDecision } from './model-router';
import { detectClosingTurn, ownAcknowledgement, planAcknowledgement } from './closing-turn';
import { disclosureText, resolveDisclosurePolicy, withDisclosure } from './disclosure-policy';
import { describeError, logEvent } from '../observability/safe-log';
import type { TurnPrompt } from '../prompts/wiring';
import { UNPARSEABLE_INTENT, type ParsedModeratorOutput } from './moderator-decision';
import { ACKNOWLEDGEMENT_LOOKBACK } from './moderator-booking-turns';
import { MAX_TRACKED_CUSTOMER_CHATS, agentTurnAtEnd } from './moderator-agent-support';
import { ModeratorCore } from './moderator-agent-core';

/** The deterministic turn lanes (acknowledgements, shares, bookings) and the turn's state, decision and dossier helpers. */
export class ModeratorTurnLanes extends ModeratorCore {
  // --- Booking lane turns (moved to moderator-booking-turns.ts) ---
  protected bookingServicesSafe(): BookableService[] {
    return this.bookingTurns.bookingServicesSafe();
  }

  protected bookingOfferOutcome(
    offered: Awaited<ReturnType<BookingLanePort['offerSlots']>>,
    service: BookableService,
    locale: BookingLocale,
    bodyPrefix?: string
  ): { replyText: string; payload?: InteractivePayload; booking: BookingTrace } {
    return this.bookingTurns.bookingOfferOutcome(offered, service, locale, bodyPrefix);
  }

  protected async bookingTurn(
    message: ChatMessage,
    inboundText: string,
    agentMode: AgentMode,
    dryRun: boolean
  ): Promise<{ decision: AgentDecision; draftCreated?: AgentDraft; shouldSendImmediately: boolean } | undefined> {
    return this.bookingTurns.bookingTurn(message, inboundText, agentMode, dryRun);
  }

  /**
   * #622: a "send location / share contact" request answered from the owner's
   * configured sources, with no model call. The selection is by id; the
   * payload is read from settings at delivery. Nothing configured or several
   * matches produce an honest text, never invented coordinates. A policy rule
   * for the share_request intent decides send/draft/hold; without one the
   * general_faq rule applies, and anything but a reply keeps the model path.
   */
  protected shareRequestTurn(
    message: ChatMessage,
    inboundText: string,
    agentMode: AgentMode,
    dryRun: boolean
  ): { decision: AgentDecision; draftCreated?: AgentDraft; shouldSendImmediately: boolean } | undefined {
    if (message.type === 'location' || message.type === 'contact' || message.type === 'live-location') return undefined;
    const detected = detectShareRequest(inboundText);
    if (!detected.location && !detected.contact) return undefined;

    const texts = shareTextsFor(inboundText, this.persona.language);
    let selection: ShareSelection | undefined;
    let replyText: string;
    let outcome: string;
    if (detected.location && detected.contact) {
      replyText = texts.bothKinds;
      outcome = 'both_kinds';
    } else {
      const kind = detected.location ? 'location' : 'contact';
      const resolution = resolveShareSelection(this.persona, kind, inboundText);
      if (resolution.status === 'selected') {
        selection = resolution.selection;
        replyText = kind === 'location' ? texts.accompanyLocation : texts.accompanyContact;
        outcome = 'selected';
      } else if (resolution.status === 'ambiguous') {
        replyText = texts.ambiguous(resolution.labels);
        outcome = 'ambiguous';
      } else {
        replyText = texts.noneConfigured;
        outcome = 'none_configured';
      }
    }
    const kindLabel = detected.location && detected.contact ? 'both' : detected.location ? 'location' : 'contact';

    const ownRules = this.policy.rules.filter((rule) => rule.intent === SHARE_REQUEST_INTENT);
    const ruled = ownRules.length > 0;
    const action = evaluatePermission(ruled ? { ...this.policy, rules: ownRules } : this.policy, {
      intent: ruled ? SHARE_REQUEST_INTENT : 'general_faq', confidence: 1, requestedAction: 'reply', inboundText
    }).action;
    if (!ruled && action !== 'reply') return undefined;

    const disclosure = resolveDisclosurePolicy(this.persona.disclosure);
    const firstReplyInChat = !this.memoryStore.getMessages(message.chatId, 10).some((entry) => entry.isFromMe);
    const disclosed = withDisclosure(replyText, disclosure, this.persona, { firstReplyInChat });
    const reasoning = `Share request (${kindLabel}) resolved in code from owner-configured sources: ${outcome}; no model call`;
    const base: AgentDecision = {
      action: 'reply',
      intent: SHARE_REQUEST_INTENT,
      replyText: disclosed,
      ...(selection ? { shareSelection: selection } : {}),
      reasoning,
      confidence: 1,
      simulatedDelayMs: planReplyBubbles(disclosed, this.persona, message.id)
        .reduce((total, bubble) => total + bubble.simulatedDelayMs, 0),
    };

    if (agentMode === 'human' || action === 'human' || action === 'ignore') {
      logEvent('info', 'share_request_turn', { kind: kindLabel, outcome: 'held' });
      return {
        decision: { ...base, action: agentMode === 'human' ? 'human' : action, replyText: undefined, simulatedDelayMs: 0 },
        shouldSendImmediately: false,
      };
    }
    if (action === 'draft' || agentMode === 'copilot') {
      const draftCreated: AgentDraft = {
        id: `draft_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
        chatId: message.chatId,
        incomingMessageId: message.id,
        incomingText: inboundText,
        proposedReply: disclosed,
        ...(selection ? { shareSelection: selection } : {}),
        reasoning: `${reasoning}; held for owner approval`,
        confidence: 1,
        status: 'pending',
        createdAt: Date.now()
      };
      if (!dryRun) this.memoryStore.saveDraft(draftCreated);
      logEvent('info', 'share_request_turn', { kind: kindLabel, outcome: 'draft' });
      return {
        decision: { ...base, action: 'draft' },
        draftCreated,
        shouldSendImmediately: false,
      };
    }
    logEvent('info', 'share_request_turn', { kind: kindLabel, outcome });
    return { decision: base, shouldSendImmediately: true };
  }

  /**
   * #333: the answer to a closing turn when the owner turned acknowledgements on. Only a 1:1
   * autopilot chat qualifies, and only when the customer's message follows a turn of the agent or
   * the owner and quotes nothing, so it cannot be the answer to an earlier question. A policy rule
   * for the acknowledgement intent (or "*") decides what happens: reply, a draft of the short text,
   * nothing, or a handoff. Without one the turn follows the casual_chat rule, and anything but a
   * reply there keeps the turn on the model path, where that same policy applies.
   */
  protected acknowledgementTurn(
    message: ChatMessage,
    inboundText: string,
    agentMode: AgentMode,
    dryRun: boolean,
    turnPrompt?: TurnPrompt
  ): { decision: AgentDecision; draftCreated?: AgentDraft; shouldSendImmediately: boolean } | undefined {
    const preference = this.persona.acknowledgements ?? 'off';
    if (preference === 'off' || agentMode !== 'autopilot' || message.chatId.endsWith('@g.us')) return undefined;
    if (message.quotedMessage || message.replyToId) return undefined;
    // Its own look back, wider than the prompt window, so the agent turn is read whole.
    const history = this.memoryStore.getMessages(message.chatId, ACKNOWLEDGEMENT_LOOKBACK);
    // Only what was said before the customer's message; an automation or a phone reply saved during
    // the burst window is not what the customer answered.
    // Someone already wrote after the customer (the owner from the phone, an automation): the model
    // sees that and decides; answering here could reply twice.
    if (history.some((entry) => entry.isFromMe && entry.timestamp > message.timestamp)) return undefined;
    const earlier = history.filter((entry) => entry.id !== message.id && entry.timestamp <= message.timestamp);
    // A bubble of the agent's last turn is still waiting to go out, or may have arrived unconfirmed
    // and so is not in the history; either may hold the question. Older unsettled sends belong to
    // earlier turns the customer has already answered.
    const turnStart = earlier.findLast((entry) => !entry.isFromMe)?.timestamp ?? 0;
    const unsettled = this.memoryStore.getSendLedger().getOutstanding(message.chatId)
      .some((intent) => intent.state !== 'failed' && intent.createdAt >= turnStart);
    if (unsettled) return undefined;
    // With no customer message in a full look back, the agent turn may be cut off before its question.
    if (history.length >= ACKNOWLEDGEMENT_LOOKBACK && !earlier.some((entry) => !entry.isFromMe)) return undefined;
    // The owner's disclosure line is the same on every reply; it says nothing about this turn.
    const disclosure = resolveDisclosurePolicy(this.persona.disclosure);
    const signature = disclosure.mode === 'off' ? undefined : disclosureText(disclosure, this.persona).trim();
    const withoutSignature = (texts: string[]) => signature
      ? texts.map((text) => text.replaceAll(signature, '').trim()).filter(Boolean)
      : texts;
    let agentTurn = withoutSignature(agentTurnAtEnd(earlier));
    // The agent (or the owner) reacted to the customer's previous closing and wrote nothing, so this
    // closing follows that one and the agent turn before it decides.
    const previous = earlier.at(-1);
    const reactedToClosing = agentTurn.length === 0 && previous !== undefined && !previous.isFromMe &&
      (previous.reactions?.length ?? 0) > 0;
    if (reactedToClosing) {
      const beforePrevious = earlier.slice(0, -1);
      if (history.length >= ACKNOWLEDGEMENT_LOOKBACK && !beforePrevious.some((entry) => !entry.isFromMe)) return undefined;
      agentTurn = withoutSignature(agentTurnAtEnd(beforePrevious));
      const previousText = previous.text || previous.transcription || '';
      const previousKind = detectClosingTurn(previousText, agentTurn.join('\n') || undefined);
      // After a hold the customer comes back with the answer, which the model reads.
      if (!previousKind || previousKind === 'hold') return undefined;
    }
    const kind = detectClosingTurn(inboundText, agentTurn.length > 0 ? agentTurn.join('\n') : undefined);
    if (!kind) return undefined;

    // Only a rule written for acknowledgements decides them; a catch-all "*" does not outrank the
    // owner's casual_chat rule, which is what these turns are without the setting.
    const ownRules = this.policy.rules.filter((rule) => rule.intent === ACKNOWLEDGEMENT_INTENT);
    const ruled = ownRules.length > 0;
    const action = evaluatePermission(ruled ? { ...this.policy, rules: ownRules } : this.policy, {
      intent: ruled ? ACKNOWLEDGEMENT_INTENT : 'casual_chat', confidence: 1, requestedAction: 'reply', inboundText
    }).action;
    if (!ruled && action !== 'reply') return undefined;

    const silent = (mode: 'none' | 'held', reasoning: string, finalAction: AutonomyAction) => {
      logEvent('info', 'acknowledgement_turn', { kind, mode });
      return {
        decision: {
          action: finalAction,
          intent: ACKNOWLEDGEMENT_INTENT,
          acknowledgement: { kind, mode },
          reasoning,
          confidence: 1,
          simulatedDelayMs: 0
        },
        shouldSendImmediately: false
      };
    };
    if (action === 'human' || action === 'ignore') {
      // As on the model path, a "human" result holds this turn and leaves the chat's mode alone.
      return silent('held', `Closing turn (${kind}); the owner's acknowledgement rule sends nothing (${action})`, action);
    }
    // After "براحتك خالص" the customer comes back with the answer to what was pending: the model reads it.
    const own = ownAcknowledgement(agentTurn);
    if (own === 'hold') return undefined;
    // The agent already closed the thread; a person would not answer again.
    if (own === 'closed' || reactedToClosing) {
      return silent('none', `Closing turn (${kind}) after the agent's own acknowledgement; nothing more to send`, 'ignore');
    }

    const plan = planAcknowledgement({
      kind,
      inboundText,
      preference,
      reactionsEnabled: this.persona.reactions !== 'off',
      language: this.persona.language,
      agentTurn: agentTurn.join('\n')
    });
    // The agent or the owner has written before, so a first-message disclosure is not due here;
    // a signature the owner asked for on every text still goes on the short text.
    const shortText = withDisclosure(plan.text, disclosure, this.persona, { firstReplyInChat: false });
    if (action === 'draft') {
      // The owner approves acknowledgements first: the short text waits as a draft, never a reaction.
      const draftCreated: AgentDraft = {
        id: `draft_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
        chatId: message.chatId,
        incomingMessageId: message.id,
        incomingText: inboundText,
        proposedReply: shortText,
        reasoning: `Closing turn (${kind}); the owner's acknowledgement rule holds it for approval`,
        confidence: 1,
        status: 'pending',
        createdAt: Date.now(),
        ...(turnPrompt ? { promptStamp: turnPrompt.stamp } : {}),
        intent: ACKNOWLEDGEMENT_INTENT,
        gate: { action: 'draft', reason: 'acknowledgement_rule', features: { deterministic: true } }
      };
      if (!dryRun) this.memoryStore.saveDraft(draftCreated);
      logEvent('info', 'acknowledgement_turn', { kind, mode: 'draft' });
      return {
        decision: {
          action: 'draft',
          intent: ACKNOWLEDGEMENT_INTENT,
          replyText: shortText,
          acknowledgement: { kind, mode: 'short_text' },
          reasoning: draftCreated.reasoning,
          confidence: 1,
          simulatedDelayMs: 0
        },
        draftCreated,
        shouldSendImmediately: false
      };
    }
    const replyText = plan.mode === 'short_text' ? shortText : undefined;
    logEvent('info', 'acknowledgement_turn', { kind: plan.kind, mode: plan.mode });
    return {
      decision: {
        action: 'reply',
        intent: ACKNOWLEDGEMENT_INTENT,
        replyText,
        suggestedReaction: plan.reaction,
        acknowledgement: plan.mode === 'reaction'
          ? { kind: plan.kind, mode: plan.mode, fallbackText: shortText }
          : { kind: plan.kind, mode: plan.mode },
        reasoning: `Closing turn (${plan.kind}) answered with a ${plan.mode === 'reaction' ? 'reaction' : 'short text'} under the owner's acknowledgement setting; no model call`,
        confidence: 1,
        simulatedDelayMs: replyText
          ? planReplyBubbles(replyText, this.persona, message.id).reduce((total, bubble) => total + bubble.simulatedDelayMs, 0)
          : 0
      },
      shouldSendImmediately: true
    };
  }

  protected customerStateForTurn(chatId: string, stated: CustomerTurnState | undefined, persist: boolean): CustomerTurnState[] {
    const existing = this.customerStates.get(chatId) ?? [];
    if (!stated) return existing;
    const next = appendCustomerState(existing, stated);
    if (persist) {
      this.customerStates.delete(chatId);
      this.customerStates.set(chatId, next);
      if (this.customerStates.size > MAX_TRACKED_CUSTOMER_CHATS) {
        const oldest = this.customerStates.keys().next().value;
        if (oldest !== undefined) this.customerStates.delete(oldest);
      }
    }
    return next;
  }

  /** #316: one mapping from parsed model output to a decision; output that did not parse is never sent. */
  protected toAgentDecision(
    parsed: ParsedModeratorOutput,
    context: {
      inboundText: string;
      routing: RoutingDecision;
      trace: string;
      externalToolCalls?: AgentDecision['externalToolCalls'];
      ruleSelection?: RuleSelection;
      turnRules?: ConditionalRule[];
    }
  ): AgentDecision {
    if (!parsed.ok) {
      logEvent('warn', 'moderator_output_unparseable', { reason: parsed.error });
      return {
        action: 'human',
        intent: UNPARSEABLE_INTENT,
        reasoning: `${context.trace} Model output did not match the decision contract (${parsed.error}); nothing was sent.`.trim(),
        confidence: 0,
        simulatedDelayMs: 0,
        modelRouting: context.routing,
        externalToolCalls: context.externalToolCalls,
        ...(context.ruleSelection ? ruleTrace(context.ruleSelection) : {}),
        ...(context.ruleSelection && context.turnRules ? { ruleTrace: decisionRuleTrace(context.turnRules, context.ruleSelection) } : {})
      };
    }
    const output = parsed.value;
    const replyText = output.replyText ? formatWhatsAppMessage(output.replyText) : undefined;
    const reaction = selectReaction({
      proposal: output.reaction,
      inboundText: context.inboundText,
      enabled: this.persona.reactions !== 'off',
    });
    if ('dropped' in reaction && output.reaction) {
      logEvent('info', 'reaction_dropped', { reason: reaction.dropped });
    }
    return {
      action: output.action,
      intent: output.intent,
      replyText,
      sendAsVoiceNote: output.sendAsVoiceNote,
      reasoning: `${context.trace} ${output.reasoning}`.trim(),
      confidence: output.confidence,
      simulatedDelayMs: 0,
      suggestedReaction: 'emoji' in reaction ? reaction.emoji : undefined,
      extractedFacts: output.extractedFacts,
      extractedCommitments: output.extractedCommitments,
      contactStage: output.contactStage,
      groupIntervention: output.groupIntervention,
      ...(output.interactive ? { interactive: output.interactive } : {}),
      ...(output.poll ? { poll: output.poll } : {}),
      ...(output.shareSelection ? { shareSelection: output.shareSelection } : {}),
      ...(output.bookingSelection ? { bookingSelection: output.bookingSelection } : {}),
      checks: output.checks,
      modelRouting: context.routing,
      externalToolCalls: context.externalToolCalls,
      // #294: the state the model stated for this turn, stamped by the caller.
      customerState: output.customerState,
      ...(context.ruleSelection ? ruleTrace(context.ruleSelection) : {}),
      ...(context.ruleSelection && context.turnRules ? { ruleTrace: decisionRuleTrace(context.turnRules, context.ruleSelection) } : {})
    };
  }

  /** Saves new facts, commitments and stage from either generation branch in one update. */
  protected async persistDossierExtracts(
    message: ChatMessage, decision: AgentDecision, sourceMessageIds: string[] = [message.id],
  ): Promise<void> {
    const facts = decision.extractedFacts ?? [];
    const commitments = decision.extractedCommitments ?? [];
    if (facts.length === 0 && commitments.length === 0 && !decision.contactStage) return;
    const previousStage = decision.contactStage ? this.memoryStore.getDossier(message.chatId)?.stage : undefined;
    try {
      this.memoryStore.updateDossierExtracts(message.chatId, {
        facts: decision.extractedFacts,
        commitments: decision.extractedCommitments,
        stage: decision.contactStage,
        sourceMessageIds
      });
    } catch (err: unknown) {
      logEvent('warn', 'dossier_extracts_save_failed', { chatId: message.chatId, error: describeError(err) });
      return;
    }
    // #458 slice 3: stage producer — model-driven stage moves feed the flywheel.
    if (decision.contactStage && decision.contactStage !== previousStage) {
      try {
        this.flywheel?.onStageTransition?.({
          chatId: message.chatId,
          ...(previousStage ? { fromStage: previousStage } : {}),
          toStage: decision.contactStage,
          source: 'model',
          at: this.now(),
        });
      } catch (err: unknown) {
        logEvent('warn', 'flywheel_stage_record_failed', { error: describeError(err) });
      }
    }
    if (facts.length === 0) return;
    await this.memoryStore.consolidateMemoryBatch(
      facts.slice(0, 10).map((fact) => ({
        brandId: this.brandId,
        scope: 'contact' as const,
        scopeId: message.chatId,
        actorId: message.senderName ?? message.chatId,
        role: message.isFromMe ? 'assistant' : 'user',
        text: fact,
        category: 'fact' as const,
        sourceMessageId: message.id
      }))
    ).catch((err: unknown) => {
      logEvent('warn', 'memory_consolidation_failed', { error: describeError(err) });
    });
  }
}
