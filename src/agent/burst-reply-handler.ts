/**
 * The burst reply pipeline, moved out of createFableWhatsAppAgent in src/index.ts (#270) with no
 * behavior change: one fused burst of customer messages is persisted, gated, answered or drafted,
 * and its inbound jobs settled. The composition root passes what it needs as deps.
 */
import { runInboundAutomations } from '../crm/inbound-automations';
import { classifySendState, shouldStandDown, summarizeAutomationDispatches } from './automation-standdown';
import { runBusinessHoursForBurst } from './business-hours-lane';
import { startReplyTyping } from './reply-typing';
import type { ModeratorAgent } from '../ai/moderator-agent';
import type { FusedBurst } from '../domain/burst-accumulator';
import { InboundJobLedger } from '../domain/inbound-job-ledger';
import { withDraftHold } from '../domain/draft-hold-explanation';
import { deliverBubbles } from '../domain/bubble-delivery';
import type { AgentTurnCoordinator, DecisionResult } from './turn-coordinator';
import { planReplyBubbles } from '../domain/reply-pacing';
import { pacingDelays, planPacing, sampleReplyDelayMs, PRESENCE_DEFERRAL_CAP_MS } from '../domain/pacing-plan';
import { planVoiceReply } from '../domain/voice-reply-plan';
import type { PacingRecord, SendIntentInput } from '../domain/send-ledger';
import type { MemoryStore } from '../domain/memory-store';
import type { SendIntentService } from '../domain/send-intent-service';
import type { WebhookReplayService } from '../domain/webhook-archive';
import { validateInteractivePayload } from '../domain/interactive-message';
import { validatePollPayload } from '../domain/poll-message';
import { renderContactSummary, renderLocationSummary } from '../domain/location-contact-message';
import { resolveSharePayload } from '../domain/shareable-sources';
import type { HumanRateLimiter } from '../domain/rate-limiter';
import type { AutomationReplyDispatch, ChatMessage } from '../domain/types';
import type { FlywheelStore } from '../flywheel/flywheel-store';
import type { SSEBroadcaster } from '../server/sse';
import { mapInteractiveSelection, type CatalogEmission, type CatalogSource } from '../domain/event-catalog';
import type { WhatsAppSocketClient } from '../transport/whatsapp-socket';
import type { MetaCloudApi } from '../transport/meta-cloud-api';
import type { ReflectionWorker } from './reflection-worker';
import { describeBurst, describeError, hashChatId, logEvent } from '../observability/safe-log';

/** What the burst handler needs from the composition root. Late-bound members are read per burst. */
export interface BurstReplyHandlerDeps {
  readonly transportMode: string;
  readonly sse: SSEBroadcaster;
  readonly memoryStore: MemoryStore;
  readonly emitCatalog: (emission: CatalogEmission, source: CatalogSource) => void;
  readonly rateLimiter: HumanRateLimiter;
  readonly learningBrandId: string;
  readonly moderatorAgent: ModeratorAgent;
  readonly deferredServices: { readonly sendIntents?: SendIntentService };
  readonly coordinator: AgentTurnCoordinator;
  readonly newContactChats: Set<string>;
  readonly webhookReplayRef: { current?: WebhookReplayService };
  readonly reflectionWorker: ReflectionWorker | undefined;
  readonly flywheelStore: FlywheelStore | undefined;
  readonly whatsappClient: WhatsAppSocketClient | undefined;
  readonly metaClient: MetaCloudApi | undefined;
  readonly voiceTransportReady: boolean;
  readonly onHandoffDraftCreated?: (chatId: string) => void;
}

export function createBurstReplyHandler(deps: BurstReplyHandlerDeps): (burst: FusedBurst) => Promise<void> {
  return async (burst: FusedBurst) => {
    const fusedMsg: ChatMessage = {
      id: burst.lastMessageId,
      chatId: burst.chatId,
      sender: burst.sender,
      senderName: burst.senderName,
      text: burst.fusedText,
      timestamp: burst.timestamp,
      isFromMe: false,
      type: 'text',
      replyToId: burst.replyToId,
      quotedMessage: burst.quotedMessage,
      ...(burst.interactiveSelection ? { interactiveSelection: burst.interactiveSelection } : {})
    };

    logEvent('info', 'burst_fused', describeBurst(fusedMsg));

    // #331: admission-time read receipts. The burst is admitted for agent
    // processing, so the customer's message is marked read now — not only
    // when a reply happens to go out. Human-mode chats stay unmarked (the
    // owner has not seen them), and the job ledger makes the mark
    // idempotent across recovery re-drives. Failures never block the turn.
    let admissionReadMarkedAt: number | undefined;
    {
      const persona = deps.moderatorAgent.getPersona();
      const mode = deps.memoryStore.getChat(fusedMsg.chatId)?.agentMode;
      if (persona.readReceipts !== false && (mode === 'autopilot' || mode === 'copilot')) {
        const jobs = deps.memoryStore.getInboundJobLedger();
        const jobId = InboundJobLedger.jobIdFor(fusedMsg.chatId, fusedMsg.id);
        admissionReadMarkedAt = jobs.readMarkedAt(jobId);
        if (admissionReadMarkedAt === undefined) {
          try {
            const marked = deps.metaClient
              ? await deps.metaClient.markRead(fusedMsg.id)
              : deps.whatsappClient ? await deps.whatsappClient.markRead(fusedMsg.chatId, fusedMsg.id) : false;
            if (marked) {
              admissionReadMarkedAt = Date.now();
              jobs.markReadMarked(jobId, admissionReadMarkedAt);
            }
          } catch (err) {
            logEvent('warn', 'admission_read_receipt_failed', { error: describeError(err) });
          }
        }
      }
    }

    deps.reflectionWorker?.recordActivity(fusedMsg.chatId, fusedMsg.timestamp);

    const isNewContact = deps.newContactChats.delete(fusedMsg.chatId);
    const crmStore = deps.memoryStore.getCrmStore();
    // #415: precise per-reply dispatch outcomes decide the stand-down. Tag/stage-only
    // automations dispatch nothing; a terminally failed reply never reached the
    // customer, so the moderator may still answer; an unknown outcome holds the reply.
    const automationDispatches: AutomationReplyDispatch[] = [];
    let automationSignal = summarizeAutomationDispatches([]);
    if (crmStore.listAutomations().some((rule) => rule.enabled)) {
      try {
        let autoReplyIndex = 0;
        const autoResult = await runInboundAutomations({
          crmStore,
          memoryStore: deps.memoryStore,
          // #458 slice 3: automation stage moves feed flywheel stage accounting.
          onStageTransition: deps.flywheelStore
            ? (input) => deps.flywheelStore?.recordTurnEvent({ brandId: deps.learningBrandId, kind: 'stage_transition', ...input })
            : undefined,
          chatId: fusedMsg.chatId,
          text: fusedMsg.text ?? '',
          isNewContact,
          selection: fusedMsg.interactiveSelection,
          sendInteractive: async (targetChatId, payload) => {
            const sendIntents = deps.deferredServices.sendIntents;
            if (!sendIntents) return;
            const replyIdx = ++autoReplyIndex;
            await deps.rateLimiter.enqueue(targetChatId, async () => {
              await sendIntents.sendInteractive({
                sourceKind: 'autopilot',
                sourceId: `${fusedMsg.chatId}:${fusedMsg.id}:automation-interactive:${replyIdx}`,
                sourceRevision: 1,
                actionKind: 'interactive',
                chatId: targetChatId,
                text: payload.body,
                interactive: payload,
                policyRevision: deps.moderatorAgent.getPolicy().version
              });
              deps.sse.broadcast('chat_updated', { chatId: targetChatId });
            });
          },
          sendPoll: async (targetChatId, payload) => {
            const sendIntents = deps.deferredServices.sendIntents;
            if (!sendIntents) return;
            const replyIdx = ++autoReplyIndex;
            await deps.rateLimiter.enqueue(targetChatId, async () => {
              await sendIntents.sendPoll({
                sourceKind: 'autopilot',
                sourceId: `${fusedMsg.chatId}:${fusedMsg.id}:automation-poll:${replyIdx}`,
                sourceRevision: 1,
                actionKind: 'poll',
                chatId: targetChatId,
                text: payload.question,
                poll: payload,
                policyRevision: deps.moderatorAgent.getPolicy().version
              });
              deps.sse.broadcast('chat_updated', { chatId: targetChatId });
            });
          },
          sendLocation: async (targetChatId, payload) => {
            const sendIntents = deps.deferredServices.sendIntents;
            if (!sendIntents) return;
            const replyIdx = ++autoReplyIndex;
            await deps.rateLimiter.enqueue(targetChatId, async () => {
              await sendIntents.sendLocation({
                sourceKind: 'autopilot',
                sourceId: `${fusedMsg.chatId}:${fusedMsg.id}:automation-location:${replyIdx}`,
                sourceRevision: 1,
                actionKind: 'location',
                chatId: targetChatId,
                text: renderLocationSummary(payload),
                location: payload,
                policyRevision: deps.moderatorAgent.getPolicy().version
              });
              deps.sse.broadcast('chat_updated', { chatId: targetChatId });
            });
          },
          sendContact: async (targetChatId, payload) => {
            const sendIntents = deps.deferredServices.sendIntents;
            if (!sendIntents) return;
            const replyIdx = ++autoReplyIndex;
            await deps.rateLimiter.enqueue(targetChatId, async () => {
              await sendIntents.sendContact({
                sourceKind: 'autopilot',
                sourceId: `${fusedMsg.chatId}:${fusedMsg.id}:automation-contact:${replyIdx}`,
                sourceRevision: 1,
                actionKind: 'contact',
                chatId: targetChatId,
                text: renderContactSummary(payload),
                contact: payload,
                policyRevision: deps.moderatorAgent.getPolicy().version
              });
              deps.sse.broadcast('chat_updated', { chatId: targetChatId });
            });
          },
          sendText: async (targetChatId, text) => {
            const sendIntents = deps.deferredServices.sendIntents;
            if (!sendIntents) return { disposition: 'failed' as const, state: 'unavailable' };
            const replyIdx = ++autoReplyIndex;
            let dispatch: AutomationReplyDispatch = { disposition: 'unknown', state: 'dispatch_incomplete' };
            try {
              await deps.rateLimiter.enqueue(targetChatId, async () => {
                const sent = await sendIntents.sendText({
                  sourceKind: 'autopilot',
                  sourceId: `${fusedMsg.chatId}:${fusedMsg.id}:automation:${replyIdx}`,
                  sourceRevision: 1,
                  actionKind: 'text',
                  chatId: targetChatId,
                  text,
                  policyRevision: deps.moderatorAgent.getPolicy().version
                });
                dispatch = { disposition: classifySendState(sent.intent.state), intentId: sent.intent.id, state: sent.intent.state };
                deps.sse.broadcast('chat_updated', { chatId: targetChatId });
              });
            } finally {
              automationDispatches.push(dispatch);
            }
            return dispatch;
          }
        });
        automationSignal = autoResult.automation;
        if (autoResult.appliedTags.length > 0 || autoResult.updatedStage) {
          deps.sse.broadcast('chat_updated', { chatId: fusedMsg.chatId });
        }
      } catch (err) {
        // A mid-run failure keeps the dispatches already recorded: partial success
        // still stands the moderator down instead of double-texting.
        automationSignal = summarizeAutomationDispatches(automationDispatches);
        logEvent('warn', 'crm_inbound_automation_failed', { error: describeError(err), disposition: automationSignal.disposition });
      }
    }
    if (automationSignal.dispatches.length > 0) {
      logEvent('info', 'automation_dispatch', {
        chat: hashChatId(fusedMsg.chatId), disposition: automationSignal.disposition,
        dispatched: automationSignal.dispatchedCount, failed: automationSignal.failedCount,
        unknown: automationSignal.unknownCount, rules: automationSignal.ruleIds.join(',')
      });
    }

    // #906: business-hours lane, after automations and before the
    // moderator turn. A dispatched notice/greeting joins the automation
    // signal so #415 holds the moderator's reply — never double-texted.
    {
      const sendIntents = deps.deferredServices.sendIntents;
      const laneDispatch = sendIntents ? await runBusinessHoursForBurst(
        {
          persona: () => deps.moderatorAgent.getPersona(),
          personaConfigured: () => deps.moderatorAgent.isPersonaConfigured(),
          policyRevision: () => deps.moderatorAgent.getPolicy().version,
          history: (chatId) => deps.memoryStore.getMessages(chatId, 50),
          agentMode: (chatId) => deps.memoryStore.getChat(chatId)?.agentMode ?? 'autopilot',
          sendText: (input) => sendIntents.sendText(input),
          sendInteractive: (input) => sendIntents.sendInteractive(input),
        },
        {
          chatId: fusedMsg.chatId,
          messageId: fusedMsg.id,
          messageTimestamp: fusedMsg.timestamp,
          burstMessageIds: burst.messages.map((message) => message.id),
          hasInteractiveSelection: Boolean(fusedMsg.interactiveSelection),
          automationDisposition: automationSignal.disposition,
        },
      ) : undefined;
      if (laneDispatch) {
        automationSignal = summarizeAutomationDispatches([...automationSignal.dispatches, laneDispatch]);
        deps.sse.broadcast('chat_updated', { chatId: fusedMsg.chatId });
      }
    }

    const typing = startReplyTyping(deps, fusedMsg);
    try {

      const inboundLedger = deps.memoryStore.getInboundJobLedger();
      const answeredIngress = inboundLedger.answeredIngress(fusedMsg.chatId, burst.messages.map((message) => message.id));
      const deliverDecision = async (result: DecisionResult) => {
        await typing?.stop();
        // Broadcast thought & reasoning to live UI
        deps.sse.broadcast('agent_thought', {
          chatId: fusedMsg.chatId,
          messageId: fusedMsg.id,
          decision: result.decision
        });

        if (result.decision.securityAlert?.detected) {
          logEvent('warn', 'security_prompt_injection_detected', {
            chat: hashChatId(fusedMsg.chatId),
            categories: result.decision.securityAlert.categories.join(',')
          });
          deps.sse.broadcast('security_alert', {
            chatId: fusedMsg.chatId,
            messageId: fusedMsg.id,
            ...result.decision.securityAlert
          });
          deps.sse.broadcast('chat_updated', { chatId: fusedMsg.chatId, agentMode: 'human' });
        }

        if (result.draftCreated) {
          logEvent('info', 'draft_created', { chat: hashChatId(fusedMsg.chatId) });
          deps.sse.broadcast('new_draft', withDraftHold(result.draftCreated));
          deps.onHandoffDraftCreated?.(fusedMsg.chatId);
        }

        // #415: the stand-down rides the agent_thought decision above; broadcast it
        // explicitly too so the cockpit can show why no autopilot reply followed.
        if (result.decision.automationStandDown) {
          deps.sse.broadcast('automation_standdown', {
            chatId: fusedMsg.chatId,
            messageId: fusedMsg.id,
            ...result.decision.automationStandDown
          });
          deps.sse.broadcast('chat_updated', { chatId: fusedMsg.chatId });
        }

        // #333: an acknowledgement can be a reaction with no text; it is delivered on its own.
        // #622: a share selection delivers its configured payload even with no text.
        if (result.shouldSendImmediately && (result.decision.replyText || result.decision.suggestedReaction || result.decision.shareSelection)) {
          await deps.rateLimiter.enqueue(fusedMsg.chatId, async () => {
            const capHold = deps.coordinator.checkAutopilotReplyCap(fusedMsg);
            if (capHold) {
              if (capHold.draftCreated) {
                deps.sse.broadcast('new_draft', withDraftHold(capHold.draftCreated));
                deps.onHandoffDraftCreated?.(fusedMsg.chatId);
              }
              deps.sse.broadcast('agent_thought', { chatId: fusedMsg.chatId, messageId: fusedMsg.id, decision: capHold.decision });
              deps.sse.broadcast('chat_updated', { chatId: fusedMsg.chatId });
              return;
            }
            const sendIntents = deps.deferredServices.sendIntents;
            if (!sendIntents) throw new Error('SendIntentService not initialized');
            // #459: every send this turn produces carries the prompt stamp that wrote it.
            const turnPromptStamp: { promptHash?: string; promptVersionIds?: string[] } = result.decision.promptStamp
              ? { promptHash: result.decision.promptStamp.hash, promptVersionIds: result.decision.promptStamp.layers.map((layer) => layer.versionId) }
              : {};

            // 1. #329: the reaction is a ledgered send; it is recorded only after the transport accepted it.
            const emoji = result.decision.suggestedReaction;
            // #333: true only when the ledger proves the reaction never left; an uncertain send may have arrived.
            let reactionNotSent = false;
            if (emoji) {
              try {
                const reaction = await sendIntents.sendReaction({
                  sourceKind: 'autopilot',
                  sourceId: `${fusedMsg.chatId}:${fusedMsg.id}:reaction`,
                  sourceRevision: 1,
                  actionKind: 'reaction',
                  chatId: fusedMsg.chatId,
                  text: emoji,
                  replyToMessageId: fusedMsg.id,
                  policyRevision: deps.moderatorAgent.getPolicy().version,
                  ...turnPromptStamp
                });
                reactionNotSent = reaction.intent.state === 'failed';
                if (reaction.intent.state !== 'accepted') {
                  logEvent('warn', 'reaction_delivery_pending', { state: reaction.intent.state });
                }
              } catch (err) {
                reactionNotSent = true;
                logEvent('warn', 'reaction_delivery_failed', { error: describeError(err) });
              }
            }

            // #333: an acknowledgement whose reaction could not be delivered is answered in a few words.
            const replyText = result.decision.replyText
              ?? (reactionNotSent ? result.decision.acknowledgement?.fallbackText ?? '' : '');

            // #622: the configured payload is read from settings now and
            // sent through the ledger with every guard the text path gets;
            // the accompanying text follows as a normal bubble below.
            if (result.decision.shareSelection) {
              const selection = result.decision.shareSelection;
              const payload = resolveSharePayload(deps.moderatorAgent.getPersona(), selection);
              if (!payload) {
                logEvent('warn', 'share_source_unavailable_at_delivery', { kind: selection.kind, sourceId: selection.sourceId });
              } else if ('location' in payload) {
                const shareResult = await sendIntents.sendLocation({
                  sourceKind: 'autopilot',
                  sourceId: `${fusedMsg.chatId}:${fusedMsg.id}:share:${selection.sourceId}`,
                  sourceRevision: 1,
                  actionKind: 'location',
                  chatId: fusedMsg.chatId,
                  text: renderLocationSummary(payload.location),
                  location: payload.location,
                  replyToMessageId: fusedMsg.id,
                  policyRevision: deps.moderatorAgent.getPolicy().version
                });
                if (!['accepted', 'delivered', 'read'].includes(shareResult.intent.state)) {
                  logEvent('warn', 'share_delivery_pending', { kind: selection.kind, state: shareResult.intent.state });
                }
              } else {
                const shareResult = await sendIntents.sendContact({
                  sourceKind: 'autopilot',
                  sourceId: `${fusedMsg.chatId}:${fusedMsg.id}:share:${selection.sourceId}`,
                  sourceRevision: 1,
                  actionKind: 'contact',
                  chatId: fusedMsg.chatId,
                  text: renderContactSummary(payload.contact),
                  contact: payload.contact,
                  replyToMessageId: fusedMsg.id,
                  policyRevision: deps.moderatorAgent.getPolicy().version
                });
                if (!['accepted', 'delivered', 'read'].includes(shareResult.intent.state)) {
                  logEvent('warn', 'share_delivery_pending', { kind: selection.kind, state: shareResult.intent.state });
                }
              }
            }
            if (!replyText) {
              deps.sse.broadcast('chat_updated', { chatId: fusedMsg.chatId });
              return;
            }

            // #508: sample this turn's reply delay once, at admission of the
            // decision. The clock starts at the burst close and model time
            // counts toward the sample; 0/0 keeps today's timing. Presence
            // deferral (#496) rides the same durable timeline on Baileys.
            const replyPersona = deps.moderatorAgent.getPersona();
            const sampledDelayMs = sampleReplyDelayMs(
              replyPersona.replyDelayMinSeconds ?? 0, replyPersona.replyDelayMaxSeconds ?? 0, Math.random
            );
            const burstCloseAt = fusedMsg.timestamp;
            const presenceCapMs = deps.transportMode === 'baileys' && replyPersona.presenceAwareTurnTaking !== false
              ? PRESENCE_DEFERRAL_CAP_MS : 0;
            const replyPacing = (deadlineAt: number, thinkMs: number, bubbles: Array<{ typingMs: number; gapMs: number }>): PacingRecord | undefined =>
              sampledDelayMs > 0 || presenceCapMs > 0 ? {
                v: 1,
                sampledDelayMs,
                burstCloseAt,
                deadlineAt,
                thinkMs,
                bubbles,
                ...(admissionReadMarkedAt !== undefined ? { readMarkedAt: admissionReadMarkedAt } : {}),
                presenceCapMs,
                deferralUsedMs: 0
              } : undefined;

            // #418: an offered prompt goes out as choices (native on Meta,
            // numbered text on Baileys), with the final reply text as its body.
            if (result.decision.interactive) {
              const validated = validateInteractivePayload({ ...result.decision.interactive, body: replyText });
              if (validated.ok) {
                const interactiveResult = await sendIntents.sendInteractive({
                  sourceKind: 'autopilot',
                  sourceId: `${fusedMsg.chatId}:${fusedMsg.id}:interactive`,
                  sourceRevision: 1,
                  actionKind: 'interactive',
                  chatId: fusedMsg.chatId,
                  text: validated.value.body,
                  interactive: validated.value,
                  replyToMessageId: fusedMsg.id,
                  answeredIngress: answeredIngress > 0 ? answeredIngress : undefined,
                  ...(sampledDelayMs > 0 ? { notBeforeAt: burstCloseAt + sampledDelayMs } : {}),
                  pacing: replyPacing(burstCloseAt + sampledDelayMs, Math.max(0, burstCloseAt + sampledDelayMs - Date.now()), [{ typingMs: 0, gapMs: 0 }]),
                  policyRevision: deps.moderatorAgent.getPolicy().version,
                  ...turnPromptStamp
                });
                if (!['accepted', 'delivered', 'read'].includes(interactiveResult.intent.state)) {
                  logEvent('warn', 'interactive_delivery_pending', { state: interactiveResult.intent.state });
                }
                deps.sse.broadcast('chat_updated', { chatId: fusedMsg.chatId });
                return;
              }
              logEvent('warn', 'interactive_prompt_dropped', { reason: 'final reply text broke Meta caps; sending text' });
            }

            // #497: an offered poll goes out as a native poll (Baileys).
            // Without a poll transport the decision degrades to its text
            // rendering instead of failing the turn.
            if (result.decision.poll) {
              const validated = validatePollPayload({ ...result.decision.poll, question: replyText });
              if (validated.ok && sendIntents.pollAvailable) {
                const pollResult = await sendIntents.sendPoll({
                  sourceKind: 'autopilot',
                  sourceId: `${fusedMsg.chatId}:${fusedMsg.id}:poll`,
                  sourceRevision: 1,
                  actionKind: 'poll',
                  chatId: fusedMsg.chatId,
                  text: validated.value.question,
                  poll: validated.value,
                  replyToMessageId: fusedMsg.id,
                  policyRevision: deps.moderatorAgent.getPolicy().version
                });
                if (!['accepted', 'delivered', 'read'].includes(pollResult.intent.state)) {
                  logEvent('warn', 'poll_delivery_pending', { state: pollResult.intent.state });
                }
                deps.sse.broadcast('chat_updated', { chatId: fusedMsg.chatId });
                return;
              }
              logEvent('warn', 'poll_prompt_dropped', { reason: validated.ok ? 'poll transport unavailable; sending text' : 'final reply text broke poll caps; sending text' });
            }

            // 2. Decide between Voice Note (PTT) vs Split Text Bubbles. #1040: links, numbers and
            // codes follow the voice note as text, and the owner may mirror a customer's voice note.
            const voicePlan = deps.voiceTransportReady ? planVoiceReply({
              modelChoseVoice: result.decision.sendAsVoiceNote === true,
              mode: replyPersona.voiceReplyMode,
              customerSentVoice: burst.messages.some((message) => message.mediaKind === 'voice'),
              isGroup: fusedMsg.chatId.endsWith('@g.us'),
              replyText,
              hasStructuredPayload: Boolean(result.decision.shareSelection || result.decision.booking || result.decision.mediaAttachments?.length),
            }) : undefined;
            if (voicePlan) {
              const voiceResult = await sendIntents.sendVoice({
                sourceKind: 'autopilot',
                sourceId: `${fusedMsg.chatId}:${fusedMsg.id}:voice`,
                sourceRevision: 1,
                actionKind: 'voice',
                chatId: fusedMsg.chatId,
                text: voicePlan.spoken,
                replyToMessageId: fusedMsg.id,
                answeredIngress: answeredIngress > 0 ? answeredIngress : undefined,
                // The recording indicator runs ~2.5s inside the send, so it
                // starts that much before the sampled deadline.
                ...(sampledDelayMs > 0 ? { notBeforeAt: Math.max(Date.now(), burstCloseAt + sampledDelayMs - 2500) } : {}),
                pacing: replyPacing(burstCloseAt + sampledDelayMs, Math.max(0, burstCloseAt + sampledDelayMs - Date.now()), [{ typingMs: 2500, gapMs: 0 }]),
                policyRevision: deps.moderatorAgent.getPolicy().version,
                ...turnPromptStamp
              });
              if (voiceResult.intent.state !== 'accepted') {
                logEvent('warn', 'voice_delivery_pending', { state: voiceResult.intent.state });
              }
              if (voicePlan.companion) {
                const companionResult = await sendIntents.sendText({
                  sourceKind: 'autopilot',
                  sourceId: `${fusedMsg.chatId}:${fusedMsg.id}:voice-companion`,
                  sourceRevision: 1,
                  actionKind: 'text',
                  chatId: fusedMsg.chatId,
                  text: voicePlan.companion,
                  answeredIngress: answeredIngress > 0 ? answeredIngress : undefined,
                  afterIntentId: voiceResult.intent.id,
                  policyRevision: deps.moderatorAgent.getPolicy().version
                });
                if (!['accepted', 'delivered', 'read', 'queued'].includes(companionResult.intent.state)) {
                  logEvent('warn', 'voice_companion_delivery_pending', { state: companionResult.intent.state });
                }
              }
              deps.sse.broadcast('chat_updated', { chatId: fusedMsg.chatId });
              return;
            }

            // Natural multi-bubble human splitting for text replies
            const bubbles = planReplyBubbles(replyText, replyPersona, fusedMsg.id);
            // #331: one timeline for the turn. The model's own time counts toward the think pause, the
            // typing wait per bubble comes from the plan, and the whole thing stays under the owner's
            // ceiling. The customer's message is marked read before the first indicator.
            // #508: when the owner set a reply-delay range, the sampled delay
            // is the plan's total budget instead of the latency ceiling.
            const elapsedMs = Math.max(0, Date.now() - fusedMsg.timestamp);
            const pacing = planPacing({
              inboundChars: (fusedMsg.text ?? '').length,
              bubbles: bubbles.map((bubble) => ({ chars: bubble.text.length })),
              elapsedSinceBurstMs: elapsedMs,
              replyDelayMs: sampledDelayMs,
              settings: {
                charsPerSecond: replyPersona.charsPerSecond,
                maxReplyLatencyMs: replyPersona.maxReplyLatencyMs,
                readReceipts: replyPersona.readReceipts,
                simulateTypingDelay: replyPersona.simulateTypingDelay
              }
            });
            const typingDelays = pacingDelays(bubbles, pacing);
            logEvent('info', 'auto_reply_started', { bubbles: bubbles.length, pacingMs: pacing.totalMs, sampledDelayMs });

            // #508: the timeline is durable. The first bubble becomes due
            // when its composing window should start (deadline minus its
            // typing time); the retry scanner drives it from there, so a
            // restart during the wait neither loses nor duplicates it.
            const deadlineAt = burstCloseAt + (sampledDelayMs > 0 ? sampledDelayMs : elapsedMs + pacing.totalMs);
            const composingStartAt = sampledDelayMs > 0
              ? Math.max(Date.now(), deadlineAt - (typingDelays[0] ?? 0)) : undefined;
            const timeline = replyPacing(deadlineAt, pacing.thinkMs, pacing.bubbles);

            // WA-015: commit every bubble durably as one batch BEFORE the first dispatch.
            // A crash mid-replay resumes from the ledger instead of re-splitting, and the
            // predecessor gate keeps bubbles strictly ordered across retries.
            const batch = await sendIntents.createTextBatch(bubbles.map((bubble, i) => {
              const part: SendIntentInput = {
                sourceKind: 'autopilot',
                sourceId: `${fusedMsg.chatId}:${fusedMsg.id}:part-${i + 1}-of-${bubbles.length}`,
                sourceRevision: 1,
                actionKind: 'text',
                chatId: fusedMsg.chatId,
                text: bubble.text,
                replyToMessageId: i === 0 ? fusedMsg.id : undefined,
                simulatedDelayMs: typingDelays[i] ?? bubble.simulatedDelayMs,
                answeredIngress: answeredIngress > 0 ? answeredIngress : undefined,
                policyRevision: deps.moderatorAgent.getPolicy().version,
                promptHash: turnPromptStamp.promptHash,
                promptVersionIds: turnPromptStamp.promptVersionIds
              };
              if (i === 0 && composingStartAt !== undefined) part.notBeforeAt = composingStartAt;
              if (i === 0 && timeline) part.pacing = timeline;
              return part;
            }));

            // #508: while the sampled wait is still running, the live turn
            // hands the batch to the durable scanner instead of blocking
            // the chat's turn lane; a newer inbound withdraws it there.
            const delayPending = composingStartAt !== undefined && composingStartAt > Date.now();
            const delivery = delayPending
              ? { sent: [] as string[], superseded: [] as string[], stoppedAt: 'reply_delay_scheduled' }
              : await sendIntents.withLiveBatch(batch, () => deliverBubbles(batch, {
              dispatch: async (intentId) => {
                const index = batch.findIndex((part) => part.intent.id === intentId);
                if (batch[index]?.intent.state === 'queued') {
                  const pause = index === 0 ? pacing.thinkMs
                    : batch[index - 1]?.intent.state === 'queued' ? pacing.bubbles[index - 1]?.gapMs ?? 0 : 0;
                  if (pause > 0) await Bun.sleep(pause);
                }
                return sendIntents.dispatch(intentId);
              },
              supersede: (intentId, reason) => deps.memoryStore.getSendLedger().supersede(intentId, reason) !== undefined,
              onAccepted: () => deps.sse.broadcast('chat_updated', { chatId: fusedMsg.chatId }),
            }));
            if (delayPending) {
              logEvent('info', 'reply_delay_scheduled', { sampledDelayMs, bubbles: batch.length });
            }
            if (delivery.stoppedAt && !delayPending) logEvent('warn', 'reply_bubbles_stopped', { state: delivery.stoppedAt });

            // #464: product media follows the text it belongs to — cover photo
            // first, then the owner-approved voice presentation. Each is its
            // own ledgered send chained after the batch's last bubble
            // (#508), so it waits out the reply delay with the text and is
            // withdrawn with it; a media failure never unsends the reply.
            if (result.decision.mediaAttachments?.length) {
              const lastBubble = batch[batch.length - 1]?.intent;
              for (const attachment of result.decision.mediaAttachments) {
                try {
                  if (attachment.kind === 'image') {
                    if (!deps.whatsappClient || deps.metaClient) continue;
                    const imageResult = await sendIntents.sendImage({
                      sourceKind: 'autopilot',
                      sourceId: `${fusedMsg.chatId}:${fusedMsg.id}:product-image-${attachment.sku ?? 'item'}`,
                      sourceRevision: 1,
                      actionKind: 'image',
                      chatId: fusedMsg.chatId,
                      text: attachment.caption ?? '',
                      mediaUrl: attachment.url,
                      replyToMessageId: fusedMsg.id,
                      answeredIngress: answeredIngress > 0 ? answeredIngress : undefined,
                      afterIntentId: lastBubble?.id,
                      ...(sampledDelayMs > 0 ? { notBeforeAt: deadlineAt } : {}),
                      pacing: timeline,
                      policyRevision: deps.moderatorAgent.getPolicy().version
                    });
                    if (!['accepted', 'delivered', 'read', 'queued'].includes(imageResult.intent.state)) {
                      logEvent('warn', 'product_image_delivery_pending', { state: imageResult.intent.state });
                    }
                  } else if (deps.voiceTransportReady) {
                    const voiceResult = await sendIntents.sendVoice({
                      sourceKind: 'autopilot',
                      sourceId: `${fusedMsg.chatId}:${fusedMsg.id}:product-presentation-${attachment.sku ?? 'item'}`,
                      sourceRevision: 1,
                      actionKind: 'voice',
                      chatId: fusedMsg.chatId,
                      text: attachment.text,
                      replyToMessageId: fusedMsg.id,
                      answeredIngress: answeredIngress > 0 ? answeredIngress : undefined,
                      afterIntentId: lastBubble?.id,
                      ...(sampledDelayMs > 0 ? { notBeforeAt: deadlineAt } : {}),
                      pacing: timeline,
                      policyRevision: deps.moderatorAgent.getPolicy().version
                    });
                    if (!['accepted', 'delivered', 'read', 'queued'].includes(voiceResult.intent.state)) {
                      logEvent('warn', 'product_presentation_delivery_pending', { state: voiceResult.intent.state });
                    }
                  }
                } catch (err) {
                  logEvent('warn', 'product_media_delivery_failed', { error: describeError(err) });
                }
              }
              deps.sse.broadcast('chat_updated', { chatId: fusedMsg.chatId });
            }
          });
        }

      };
      const result = await deps.coordinator.processInboundMessage(fusedMsg, {
        automation: automationSignal,
        automationReplied: shouldStandDown(automationSignal),
        burstSize: burst.messages.length,
        // #495: the coordinator refreshes every burst member's focal text.
        burstMessageIds: burst.messages.map((message) => message.id)
      }, deliverDecision);

      // #461: a Baileys legacy tap resolves inside the moderator turn;
      // emit the same catalog outcome the Meta path emits at ingress.
      if (deps.transportMode === 'baileys' && fusedMsg.interactiveSelection?.status === 'no_prompt' &&
          result.decision.interactiveSelection) {
        deps.emitCatalog(
          mapInteractiveSelection(fusedMsg.chatId, fusedMsg.id, result.decision.interactiveSelection),
          'baileys',
        );
      }

      // WA-005: the turn's durable jobs are done once the decision executed.
      // A fail-closed rejection means the turn NEVER processed: release the
      // job for a later retry instead of completing it, or the customer's
      // message would be answered never (review triage on #97, comment 3).
      const retryIntents = new Set(['turn_queue_expired', 'admission_full', 'planner_lane_busy']);
      for (const m of burst.messages) {
        const jobId = InboundJobLedger.jobIdFor(m.chatId, m.id);
        if (retryIntents.has(result.decision.intent ?? '')) {
          deps.memoryStore.getInboundJobLedger().failAttempt(jobId, result.decision.intent ?? 'queue_rejected');
        } else {
          deps.memoryStore.getInboundJobLedger().complete(jobId);
        }
      }
      deps.webhookReplayRef.current?.refreshAlert();
    } catch (err: unknown) {
      logEvent('error', 'agent_processing_error', { error: describeError(err) });
      for (const m of burst.messages) {
        deps.memoryStore.getInboundJobLedger().failAttempt(
          InboundJobLedger.jobIdFor(m.chatId, m.id), describeError(err)
        );
      }
      deps.webhookReplayRef.current?.refreshAlert();
    } finally {
      await typing?.stop();
    }
  };
}
