import { CALIBRATED_GATE_DEFAULT_TARGET_ERROR_RATE } from '../domain/calibrated-gate';
import { customerFactEvidence } from '../domain/knowledge-grounding';
import {
  decisionRuleTrace,
  evidenceFromRules,
  injectedRules,
  resolveContinuousWindows,
  selectRules,
  templateSlots,
} from '../domain/conditional-rules';
import { BOOKING_REQUEST_INTENT, INTERACTIVE_SELECTION_INTENT } from '../domain/moderator-intents';
import { resolveSharePayload, shareTextsFor } from '../domain/shareable-sources';
import { bookingLocale } from '../agenda/booking-intent';
import { evaluatePermission } from '../domain/permission-engine';
import { autoDecisionKey } from '../domain/draft-outcomes';
import { sanitizeInventedHostLinks } from '../security/invented-host-links';
import { planReplyBubbles } from '../domain/reply-pacing';
import type { AgentDraft, AutonomyAction, ChatMessage } from '../domain/types';
import { computeStyleMetrics } from './persona-anchor';
import { checkFindings, checksHoldReply } from './decision-checks';
import { reconcileAffect, trajectory } from '../domain/customer-state';
import { extractIntentEvidence } from '../sales/lexicon';
import { claimsToBeHuman, withDisclosure } from './disclosure-policy';
import { describeError, logEvent } from '../observability/safe-log';
import { commercialClaimGate } from '../domain/commercial-claims';
import { evidenceFromBrandFacts, evidenceFromToolResults } from '../domain/commercial-evidence';
import { classifyCommitmentParty, inferCommitmentDueAt } from '../agent/proactive-detectors';
import { evaluatePreDecisionWorldGate } from './proactive-intelligence';
import { checkRegister } from './register-check';
import { UNPARSEABLE_INTENT } from './moderator-decision';
import { auditTemporalAnswer } from './temporal-audit';
import {
  MAX_TRACKED_CUSTOMER_CHATS,
  type ModeratorTurnDecided,
  type ModeratorTurnResult,
  claimTexts,
  sendsText,
} from './moderator-agent-support';
import { ModeratorTurnLanes } from './moderator-agent-lanes';

/** Turn step 4: the gates on the model's decision, the final action and its draft or send. */
export class ModeratorTurnSettle extends ModeratorTurnLanes {
  /** Turn step 4: the freshness, claim, rule and register gates, the final action and its draft or send. */
  protected async settleTurn(message: ChatMessage, options: { dryRun?: boolean; burstSize?: number }, turn: ModeratorTurnDecided): Promise<ModeratorTurnResult> {
    const { agentMode, brandKey, disclosure, dossier, grounding, history, inboundText, isGroup, parsedDecision, recordTurnUsage, routing, ruleSelection, tapSelection, temporalEnvelope, turnNowMs, turnPrompt, turnRules, turnToolResults, turnWindows } = turn;
    // 2.5 Temporal freshness & clock audit gate (fail-safe to draft on unverified LIVE/stale-year blocks)
    const hasVerifiedEvidence = Boolean(
      parsedDecision.externalToolCalls?.some((t) => t.decision === 'execute' && t.ok === true)
    );
    parsedDecision.temporalEnvelope = {
      observedAt: temporalEnvelope.observedAt,
      timezone: temporalEnvelope.timezone,
      localTime: temporalEnvelope.localTime,
      freshnessClass: temporalEnvelope.freshnessClass,
      evidenceRequired: temporalEnvelope.evidenceRequired,
      detectedDomains: temporalEnvelope.detectedDomains,
      isHighRisk: temporalEnvelope.isHighRisk
    };
    if (parsedDecision.replyText && parsedDecision.action !== 'ignore') {
      const finalAudit = auditTemporalAnswer(parsedDecision.replyText, temporalEnvelope, {
        hasVerifiedEvidence
      });
      parsedDecision.temporalAudit = {
        pass: finalAudit.pass,
        severity: finalAudit.severity,
        reasons: finalAudit.reasons,
        staleYearDetected: finalAudit.staleYearDetected,
        spoofedEvidence: finalAudit.spoofedEvidence
      };
      if (finalAudit.severity === 'block' && sendsText(parsedDecision.action)) {
        parsedDecision.action = 'draft';
        parsedDecision.reasoning = `${parsedDecision.reasoning} [NowGuard: ${finalAudit.reasons.join('; ')}]`.trim();
      }
    }

    // 2.6 WA-AUDIT-10 (#251): a reply that claims to be human never goes out on its own, and the
    // owner's disclosure text is added to what the contact will read.
    if (parsedDecision.replyText && sendsText(parsedDecision.action) && claimsToBeHuman(parsedDecision.replyText)) {
      parsedDecision.action = 'draft';
      parsedDecision.reasoning = `${parsedDecision.reasoning} [Identity guardrail: the reply claimed to be human and is held for review]`.trim();
    }

    // #418: a matched tap fixes the intent deterministically before policy
    // evaluation; the model's guessed intent never overrides the selection.
    if (tapSelection) {
      parsedDecision.intent = INTERACTIVE_SELECTION_INTENT;
      parsedDecision.confidence = 1;
      parsedDecision.interactiveSelection = tapSelection;
      parsedDecision.reasoning = `${parsedDecision.reasoning} [Interactive tap: ${tapSelection.selectedId}]`.trim();
    }
    // #418: an offered prompt carries its body as the reply text and is never a voice note.
    if (parsedDecision.interactive) {
      parsedDecision.replyText = parsedDecision.interactive.body;
      parsedDecision.sendAsVoiceNote = false;
    }
    // #497: an offered poll carries its question as the reply text and is never a voice note.
    if (parsedDecision.poll) {
      parsedDecision.replyText = parsedDecision.poll.question;
      parsedDecision.sendAsVoiceNote = false;
    }

    // #622: a model share selection is honored only when it names an enabled
    // configured source; the payload is read from settings at delivery. An
    // unconfigured id holds the turn for the owner instead of sending.
    let shareHeldForOwner = false;
    if (parsedDecision.shareSelection) {
      const selection = parsedDecision.shareSelection;
      if (parsedDecision.interactive) {
        parsedDecision.shareSelection = undefined;
        parsedDecision.reasoning = `${parsedDecision.reasoning} [Share selection dropped: an interactive prompt already carries this reply]`.trim();
      } else if (resolveSharePayload(this.persona, selection)) {
        parsedDecision.sendAsVoiceNote = false;
        if (!parsedDecision.replyText) {
          const texts = shareTextsFor(inboundText, this.persona.language);
          parsedDecision.replyText = selection.kind === 'location' ? texts.accompanyLocation : texts.accompanyContact;
        }
      } else {
        parsedDecision.shareSelection = undefined;
        shareHeldForOwner = true;
        parsedDecision.reasoning = `${parsedDecision.reasoning} [Share selection held: source ${selection.sourceId} is not a configured ${selection.kind}]`.trim();
      }
    }

    // #461: the model named a bookable service by id. A known id runs the
    // deterministic offer flow (verified slots only, the model's own words
    // replaced); an unknown id holds the turn as a draft naming the id —
    // a model-invented service never reaches the agenda.
    if (parsedDecision.bookingSelection && this.bookingLane && !tapSelection && !isGroup) {
      const selection = parsedDecision.bookingSelection;
      const service = this.bookingServicesSafe().find(
        s => s.serviceId === selection.serviceId && s.providerId === selection.providerId);
      if (!service) {
        parsedDecision.action = 'draft';
        parsedDecision.reasoning = `${parsedDecision.reasoning} [Booking: unknown service id ${selection.serviceId} held for the owner]`.trim();
      } else if (agentMode === 'human') {
        parsedDecision.intent = BOOKING_REQUEST_INTENT;
        parsedDecision.booking = { kind: 'held' };
        parsedDecision.reasoning = `${parsedDecision.reasoning} [Booking: human mode holds the offer]`.trim();
      } else {
        const locale = bookingLocale(this.persona.language);
        const offered = await this.bookingLane.offerSlots({
          chatId: message.chatId, serviceId: service.serviceId, providerId: service.providerId,
          persist: !options.dryRun,
        });
        const outcome = this.bookingOfferOutcome(offered, service, locale);
        parsedDecision.intent = BOOKING_REQUEST_INTENT;
        parsedDecision.confidence = 1;
        parsedDecision.replyText = outcome.replyText;
        parsedDecision.sendAsVoiceNote = false;
        if (outcome.payload) parsedDecision.interactive = outcome.payload;
        else delete parsedDecision.interactive;
        parsedDecision.booking = outcome.booking;
        parsedDecision.reasoning = `${parsedDecision.reasoning} [Booking: model named service ${service.serviceId}; verified slots offered by the system]`.trim();
      }
    }

    // #294: the model's reading, corrected downwards by the signed evidence in the same message, then
    // recorded, so the history the direction is read from holds the corrected reading and not the raw one.
    if (isGroup) parsedDecision.customerState = undefined;
    if (parsedDecision.customerState) {
      parsedDecision.customerState = reconcileAffect(
        { ...parsedDecision.customerState, at: message.timestamp ?? turnNowMs },
        extractIntentEvidence(inboundText)
      );
    }
    const states = isGroup ? [] : this.customerStateForTurn(message.chatId, parsedDecision.customerState, !options.dryRun);
    if (parsedDecision.customerState) {
      parsedDecision.reasoning = `${parsedDecision.reasoning} [Customer state: ${trajectory(states)}]`.trim();
    }

    // 3. Evaluate through Deterministic Permission Policy
    const configuredMinConfidence = Math.max(this.policy.minConfidence, this.persona.minConfidence);
    // #297: an owner-enabled intent may run at the shadow calibrator's
    // candidate threshold when it is higher; it never loosens the gate.
    const calibrated = this.calibratedGate.thresholdFor({
      brandId: brandKey,
      intent: parsedDecision.intent,
      baseThreshold: configuredMinConfidence,
      settings: {
        enabledIntents: this.persona.calibratedGateIntents ?? [],
        targetErrorRate: this.persona.calibratedGateTargetErrorRate ?? CALIBRATED_GATE_DEFAULT_TARGET_ERROR_RATE,
      },
    });
    const effectiveMinConfidence = calibrated.threshold;
    if (calibrated.applied) {
      parsedDecision.reasoning = `${parsedDecision.reasoning} [Calibrated gate: ${parsedDecision.intent} needs ${calibrated.threshold.toFixed(2)} (configured ${configuredMinConfidence.toFixed(2)}, ${calibrated.decided} labelled outcomes)]`.trim();
    }
    const evalResult = evaluatePermission({...this.policy,minConfidence:effectiveMinConfidence}, {
      intent: parsedDecision.intent,
      confidence: parsedDecision.confidence,
      requestedAction: parsedDecision.action,
      inboundText,
      customerStates: states
    });

    // #292: a group reply that corrects a member, steps into a dispute or touches a member's personal
    // matter goes to the owner as a draft. It runs after the policy so no rule or default can post it,
    // and the flag means nothing outside a group.
    const groupIntervention = isGroup ? parsedDecision.groupIntervention : undefined;
    let finalAction: AutonomyAction = evalResult.action;
    if (groupIntervention && parsedDecision.replyText && sendsText(finalAction)) {
      finalAction = 'draft';
      parsedDecision.reasoning = `${parsedDecision.reasoning} [Group guard: ${groupIntervention} is held for the owner]`.trim();
    }
    // #322: the model's own checks, read by code. A rule it says the reply would break, or a risk it
    // names, holds the reply for the owner; nothing here trusts a check that reads clean.
    const heldByChecks = checksHoldReply(parsedDecision.checks);
    if (heldByChecks && finalAction !== 'human' && finalAction !== 'ignore') {
      const findings = checkFindings(parsedDecision.checks).filter((finding) => finding.kind !== 'unsourced_fact');
      parsedDecision.reasoning = `${parsedDecision.reasoning} [Checks: ${findings.map((finding) => finding.detail).join('; ')} held for the owner]`.trim();
      if (sendsText(finalAction)) finalAction = 'draft';
    }

    // #320: a price, a discount or a promise waits for the owner until owner-approved values exist.
    // A code check with no model call, on the model's own words (the disclosure line is added below);
    // it only ever lowers a send to a draft.
    // #320: evidence is what an official tool returned in this turn, plus the values the owner
    // approved in the rules that fired into this turn's prompt (#321); nothing else backs a claim.
    const turnEvidence = evidenceFromToolResults(turnToolResults, turnNowMs);
    const ruleEvidence = evidenceFromRules(turnRules, ruleSelection);
    // #320: the owner's pinned official BrandBrain facts join the evidence set, retrieved on the
    // customer's words and the reply's own claims; unpinned, superseded or unreadable facts
    // contribute nothing, so the gate fails closed on them.
    const factEvidence = parsedDecision.replyText
      ? evidenceFromBrandFacts(
          customerFactEvidence(this.knowledge, this.persona, this.brandId ?? 'default',
            `${inboundText}\n${parsedDecision.replyText}`),
          turnNowMs,
        )
      : { evidence: { amounts: [], percents: [] }, labels: [] };
    const claimGate = parsedDecision.replyText
      ? commercialClaimGate(parsedDecision.replyText, {
          ...turnEvidence.evidence,
          facts: [...(turnEvidence.evidence.facts ?? []), ...(factEvidence.evidence.facts ?? [])],
          ownerAmounts: ruleEvidence.amounts,
          ownerPercents: ruleEvidence.percents,
          commitmentSources: ruleEvidence.commitments
        })
      : undefined;
    const unbacked = claimGate?.unverified ?? [];
    if (claimGate && claimGate.claims.length > 0 && finalAction !== 'human' && finalAction !== 'ignore') {
      // #320: the record travels with the decision and the draft, so the dashboard shows what held it.
      parsedDecision.claimGate = { ...claimGate, evidence: [...turnEvidence.labels, ...factEvidence.labels, ...ruleEvidence.labels] };
      if (unbacked.length > 0) {
        // FL-062: unverified commercial claims are always held in drafts for owner review,
        // even if warn_only is configured in persona settings.
        const warnOnly = this.persona.claimGate === 'warn_only';
        const outcome = warnOnly ? 'held for owner review (warn_only cannot bypass claim gate)' : 'held for the owner to confirm';
        parsedDecision.reasoning = `${parsedDecision.reasoning} [Claim gate: ${unbacked.join(', ')} ${outcome}]`.trim();
        if (sendsText(finalAction)) finalAction = 'draft';
      }
    }
    if (grounding.trace) parsedDecision.grounding = grounding.trace;
    // #622: an unconfigured share selection never rides an autopilot send.
    if (shareHeldForOwner && sendsText(finalAction)) finalAction = 'draft';
    parsedDecision.action = finalAction;

    if (parsedDecision.replyText) {
      parsedDecision.replyText = sanitizeInventedHostLinks(parsedDecision.replyText);
    }

    // The disclosure goes on every text the contact may read: a reply, any draft, and every copilot draft.
    if (parsedDecision.replyText && (sendsText(finalAction) || finalAction === 'draft' || agentMode === 'copilot')) {
      parsedDecision.replyText = withDisclosure(parsedDecision.replyText, disclosure, this.persona, {
        firstReplyInChat: !history.some((entry) => entry.isFromMe)
      });
    }

    // #335: a deterministic read of the finished text, after formatting and the disclosure line and
    // before the reply is split into bubbles. 'report' records what it found, 'fix' also applies the
    // safe edits, and an edit is dropped when it would change the commercial claims #320 verifies.
    const registerMode = this.persona.registerCheck ?? 'report';
    if (registerMode !== 'off' && parsedDecision.replyText) {
      const checked = checkRegister({
        reply: parsedDecision.replyText,
        customerText: inboundText,
        agentWroteInChat: history.some((entry) => entry.isFromMe)
      });
      if (checked.findings.length > 0) {
        parsedDecision.registerFindings = checked.findings;
        parsedDecision.reasoning = `${parsedDecision.reasoning} [Register: ${checked.findings.map((finding) => finding.kind).join(', ')}]`.trim();
        if (registerMode === 'fix' && checked.edited !== parsedDecision.replyText) {
          if (claimTexts(checked.edited) === claimTexts(parsedDecision.replyText)) {
            parsedDecision.replyText = checked.edited;
          } else {
            parsedDecision.reasoning = `${parsedDecision.reasoning} [Register: the safe edits were dropped because they would change the commercial claims]`.trim();
          }
        }
      }
    }
    // #324: what the reply actually sounds like, recorded beside the decision so drift is a number.
    // It reads the finished text whatever the register check did, including when it is off.
    if (parsedDecision.replyText) {
      parsedDecision.styleMetrics = computeStyleMetrics(parsedDecision.replyText, this.persona.language);
    }

    const applicableRules = selectRules(turnRules, {
      text: inboundText,
      intent: parsedDecision.intent,
      intentSource: 'classified',
      ...(turnWindows.size > 0 ? { continuousWindows: turnWindows } : {})
    });
    const promptedRules = new Set(ruleSelection.injected);
    const lateRuleIds = applicableRules.injected.filter((id) => !promptedRules.has(id));
    // #321: the trace the dashboard renders is the final one: prompt-time matches, the rules the
    // classified intent revealed too late (marked late), and the final miss reasons.
    if (turnRules.length > 0) parsedDecision.ruleTrace = decisionRuleTrace(turnRules, ruleSelection, applicableRules);
    if (!options.dryRun && parsedDecision.intent && parsedDecision.intent !== UNPARSEABLE_INTENT) {
      this.lastIntentByChat.delete(message.chatId);
      this.lastIntentByChat.set(message.chatId, parsedDecision.intent);
      if (this.lastIntentByChat.size > MAX_TRACKED_CUSTOMER_CHATS) {
        const oldest = this.lastIntentByChat.keys().next().value;
        if (oldest !== undefined) this.lastIntentByChat.delete(oldest);
      }
    }
    const wordingNeedsReview = injectedRules(turnRules, applicableRules).some(({ template }) =>
      template !== undefined && (templateSlots(template).length > 0 || template.trim() !== parsedDecision.replyText?.trim())
    );
    const heldByOwnerRule = lateRuleIds.length > 0 || wordingNeedsReview;
    if (heldByOwnerRule && finalAction !== 'human' && finalAction !== 'ignore') {
      if (sendsText(finalAction)) finalAction = 'draft';
      if (lateRuleIds.length > 0) parsedDecision.reasoning += ` [Owner rules not in the prompt: ${lateRuleIds.join(', ')}]`;
      if (wordingNeedsReview) parsedDecision.reasoning += ' [Approved wording requires owner review]';
      parsedDecision.action = finalAction;
    }

    // Extracts are saved only for turns the policy lets the agent act on, never for turns it
    // handed off or ignored (prompt injection, low confidence, spam).
    // A flagged group turn saves nothing about the group, where later replies could repeat it.
    if (!options.dryRun && finalAction !== 'human' && finalAction !== 'ignore' && !groupIntervention) {
      // A checks-held draft can preserve commitments evidenced by the current inbound message,
      // but must not save new promises that only exist in the draft.
      const extractedCommitments = unbacked.length > 0
        ? []
        : (heldByChecks || heldByOwnerRule)
          ? parsedDecision.extractedCommitments?.filter((commitment) => inboundText.includes(commitment))
          : parsedDecision.extractedCommitments;
      // #625: stamp the extraction with the messages that fed it (focal +
      // inbound window) so a later edit/delete can stale exactly the facts
      // it supported. Over-attribution is safe: re-extraction reactivates.
      const extractionSources = [
        message.id,
        ...history.filter((m) => !m.isFromMe).map((m) => m.id),
      ];
      await this.persistDossierExtracts(message, { ...parsedDecision, extractedCommitments }, extractionSources);
    }

    if (this.worldModel) {
      const worldGate = evaluatePreDecisionWorldGate({
        worldModel: this.worldModel,
        messages: history,
        dossier,
        intent: parsedDecision.intent,
        inboundText,
        confidence: parsedDecision.confidence,
        proposedAction: finalAction,
      });
      if (worldGate.downgraded) {
        finalAction = worldGate.action;
        parsedDecision.action = worldGate.action;
        parsedDecision.reasoning = `${parsedDecision.reasoning} [${worldGate.reason}]`.trim();
      }
      parsedDecision.worldPrediction = {
        factors: worldGate.factors,
        predictedOverrideProb: worldGate.prediction.predictedOverrideProb,
        predictedUtility: worldGate.prediction.predictedUtility,
        uncertainty: worldGate.prediction.uncertainty
      };
    }

    if (this.intelligenceStore && !options.dryRun && !isGroup) {
      try {
        if (finalAction !== 'human' && finalAction !== 'ignore' && parsedDecision.extractedCommitments?.length) {
          const validCommitments = unbacked.length > 0
            ? []
            : (heldByChecks || heldByOwnerRule)
              ? parsedDecision.extractedCommitments.filter((c) => inboundText.includes(c))
              : parsedDecision.extractedCommitments;
          for (const desc of validCommitments) {
            if (!desc.trim()) continue;
            const party = classifyCommitmentParty(desc, finalAction === 'reply');
            const { dueAt, dueInferred } = inferCommitmentDueAt(desc, turnNowMs);
            this.intelligenceStore.upsertCommitment({
              brandId: brandKey,
              chatId: message.chatId,
              contactId: message.chatId,
              party,
              description: desc,
              dueAt,
              dueInferred,
              sourceMessageId: message.id,
              now: turnNowMs,
            });
          }
        }
        if ((finalAction === 'human' || parsedDecision.confidence < 0.55) &&
            parsedDecision.intent !== 'spam' &&
            parsedDecision.intent !== 'greeting' &&
            inboundText.trim().length >= 8) {
          this.intelligenceStore.recordKnowledgeGap({
            brandId: brandKey,
            topic: `${parsedDecision.intent}:${inboundText.trim().slice(0, 60)}`,
            sampleQuestion: inboundText.trim(),
            now: turnNowMs,
          });
        }
      } catch (err) {
        logEvent('warn', 'proactive_intelligence_record_failed', { chatId: message.chatId, error: describeError(err) });
      }
    }

    // 4. Check Chat Agent Mode
    let shouldSendImmediately = false;
    let draftCreated: AgentDraft | undefined = undefined;

    if (agentMode === 'human') {
      shouldSendImmediately = false;
    } else if (agentMode === 'copilot' || finalAction === 'draft') {
      // Create draft awaiting human 1-click approval in the UI
      draftCreated = {
        id: `draft_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
        chatId: message.chatId,
        incomingMessageId: message.id,
        incomingText: message.text || message.transcription || '',
        proposedReply: parsedDecision.replyText || '',
        sendAsVoiceNote: parsedDecision.sendAsVoiceNote,
        ...(parsedDecision.interactive ? { interactive: parsedDecision.interactive } : {}),
        ...(parsedDecision.poll ? { poll: parsedDecision.poll } : {}),
        ...(parsedDecision.shareSelection ? { shareSelection: parsedDecision.shareSelection } : {}),
        reasoning: parsedDecision.reasoning,
        confidence: parsedDecision.confidence,
        status: 'pending',
        createdAt: Date.now(),
        modelRouting: routing,
        claimGate: parsedDecision.claimGate,
        ruleTrace: parsedDecision.ruleTrace,
        ...(turnPrompt ? { promptStamp: turnPrompt.stamp } : {}),
        // #297: the decision's intent and gate verdict ride with the draft so
        // its outcome can calibrate the gate that produced it.
        intent: parsedDecision.intent,
        gate: {
          action: finalAction,
          reason: evalResult.reason,
          matchedRuleId: evalResult.matchedRuleId,
          minConfidence: effectiveMinConfidence,
          agentMode,
          features: {
            model: routing.selectedModel,
            claimGateHeld: unbacked.length > 0,
            claimGateUnverified: unbacked.length,
            checksHeld: heldByChecks,
            groupIntervention,
            customerStatePresent: states.length > 0,
            interactive: Boolean(parsedDecision.interactive),
            replyChars: (parsedDecision.replyText || '').length
          }
        }
      };
      if (!options.dryRun) this.memoryStore.saveDraft(draftCreated);
      shouldSendImmediately = false;
    } else if (agentMode === 'autopilot' && finalAction === 'reply' && parsedDecision.replyText) {
      shouldSendImmediately = true;
      // #297: an auto-send has no draft, so its decision is recorded directly;
      // the send ledger appends auto_sent only when the transport confirms.
      if (!options.dryRun) {
        try {
          this.memoryStore.recordDraftDecisionOutcome({
            decisionKey: autoDecisionKey(message.chatId, message.id),
            brandId: brandKey,
            chatId: message.chatId,
            inboundMessageId: message.id,
            intent: parsedDecision.intent,
            modelConfidence: parsedDecision.confidence,
            gateAction: finalAction,
            gateReason: evalResult.reason,
            matchedRuleId: evalResult.matchedRuleId,
            minConfidence: effectiveMinConfidence,
            agentMode,
            features: {
              model: routing.selectedModel,
              claimGateHeld: unbacked.length > 0,
              claimGateUnverified: unbacked.length,
              checksHeld: heldByChecks,
              groupIntervention,
              customerStatePresent: states.length > 0,
              interactive: Boolean(parsedDecision.interactive),
              replyChars: parsedDecision.replyText.length
            },
            decidedAt: Date.now()
          });
        } catch (err: unknown) {
          logEvent('warn', 'draft_outcome_record_failed', { chatId: message.chatId, error: describeError(err) });
        }
      }
    }

    // Distillation is fire-and-forget and never blocks the live reply path.
    if (!options.dryRun && this.contextFoldEngine) {
      void this.contextFoldEngine.triggerFoldCheck(message.chatId);
    }

    // #321: the trace is stored beside the turn so the dashboard can show it next to the sent
    // reply as well as the draft; a failed trace write never blocks the reply.
    if (!options.dryRun && parsedDecision.ruleTrace) {
      try {
        this.memoryStore.saveRuleTrace({
          chatId: message.chatId,
          inboundMessageId: message.id,
          trace: parsedDecision.ruleTrace,
          createdAt: Date.now()
        });
      } catch (err: unknown) {
        logEvent('warn', 'rule_trace_save_failed', { chatId: message.chatId, error: describeError(err) });
      }
    }

    // #320: the claim-gate verdict is stored beside the turn the same way, so the sent reply
    // renders its gate evidence next to the message; a blocked verdict persists too, because
    // the draft it held may be approved and sent later. A failed write never blocks the reply.
    if (!options.dryRun && parsedDecision.claimGate && parsedDecision.claimGate.claims.length > 0) {
      try {
        this.memoryStore.saveClaimGateTrace({
          chatId: message.chatId,
          inboundMessageId: message.id,
          trace: parsedDecision.claimGate,
          createdAt: Date.now()
        });
      } catch (err: unknown) {
        logEvent('warn', 'claim_gate_trace_save_failed', { chatId: message.chatId, error: describeError(err) });
      }
    }

    // #321: the windows the next turn inherits, resolved through the late match. Only a real
    // turn advances a window: a dry run must leave the chat exactly as it found it, and a failed
    // write costs continuity, never the reply.
    if (!options.dryRun && turnRules.length > 0) {
      try {
        this.memoryStore.saveRuleWindows(
          message.chatId,
          resolveContinuousWindows(turnRules, ruleSelection, applicableRules),
          Date.now()
        );
      } catch (err: unknown) {
        logEvent('warn', 'rule_windows_save_failed', { chatId: message.chatId, error: describeError(err) });
      }
    }

    // #459: the decision carries the pinned prompt stamp, and the turn's usage-ledger
    // entry records the composed hash + version ids that produced it beside the
    // provider's real token counts (null where the provider reported none).
    if (turnPrompt) {
      parsedDecision.promptStamp = turnPrompt.stamp;
      recordTurnUsage();
    }

    // #330: the wait text delivery will apply to this reply, as sent (after disclosure is added).
    parsedDecision.simulatedDelayMs = shouldSendImmediately && !parsedDecision.sendAsVoiceNote && parsedDecision.replyText
      ? planReplyBubbles(parsedDecision.replyText, this.persona, message.id).reduce((total, bubble) => total + bubble.simulatedDelayMs, 0)
      : 0;

    return {
      decision: parsedDecision,
      draftCreated,
      shouldSendImmediately
    };
  }
}
