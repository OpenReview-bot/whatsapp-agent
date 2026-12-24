import { runPollAutomations } from '../crm/inbound-automations';
import { classifySendState } from '../agent/automation-standdown';
import type { AutomationReplyDispatch } from '../domain/types';
import type { BroadcastOrchestrator } from '../agent/broadcast-orchestrator';
import type { ModeratorAgent } from '../ai/moderator-agent';
import type { MemoryStore } from '../domain/memory-store';
import type { SendIntentService } from '../domain/send-intent-service';
import type { ChatwootBridge } from '../integrations/chatwoot/chatwoot-bridge';
import type { OutboundGate } from '../domain/outbound-budget';
import type { WhatsAppVerificationService } from '../domain/whatsapp-verification';
import { mapPollVoteHashes } from '../domain/poll-vote-crypto';
import type { HumanRateLimiter } from '../domain/rate-limiter';
import type { FlywheelStore } from '../flywheel/flywheel-store';
import type { SSEBroadcaster } from '../server/sse';
import { mapPollClosed, mapPollVoted, type CatalogEmission, type CatalogSource } from '../domain/event-catalog';
import type { CallHandler } from '../agent/call-handler';
import type { GroupAdminService } from '../agent/group-admin-service';
import type { WhatsAppPollVoteEvent } from '../transport/whatsapp-socket';
import type { LabelSyncService } from '../crm/label-sync-service';
import { createLinkPreviewResolver } from '../agent/link-preview';
import type { StatusService } from '../agent/status-service';
import { describeError, hashChatId, logEvent } from '../observability/safe-log';

/** Values wirePollAutomation reads from createFableWhatsAppAgent. */
export interface WirePollAutomationDeps {
  moderatorAgent: ModeratorAgent;
  transportMode: 'baileys' | 'meta-cloud';
  memoryStore: MemoryStore;
  flywheelStore: FlywheelStore | undefined;
  learningBrandId: string;
  deferredServices: { sendIntents?: SendIntentService; broadcastOrchestrator?: BroadcastOrchestrator; callHandler?: CallHandler; groupAdmin?: GroupAdminService; outboundGate?: OutboundGate; verification?: WhatsAppVerificationService; statusService?: StatusService; labelSync?: LabelSyncService; chatwootBridge?: ChatwootBridge; };
  rateLimiter: HumanRateLimiter;
  sse: SSEBroadcaster;
  emitCatalog: (emission: CatalogEmission, source: CatalogSource) => void;
}

/** Builds the shared link-preview resolver and the poll vote, automation and expiry wiring. */
export function wirePollAutomation(deps: WirePollAutomationDeps) {
  const {
    moderatorAgent, transportMode, memoryStore, flywheelStore, learningBrandId, deferredServices, rateLimiter,
    sse, emitCatalog
  } = deps;
  // #503: one resolver (one cache) for ledger sends, direct socket sends,
  // and Meta broadcasts. Meta generates previews server-side, so the Meta
  // outcome only asserts preview_url; Baileys previews ride guardedFetch.
  const linkPreviewResolver = createLinkPreviewResolver({
    enabled: () => moderatorAgent.getPersona().linkPreviews !== false,
    transport: transportMode === 'meta-cloud' ? 'meta' : 'baileys',
  });
  // #497: poll lifecycle — votes become deterministic intent (catalog
  // event + automations + live tally), never a moderator turn. Expiry is
  // swept on the same cadence as held drafts; vote-time expiry inside the
  // store makes a missed tick harmless.
  const runPollAutomationActions = async (
    chatId: string,
    event: 'poll_vote' | 'poll_closed',
    pollSelection?: Parameters<typeof runPollAutomations>[0]['pollSelection'],
    pollResults?: Parameters<typeof runPollAutomations>[0]['pollResults'],
  ): Promise<void> => {
    const crmStore = memoryStore.getCrmStore();
    if (!crmStore.listAutomations().some((rule) => rule.enabled)) return;
    let autoReplyIndex = 0;
    try {
      await runPollAutomations({
        crmStore,
        memoryStore,
        // #458 slice 3: poll-driven stage moves feed flywheel stage accounting too.
        onStageTransition: flywheelStore
          ? (input) => flywheelStore?.recordTurnEvent({ brandId: learningBrandId, kind: 'stage_transition', ...input })
          : undefined,
        chatId,
        event,
        pollSelection,
        pollResults,
        sendText: async (targetChatId, text) => {
          const sendIntents = deferredServices.sendIntents;
          if (!sendIntents) return { disposition: 'failed' as const, state: 'unavailable' };
          const replyIdx = ++autoReplyIndex;
          let dispatch: AutomationReplyDispatch = { disposition: 'unknown', state: 'dispatch_incomplete' };
          await rateLimiter.enqueue(targetChatId, async () => {
            const sent = await sendIntents.sendText({
              sourceKind: 'autopilot',
              sourceId: `${chatId}:${pollSelection?.pollMessageId ?? pollResults?.pollMessageId ?? 'poll'}:poll-automation:${replyIdx}`,
              sourceRevision: 1,
              actionKind: 'text',
              chatId: targetChatId,
              text,
              policyRevision: moderatorAgent.getPolicy().version
            });
            dispatch = { disposition: classifySendState(sent.intent.state), intentId: sent.intent.id, state: sent.intent.state };
            sse.broadcast('chat_updated', { chatId: targetChatId });
          });
          return dispatch;
        },
        sendPoll: async (targetChatId, payload) => {
          const sendIntents = deferredServices.sendIntents;
          if (!sendIntents) return;
          const replyIdx = ++autoReplyIndex;
          await rateLimiter.enqueue(targetChatId, async () => {
            await sendIntents.sendPoll({
              sourceKind: 'autopilot',
              sourceId: `${chatId}:${pollSelection?.pollMessageId ?? pollResults?.pollMessageId ?? 'poll'}:poll-automation-poll:${replyIdx}`,
              sourceRevision: 1,
              actionKind: 'poll',
              chatId: targetChatId,
              text: payload.question,
              poll: payload,
              policyRevision: moderatorAgent.getPolicy().version
            });
            sse.broadcast('chat_updated', { chatId: targetChatId });
          });
        },
      });
    } catch (err) {
      logEvent('warn', 'poll_automation_failed', { error: describeError(err) });
    }
  };

  const handlePollVote = (event: WhatsAppPollVoteEvent): void => {
    try {
      const pollStore = memoryStore.getPollStore();
      const context = pollStore.getPollDecryptionContext(event.chatId, event.pollMessageId);
      if (!context) {
        // Unknown poll or missing secret: count it when the poll is known,
        // never invent a tally for a poll we cannot verify.
        if (pollStore.getResults(event.chatId, event.pollMessageId)) {
          pollStore.noteUndecryptable(event.chatId, event.pollMessageId);
        } else {
          logEvent('warn', 'poll_vote_unknown_poll', { chat: hashChatId(event.chatId) });
        }
        return;
      }
      const mapping = mapPollVoteHashes(context.options, context.selectableCount, event.selectedHashes);
      if (!mapping.ok) {
        pollStore.noteInvalid(event.chatId, event.pollMessageId);
        logEvent('warn', 'poll_vote_invalid', { reason: mapping.reason });
        return;
      }
      const wasOpen = pollStore.getResults(event.chatId, event.pollMessageId)?.state === 'open';
      const selection = pollStore.recordVote({
        chatId: event.chatId,
        pollMessageId: event.pollMessageId,
        voterJid: event.voterJid,
        selectedIndexes: mapping.indexes,
        votedAtMs: event.votedAtMs,
        nowMs: Date.now(),
      });
      const results = pollStore.getResults(event.chatId, event.pollMessageId);
      if (results) sse.broadcast('poll_updated', { chatId: event.chatId, pollMessageId: event.pollMessageId, results });
      if (selection.status === 'applied') {
        emitCatalog(mapPollVoted(event.chatId, selection), 'baileys');
        void runPollAutomationActions(event.chatId, 'poll_vote', selection, results);
      }
      if (wasOpen && results?.state === 'expired') {
        emitCatalog(mapPollClosed({
          chatId: event.chatId, pollMessageId: event.pollMessageId, reason: 'expired',
          totalVoters: results.totalVoters,
          tallies: results.options.map((option) => ({ index: option.index, votes: option.votes })),
          closedAt: results.closedAt,
        }), 'baileys');
        void runPollAutomationActions(event.chatId, 'poll_closed', undefined, results);
      }
    } catch (err) {
      logEvent('warn', 'poll_vote_handle_failed', { error: describeError(err) });
    }
  };

  const expirePolls = () => {
    try {
      const expired = memoryStore.getPollStore().expireDue(Date.now());
      for (const results of expired) {
        sse.broadcast('poll_updated', { chatId: results.chatId, pollMessageId: results.pollMessageId, results });
        emitCatalog(mapPollClosed({
          chatId: results.chatId, pollMessageId: results.pollMessageId, reason: 'expired',
          totalVoters: results.totalVoters,
          tallies: results.options.map((option) => ({ index: option.index, votes: option.votes })),
          closedAt: results.closedAt,
        }), 'baileys');
        void runPollAutomationActions(results.chatId, 'poll_closed', undefined, results);
      }
    } catch (err) {
      logEvent('warn', 'poll_expiry_failed', { error: describeError(err) });
    }
  };
  expirePolls();
  const pollExpiryTimer = setInterval(expirePolls, 60_000);
  pollExpiryTimer.unref();
  return { linkPreviewResolver, handlePollVote, runPollAutomationActions };
}
