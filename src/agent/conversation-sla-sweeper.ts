/**
 * #899: SLA escalation ladder sweeper. Rides the FollowUpAutopilot tick (no
 * parallel timer). Persists breach/escalation/expiry state, notifies only the
 * owner or assigned roster member with dedup keys and caps, never messages
 * customers, and logs metadata only (hashed chat ref, never phone or text).
 */
import {
  SLA_AUTO_RESUME_FLAG,
  SLA_AUTO_RESUME_KILL_SWITCH_FLAG,
  evaluateConversationSla,
  type ConversationSlaSettings,
  type SlaNotificationIntent,
} from '../domain/conversation-sla';
import type { ConversationSlaStore } from '../domain/conversation-sla-store';
import type { AgentMode } from '../domain/types';
import { describeError, hashChatId, logEvent } from '../observability/safe-log';
import type { SSEEventType } from '../server/sse';

export interface SlaSweepSummary {
  evaluated: number;
  breached: number;
  escalated: number;
  expired: number;
  notified: number;
  autoResumed: number;
}

export interface ConversationSlaSweeperDeps {
  slaStore: ConversationSlaStore;
  setChatMode: (chatId: string, mode: AgentMode) => void;
  /** Existing executive/SendLedger channel; only owner or roster chatIds are ever passed. */
  notify: (recipientChatId: string, text: string, logicalId: string) => Promise<void>;
  getOwnerChatId: () => string | null;
  resolveRosterChatId: (assigneeId: string) => string | null;
  publishSse: (event: SSEEventType, data: unknown) => void;
  defaultTimeZone: () => string | null;
  autoResumeFlagEnabled?: () => boolean;
  autoResumeKillSwitchActive?: () => boolean;
  logSink?: (line: string) => void;
}

function formatRedactedNotice(chatRef: string, intent: SlaNotificationIntent): string {
  if (intent.rung === 'auto_resume') {
    return `[SLA] Conversation #${chatRef} expired and auto-resumed autopilot (flag enabled). Open the cockpit to review.`;
  }
  if (intent.rung === 'escalation') {
    return `[SLA] Conversation #${chatRef} escalation #${intent.escalationCount} — customer is still waiting. Open the cockpit to respond.`;
  }
  return `[SLA] Conversation #${chatRef} breached ${intent.rung} deadline (stage: ${intent.stage}). Open the cockpit to review.`;
}

function resolveRecipient(
  assignee: string | undefined,
  deps: Pick<ConversationSlaSweeperDeps, 'getOwnerChatId' | 'resolveRosterChatId'>,
): { chatId: string; kind: 'owner' | 'roster' } | null {
  if (assignee && assignee !== 'owner') {
    const rosterChatId = deps.resolveRosterChatId(assignee);
    if (rosterChatId) return { chatId: rosterChatId, kind: 'roster' };
  }
  const ownerChatId = deps.getOwnerChatId();
  return ownerChatId ? { chatId: ownerChatId, kind: 'owner' } : null;
}

export class ConversationSlaSweeper {
  private isSweeping = false;

  constructor(private readonly deps: ConversationSlaSweeperDeps) {}

  isAutoResumeFlagEnabled(): boolean {
    return this.deps.autoResumeFlagEnabled
      ? this.deps.autoResumeFlagEnabled()
      : process.env[SLA_AUTO_RESUME_FLAG] === '1';
  }

  isAutoResumeKillSwitchActive(): boolean {
    return this.deps.autoResumeKillSwitchActive
      ? this.deps.autoResumeKillSwitchActive()
      : process.env[SLA_AUTO_RESUME_KILL_SWITCH_FLAG] === '1';
  }

  async sweep(nowMs = Date.now()): Promise<SlaSweepSummary> {
    const summary: SlaSweepSummary = { evaluated: 0, breached: 0, escalated: 0, expired: 0, notified: 0, autoResumed: 0 };
    if (this.isSweeping) return summary;
    const rawSettings = this.deps.slaStore.getSettings();
    if (!rawSettings.enabled) return summary;

    this.isSweeping = true;
    try {
      const settings: ConversationSlaSettings = {
        ...rawSettings,
        timeZone: rawSettings.timeZone ?? this.deps.defaultTimeZone(),
      };
      const flagOn = this.isAutoResumeFlagEnabled();
      const killOn = this.isAutoResumeKillSwitchActive();
      const candidates = this.deps.slaStore.listCandidateChats();

      for (const candidate of candidates) {
        summary.evaluated += 1;
        const existing = this.deps.slaStore.getState(candidate.chatId);
        const sentInCycle = existing ? this.deps.slaStore.countCycleNotifications(candidate.chatId, existing.cycleId) : 0;
        const outcome = evaluateConversationSla({
          ...candidate,
          existing,
          settings,
          notificationsSentInCycle: sentInCycle,
          nowMs,
          autoResumeFlagEnabled: flagOn,
          autoResumeKillSwitchActive: killOn,
        });
        const next = outcome.state;
        if (!next) continue;

        const prevStage = existing?.stage ?? 'ok';
        const prevEscalations = existing?.escalationCount ?? 0;
        const prevBreachCount = existing?.breaches.length ?? 0;

        if (outcome.shouldAutoResume && candidate.agentMode === 'human') {
          this.deps.setChatMode(candidate.chatId, 'autopilot');
          summary.autoResumed += 1;
        }

        const recipient = resolveRecipient(candidate.assignee, this.deps);
        const chatRef = hashChatId(candidate.chatId);
        let notifiedAt = next.lastNotifiedAt;

        if (recipient) {
          for (const intent of outcome.notifications) {
            // Double-check against persisted dedup ledger so concurrent/replayed ticks never resend.
            const claimed = this.deps.slaStore.claimNotification(
              intent.dedupKey,
              candidate.chatId,
              next.cycleId,
              intent.rung,
              recipient.kind,
              nowMs,
            );
            if (!claimed) continue;
            const text = formatRedactedNotice(chatRef, intent);
            try {
              await this.deps.notify(recipient.chatId, text, intent.dedupKey);
              summary.notified += 1;
              notifiedAt = nowMs;
            } catch (err: unknown) {
              logEvent('warn', 'sla_notify_failed', {
                chat: chatRef,
                rung: intent.rung,
                error: describeError(err),
              }, this.deps.logSink);
            }
          }
        }

        this.deps.slaStore.upsertState({ ...next, lastNotifiedAt: notifiedAt });

        if (next.breaches.length > prevBreachCount) summary.breached += 1;
        if (next.escalationCount > prevEscalations) summary.escalated += 1;
        if (next.stage === 'expired' && prevStage !== 'expired') summary.expired += 1;

        if (outcome.closed || next.stage !== prevStage || next.escalationCount !== prevEscalations || outcome.shouldAutoResume) {
          logEvent('info', 'sla_state_updated', {
            chat: chatRef,
            stage: next.stage,
            breaches: next.breaches.join(','),
            escalations: next.escalationCount,
            autoResumed: outcome.shouldAutoResume,
            closed: outcome.closed,
          }, this.deps.logSink);
          this.deps.publishSse('chat_updated', { chatId: candidate.chatId });
        }
      }
      return summary;
    } finally {
      this.isSweeping = false;
    }
  }
}
