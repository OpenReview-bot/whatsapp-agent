import {
  autoAcceptedDigestMark, claimStaleStageFor, isAutoAcceptEligible, renderAutoAcceptedNotice,
  renderClaimParkedEmployeeNote, renderClaimParkedNotice, renderClaimStaleEscalation,
  renderClaimStaleReminder, verificationInstructions,
} from './completion-verification';
import type { MemoryStore } from '../../../domain/memory-store';
import { saveExecutiveDraft, startSentCommandFollowUps } from './executive-drafts';
import type { SSEEventType } from '../../../server/sse';
import { describeError, describeErrorDetail, logEvent } from '../../../observability/safe-log';
import type { CeoExecutiveSettings, CeoExecutiveSettingsStore, CeoFollowUpThread, ExecutiveExecutionMode } from './ceo-settings';
import { isInsideWorkingHours, zonedSlot } from '../../../domain/zoned-time';
import { decideDueNudge } from './nudge-disposition';
import { executiveMessages, type ExecutiveMessages } from './message-templates';
import { rankDigestItems } from '../../../domain/digest-ranking';
import { radarDealLabel, type RadarDigestData, type RadarExecutiveContext, type RadarTickResult } from '../../../sales/radar-alerts';
import {
  checkInWindowMinutesFor, effectiveExecutionMode, isContractPastDue, maxPrivateCheckInsFor, nudgeLimitFor,
} from './contract-policy';
import { contractBriefingLogicalId, contractDigestFragment, renderContractBriefing } from './contract-briefing';
import { mapTaskEscalated, type CatalogEmission, type TaskEscalationCause } from '../../../domain/event-catalog';

export interface FollowUpAutopilotDeps {
  store: CeoExecutiveSettingsStore;
  memoryStore: Pick<MemoryStore, 'saveDraft' | 'getDraftOutcome'> &
    Partial<Pick<MemoryStore, 'getChat' | 'saveChat' | 'getMessages'>>;
  /** #254: logicalId names the message, so a retry of the same nudge or digest is not sent twice. */
  sendDirectMessage: (chatId: string, text: string, logicalId: string) => Promise<void>;
  /** #260 slice 3: true for a chat governed by the team fence (a linked follow-up on Meta Cloud). */
  teamGovernedChat?: (chatId: string) => boolean;
  publishSse: (event: SSEEventType, data: unknown) => void;
  now?: () => number;
  /** #295: runs the mediator again on waits whose time has passed. */
  resumeMediations?: () => Promise<number>;
  /**
   * #465 remainder: radar-hit alert routing on this same tick. The engine
   * decides each due alert through decideDueNudge; the autopilot supplies
   * the executive context (CEO chat, quiet window, locale) and the digest
   * reads its active/resolved alerts.
   */
  /** #296: consensus deadline ladder + pending CEO notice delivery, swept on this tick. */
  consensusDeadlines?: {
    sweep: (nowMs: number) => Promise<{ reminded: number; escalated: number; parked: number }>;
  };
  radarAlerts?: {
    evaluate: (nowMs: number, ctx: RadarExecutiveContext) => Promise<RadarTickResult>;
    digestData: (windowStart: number, nowMs: number) => RadarDigestData;
  };
  /** #304 remainder: catalog fanout for task escalations (metadata only). */
  emitCatalog?: (emission: CatalogEmission) => void;
}

/** A failed digest is retried on later ticks inside its window, at most this many sends per slot. */
export const MAX_DIGEST_ATTEMPTS_PER_SLOT = 3;
/** A nudge that could not be delivered is retried after this delay without counting as a nudge. */
export const NUDGE_RETRY_BACKOFF_MINUTES = 15;
/** #289: a nudge waits while the employee or the CEO wrote this recently. */
export const NUDGE_QUIET_WINDOW_MINUTES = 30;
/** After a missed commitment, how long the private check-in waits for an answer before the CEO is told. High-criticality contracts halve it (contract-policy). */
export const CHECK_IN_WINDOW_MINUTES = 60;
/** #303: missed agreed times that get a private check-in; the next miss goes to the CEO. High-criticality contracts allow one (contract-policy). */
export const MAX_PRIVATE_CHECK_INS = 2;
const REACHABLE_STEP_MINUTES = 5;
/** #302: with no previous digest recorded, the first one reports the last day. */
const DIGEST_WINDOW_FALLBACK_MS = 24 * 60 * 60_000;

function isInsideQuietHours(hour: number, quietStart: number, quietEnd: number): boolean {
  if (quietStart === quietEnd) return false;
  if (quietStart < quietEnd) {
    return hour >= quietStart && hour < quietEnd;
  }
  return hour >= quietStart || hour < quietEnd;
}


/**
 * True once the employee could have answered for `needed` minutes since `fromMs`: time outside
 * quiet hours and inside their working hours. Unreachable hours are skipped whole.
 */
function reachableFor(
  needed: number, fromMs: number, toMs: number, timeZone: string | null,
  quiet: { start: number; end: number }, work: { start: number; end: number } | undefined,
): boolean {
  let minutes = 0;
  let at = fromMs;
  while (at < toMs) {
    const { hour, minute } = zonedSlot(at, timeZone);
    const reachable = !isInsideQuietHours(hour, quiet.start, quiet.end) && (!work || isInsideWorkingHours(hour, work.start, work.end));
    const next = at - (at % 60_000) + (reachable ? REACHABLE_STEP_MINUTES : 60 - minute) * 60_000;
    if (reachable) {
      minutes += (Math.min(next, toMs) - at) / 60_000;
      if (minutes >= needed) return true;
    }
    at = next;
  }
  return false;
}

export class FollowUpAutopilot {
  private timer: ReturnType<typeof setInterval> | null = null;
  private isTicking = false;
  private readonly now: () => number;
  private digestAttempts: { slot: string; count: number } | null = null;

  constructor(private readonly deps: FollowUpAutopilotDeps) {
    this.now = deps.now ?? Date.now;
  }

  start(intervalMs = 5 * 60_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      // WA-AUDIT-02: a rejected tick must never become an unhandled rejection that ends the process.
      this.tick().catch((err: unknown) => {
        logEvent('error', 'executive_autopilot_tick_failed', { error: describeErrorDetail(err) });
      });
    }, intervalMs);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async tick(nowOverride?: number): Promise<{ nudged: number; escalated: number; digestSent: boolean; radarAlerted: number; claimsAutoAccepted: number; claimsStaleNotified: number; claimsParked: number }> {
    if (this.isTicking) return { nudged: 0, escalated: 0, digestSent: false, radarAlerted: 0, claimsAutoAccepted: 0, claimsStaleNotified: 0, claimsParked: 0 };
    this.isTicking = true;
    try {
      const nowMs = nowOverride ?? this.now();
      startSentCommandFollowUps(this.deps);
      const settings = this.deps.store.getSettings();
      const messages = executiveMessages(settings.messageLocale, settings.messageTemplates);
      let nudged = 0;
      let escalated = 0;

      // Reminders the CEO set go out at the time the CEO chose, quiet hours or not.
      await this.deliverDueReminders(nowMs);

      // #295: a wait that is over goes back to the mediator outside quiet hours, whether or not
      // follow-up nudges are on, since mediation runs on every employee report.
      if (!isInsideQuietHours(zonedSlot(nowMs, settings.timeZone).hour, settings.quietStartHour, settings.quietEndHour)) {
        await this.deps.resumeMediations?.().catch((err: unknown) => {
          logEvent('warn', 'executive_mediation_resume_failed', { error: describeErrorDetail(err) });
        });
      }

      // #305 remainder: unanswered completion claims age on this tick — auto-accept for
      // low-criticality claims under the owner's setting, otherwise reminder → escalation → park.
      // CEO-facing rungs respect quiet hours, so the sweep waits for the morning like mediation.
      let claimsAutoAccepted = 0;
      let claimsStaleNotified = 0;
      let claimsParked = 0;
      if (settings.ceoPhone && !isInsideQuietHours(zonedSlot(nowMs, settings.timeZone).hour, settings.quietStartHour, settings.quietEndHour)) {
        const sweep = await this.sweepCompletionClaims(nowMs, settings).catch((err: unknown) => {
          logEvent('warn', 'executive_claim_sweep_failed', { error: describeErrorDetail(err) });
          return { autoAccepted: 0, staleNotified: 0, parked: 0 };
        });
        claimsAutoAccepted = sweep.autoAccepted;
        claimsStaleNotified = sweep.staleNotified;
        claimsParked = sweep.parked;
      }

      // #296: consensus deadlines escalate on this tick; the sweep also delivers any CEO
      // notice a vote recorded while no sender was attached.
      if (this.deps.consensusDeadlines) {
        await this.deps.consensusDeadlines.sweep(nowMs).catch((err: unknown) => {
          logEvent('warn', 'consensus_deadline_sweep_failed', { error: describeErrorDetail(err) });
        });
      }

      // #465 remainder: radar alerts ride this tick, under their own owner
      // setting; quiet hours defer CEO delivery inside the engine.
      let radarAlerted = 0;
      if (this.deps.radarAlerts) {
        try {
          const radar = await this.deps.radarAlerts.evaluate(nowMs, {
            ceoChatId: settings.ceoPhone ? `${settings.ceoPhone}@s.whatsapp.net` : null,
            quietUntilMs: this.quietUntilMs(nowMs, settings),
            messages
          });
          radarAlerted = radar.sent;
        } catch (err: unknown) {
          logEvent('warn', 'radar_alert_evaluate_failed', { error: describeErrorDetail(err) });
        }
      }

      if (settings.autoFollowUpEnabled) {
        // WA-AUDIT-05: wall-clock hours come from the workspace zone, not the server's TZ.
        const { hour } = zonedSlot(nowMs, settings.timeZone);
        if (!isInsideQuietHours(hour, settings.quietStartHour, settings.quietEndHour)) {
          // #304 remainder (AC4): an edited contract owes the employee one update briefing.
          await this.deliverContractBriefings(settings, hour, nowMs);
          // #302: the due query replaces the capped "50 newest rows" list, which hid older due work.
          const threads = this.deps.store.listDueFollowUps(nowMs);
          const dueNudgesByChat = new Map<string, CeoFollowUpThread[]>();
          for (const snapshot of threads) {
            const thread = this.currentFollowUp(snapshot);
            if (!thread) continue;
            // #305: a claim waiting for the verifier is not late work, so it is not nudged.
            if (thread.state === 'sick_snoozed' || thread.state === 'escalated' || thread.state === 'completed' || thread.state === 'awaiting_verification') continue;
            if (thread.snoozedUntil && nowMs < thread.snoozedUntil) continue;

            // #304 remainder: the contract's own deadline passing escalates at once. This is a
            // CEO-facing notice, so it does not wait for the employee's working hours; the CEO's
            // own snooze above still defers it.
            if (isContractPastDue(thread.contract, nowMs)) {
              await this.escalate(thread, { kind: 'contract_overdue' }, messages, settings, nowMs);
              this.deps.store.recordFollowUpDisposition({
                threadId: thread.id,
                dueAt: thread.contract?.dueAt ?? nowMs,
                kind: 'withdraw',
                reason: 'contract deadline passed; escalated to CEO',
                untilAt: null,
              }, nowMs);
              escalated++;
              continue;
            }

            const rosterMember = this.deps.store.getRosterMemberByChatId(thread.chatId);
            if (rosterMember && !isInsideWorkingHours(hour, rosterMember.workStartHour, rosterMember.workEndHour)) {
              continue;
            }

            if (thread.checkInSentAt !== null) {
              const windowPassed = reachableFor(
                checkInWindowMinutesFor(thread.contract), thread.checkInSentAt, nowMs, settings.timeZone,
                { start: settings.quietStartHour, end: settings.quietEndHour },
                rosterMember ? { start: rosterMember.workStartHour, end: rosterMember.workEndHour } : undefined,
              );
              if (!windowPassed) continue;
              await this.escalate(thread, { kind: 'check_in_unanswered' }, messages, settings, nowMs);
              escalated++;
              continue;
            }

            const nudgeDue = thread.nextNudgeAt !== null && nowMs >= thread.nextNudgeAt;
            if (!nudgeDue) continue;

            // The reply handler schedules the next look half an hour after an agreed time.
            if (thread.state === 'eta_committed' && thread.etaAt !== null) {
              if (thread.missedCommitments >= maxPrivateCheckInsFor(thread.contract)) {
                await this.escalate(thread, { kind: 'repeated_misses', misses: thread.missedCommitments + 1 }, messages, settings, nowMs);
                escalated++;
                continue;
              }
              // #303: a missed commitment gets one private question before the CEO hears of it.
              const delivered = await this.deliverToEmployee(
                thread,
                messages.checkIn({ employeeName: thread.employeeName, task: thread.taskSummary, eta: zonedSlot(thread.etaAt, settings.timeZone).hhmm }),
                { kind: 'check_in', etaAt: thread.etaAt },
                effectiveExecutionMode(settings.executionMode, thread.contract), nowMs,
              );
              if (!delivered || !this.currentFollowUp(thread)) continue;
              this.deps.store.updateFollowUpThreadState(thread.id, {
                checkInSentAt: nowMs,
                missedCommitments: thread.missedCommitments + 1,
                nextNudgeAt: null,
                deliveryFailureCount: 0,
                lastDeliveryError: null,
              }, nowMs);
              this.deps.publishSse('chat_updated', { chatId: thread.chatId });
              continue;
            }

            // #289: a due nudge is decided from the thread and the conversation before anything is sent.
            const disposition = this.dueDisposition(thread, nowMs);
            const intervals = settings.nudgeIntervalsMinutes;
            if ((disposition.kind === 'send' || disposition.kind === 'revise') && thread.nudgeCount >= nudgeLimitFor(thread.contract, intervals.length)) {
              await this.escalate(thread, { kind: 'nudges_exhausted' }, messages, settings, nowMs);
              this.deps.store.recordFollowUpDisposition({
                threadId: thread.id,
                dueAt: thread.nextNudgeAt ?? nowMs,
                kind: 'withdraw',
                reason: 'nudge limit reached; escalated to CEO',
                untilAt: null,
              }, nowMs);
              escalated++;
              continue;
            }
            if (this.applyNonSendingDisposition(thread, disposition, nowMs)) continue;

            const list = dueNudgesByChat.get(thread.chatId) ?? [];
            list.push(thread);
            dueNudgesByChat.set(thread.chatId, list);
          }

          const intervals = settings.nudgeIntervalsMinutes;
          for (const [chatId, due] of dueNudgesByChat.entries()) {
            const dispositions = new Map<string, ReturnType<FollowUpAutopilot['dueDisposition']>>();
            const group: CeoFollowUpThread[] = [];
            const latestSettings = this.deps.store.getSettings();
            if (!latestSettings.autoFollowUpEnabled || latestSettings.executionMode !== settings.executionMode ||
                latestSettings.timeZone !== settings.timeZone || latestSettings.quietStartHour !== settings.quietStartHour ||
                latestSettings.quietEndHour !== settings.quietEndHour) break;
            for (const snapshot of due) {
              const thread = this.currentFollowUp(snapshot);
              if (!thread) continue;
              const decision = this.dueDisposition(thread, nowMs);
              if (this.applyNonSendingDisposition(thread, decision, nowMs)) continue;
              dispositions.set(thread.id, decision);
              group.push(thread);
            }
            const firstThread = group[0];
            if (!firstThread) continue;
            if (group.length === 1) {
              const thread = firstThread;
              const nextNudgeNumber = thread.nudgeCount + 1;
              const nextIntervalMin = intervals[nextNudgeNumber] ?? intervals[intervals.length - 1] ?? 180;
              const decision = dispositions.get(thread.id);
              const safeBlocker = decision?.kind === 'revise' ? this.sanitizeBlockerForEmployee(thread, decision.blocker) : null;
              const delivered = await this.deliverToEmployee(
                thread,
                safeBlocker
                  ? messages.nudgeAboutBlocker({ employeeName: thread.employeeName, task: thread.taskSummary, blocker: safeBlocker })
                  : messages.nudge({ nudgeNumber: nextNudgeNumber, employeeName: thread.employeeName, task: thread.taskSummary }),
                { kind: 'nudge', number: nextNudgeNumber },
                effectiveExecutionMode(settings.executionMode, thread.contract), nowMs,
              );
              if (!delivered) continue;

              this.recordSentDisposition(thread, safeBlocker, decision, nowMs);
              const latest = this.deps.store.getFollowUpThread(thread.id);
              if (this.currentFollowUp(thread)) {
                this.deps.store.updateFollowUpThreadState(thread.id, {
                  nudgeCount: nextNudgeNumber,
                  nextNudgeAt: nowMs + nextIntervalMin * 60_000,
                  etaAt: null,
                  deliveryFailureCount: 0,
                  lastDeliveryError: null,
                }, nowMs);
              } else if (latest && latest.status === 'active') {
                this.deps.store.updateFollowUpThreadState(thread.id, {
                  nudgeCount: latest.nudgeCount + 1,
                  deliveryFailureCount: 0,
                  lastDeliveryError: null,
                }, nowMs);
              }
              this.deps.publishSse('chat_updated', { chatId: thread.chatId });
              nudged++;
            } else {
              const rep = firstThread;
              const maxNudgeCount = Math.max(...group.map((t) => t.nudgeCount));
              const nextNudgeNumber = maxNudgeCount + 1;
              const nextIntervalMin = intervals[nextNudgeNumber] ?? intervals[intervals.length - 1] ?? 180;
              const employeeName = rep.employeeName ?? 'يا بطل';
              const safeBlockers = new Map<string, string | null>();
              const tasksList = group.map((t, idx) => {
                const decision = dispositions.get(t.id);
                const safeBlocker = decision?.kind === 'revise' ? this.sanitizeBlockerForEmployee(t, decision.blocker) : null;
                safeBlockers.set(t.id, safeBlocker);
                return safeBlocker ? `${idx + 1}. "${t.taskSummary}" — ${safeBlocker}` : `${idx + 1}. "${t.taskSummary}"`;
              }).join('\n');
              const text = `أهلاً ${employeeName}، محتاجين تحديث سريع بخصوص المهام دي:\n${tasksList}\nطمنا وصلت لإيه فيهم؟`;

              // One message covers every task in the group, so the strictest contract governs it.
              const groupMode = group.some((member) => effectiveExecutionMode(settings.executionMode, member.contract) === 'approval')
                ? 'approval' as const
                : settings.executionMode;
              const delivered = await this.deliverToEmployee(
                rep,
                text,
                { kind: 'nudge', number: nextNudgeNumber },
                groupMode, nowMs,
              );
              if (!delivered) continue;

              for (const thread of group) {
                this.recordSentDisposition(thread, safeBlockers.get(thread.id) ?? null, dispositions.get(thread.id), nowMs);
                const latest = this.deps.store.getFollowUpThread(thread.id);
                if (this.currentFollowUp(thread)) {
                  this.deps.store.updateFollowUpThreadState(thread.id, {
                    nudgeCount: thread.nudgeCount + 1,
                    nextNudgeAt: nowMs + nextIntervalMin * 60_000,
                    etaAt: null,
                    deliveryFailureCount: 0,
                    lastDeliveryError: null,
                  }, nowMs);
                } else if (latest && latest.status === 'active') {
                  this.deps.store.updateFollowUpThreadState(thread.id, {
                    nudgeCount: latest.nudgeCount + 1,
                    deliveryFailureCount: 0,
                    lastDeliveryError: null,
                  }, nowMs);
                }
                nudged++;
              }
              this.deps.publishSse('chat_updated', { chatId });
            }
          }
        }
      }

      const digestSent = await this.maybeSendDailyDigest(nowMs);
      return { nudged, escalated, digestSent, radarAlerted, claimsAutoAccepted, claimsStaleNotified, claimsParked };
    } finally {
      this.isTicking = false;
    }
  }

  /** #465 remainder: when the current quiet window ends, or null outside quiet hours. */
  private quietUntilMs(nowMs: number, settings: CeoExecutiveSettings): number | null {
    const { hour, minute } = zonedSlot(nowMs, settings.timeZone);
    if (!isInsideQuietHours(hour, settings.quietStartHour, settings.quietEndHour)) return null;
    const nowMinutes = hour * 60 + minute;
    let delta = (settings.quietEndHour * 60 - nowMinutes + 1440) % 1440;
    if (delta === 0) delta = 1440;
    return nowMs + delta * 60_000;
  }

  /** #289: the decision for one due nudge, from fresh thread state and what was said on the chat. */
  private dueDisposition(thread: CeoFollowUpThread, nowMs: number) {
    const fresh = this.deps.store.getFollowUpThread(thread.id);
    if (!fresh) {
      return { kind: 'withdraw' as const, reason: 'the thread no longer exists' };
    }
    const read = this.deps.memoryStore.getMessages;
    const messages = read ? read.call(this.deps.memoryStore, fresh.chatId, 20) : [];
    const employee = messages.filter((message) => !message.isFromMe).map((message) => ({ at: message.timestamp, text: message.text }));
    const ceo = messages.filter((message) => message.isFromMe).map((message) => ({ at: message.timestamp }));
    return decideDueNudge({
      thread: fresh,
      scanRevision: thread.updatedAt,
      now: nowMs,
      recentEmployeeMessages: employee,
      recentCeoMessages: ceo,
      quietWindowMs: NUDGE_QUIET_WINDOW_MINUTES * 60_000,
    });
  }

  /** Strips phone/JID tokens and rejects roster context leakage before echoing a blocker to an employee. */
  private sanitizeBlockerForEmployee(thread: CeoFollowUpThread, rawBlocker: string): string | null {
    const cleaned = rawBlocker
      .replace(/\+?\d[\d\s\-()]{6,}\d/g, '')
      .replace(/\S+@[a-z0-9.-]+/gi, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 140);
    if (!cleaned) return null;
    const lower = cleaned.toLowerCase();
    for (const member of this.deps.store.listRoster(true)) {
      if (member.chatId === thread.chatId) continue;
      const phoneDigits = member.phone.replace(/\D/g, '');
      if (phoneDigits.length >= 7 && rawBlocker.replace(/\D/g, '').includes(phoneDigits)) return null;
      const ctx = member.context.replace(/\s+/g, ' ').trim().toLowerCase();
      if (ctx.length >= 8 && lower.includes(ctx.slice(0, 24))) return null;
    }
    return cleaned;
  }

  private currentFollowUp(snapshot: CeoFollowUpThread): CeoFollowUpThread | undefined {
    const current = this.deps.store.getFollowUpThread(snapshot.id);
    if (!current || current.status !== 'active' || current.updatedAt !== snapshot.updatedAt ||
        current.state !== snapshot.state || current.nextNudgeAt !== snapshot.nextNudgeAt ||
        current.lastEmployeeReplyAt !== snapshot.lastEmployeeReplyAt || current.etaAt !== snapshot.etaAt ||
        current.snoozedUntil !== snapshot.snoozedUntil || current.nudgeCount !== snapshot.nudgeCount ||
        current.contract?.revision !== snapshot.contract?.revision ||
        current.checkInSentAt !== snapshot.checkInSentAt || current.blockerReason !== snapshot.blockerReason ||
        current.waitingOnMemberId !== snapshot.waitingOnMemberId || current.deliveryFailureCount !== snapshot.deliveryFailureCount) return undefined;
    return current;
  }

  private applyNonSendingDisposition(
    thread: CeoFollowUpThread,
    decision: ReturnType<FollowUpAutopilot['dueDisposition']>,
    nowMs: number,
  ): boolean {
    if (decision.kind !== 'wait' && decision.kind !== 'withdraw') return false;
    const untilAt = decision.kind === 'wait' ? decision.until : null;
    this.deps.store.recordFollowUpDisposition({
      threadId: thread.id, dueAt: thread.nextNudgeAt ?? nowMs,
      kind: decision.kind, reason: decision.reason, untilAt,
    }, nowMs);
    this.deps.store.updateFollowUpThreadState(thread.id, { nextNudgeAt: untilAt }, nowMs);
    this.deps.publishSse('chat_updated', { chatId: thread.chatId });
    return true;
  }

  private recordSentDisposition(
    thread: CeoFollowUpThread,
    safeBlocker: string | null,
    decision: ReturnType<FollowUpAutopilot['dueDisposition']> | undefined,
    nowMs: number,
  ): void {
    if (!decision) return;
    this.deps.store.recordFollowUpDisposition({
      threadId: thread.id,
      dueAt: thread.nextNudgeAt ?? nowMs,
      kind: safeBlocker ? 'revise' : 'send',
      reason: decision.kind === 'revise' && !safeBlocker ? 'standard nudge without shareable blocker context' : decision.reason,
      untilAt: null,
    }, nowMs);
  }

  /**
   * #304 remainder (AC4): one update briefing per contract revision the employee has not seen.
   * The logical id is revision-keyed, so a retried tick can never brief the same revision twice;
   * a failed send leaves the revision unbriefed for the next tick instead of moving the nudge clock.
   */
  private async deliverContractBriefings(settings: CeoExecutiveSettings, hour: number, nowMs: number): Promise<void> {
    // Approval-mode briefings count as delivered only once their draft actually went out.
    for (const thread of this.deps.store.syncContractBriefingDrafts((draftId) => this.deps.memoryStore.getDraftOutcome(draftId), nowMs)) {
      this.deps.publishSse('chat_updated', { chatId: thread.chatId });
    }
    const MAX_BRIEFINGS_PER_TICK = 10;
    const PAGE = 50;
    let delivered = 0;
    // Page past candidates that are snoozed or outside working hours, so one blocked thread at the
    // head of the queue never starves an eligible one behind it.
    for (let offset = 0; delivered < MAX_BRIEFINGS_PER_TICK; offset += PAGE) {
      const page = this.deps.store.listThreadsNeedingContractBriefing(PAGE, offset);
      if (page.length === 0) break;
      for (const snapshot of page) {
        if (delivered >= MAX_BRIEFINGS_PER_TICK) break;
        const thread = this.currentFollowUp(snapshot);
        if (!thread?.contract) continue;
        if (thread.snoozedUntil && nowMs < thread.snoozedUntil) continue;
        const rosterMember = this.deps.store.getRosterMemberByChatId(thread.chatId);
        if (rosterMember && !isInsideWorkingHours(hour, rosterMember.workStartHour, rosterMember.workEndHour)) continue;
        const text = renderContractBriefing(thread.contract, {
          locale: settings.messageLocale,
          timeZone: settings.timeZone,
          updated: thread.contract.revision > 1,
        });
        // Re-read the mode for every briefing: the owner may switch to approval mid-pass.
        const executionMode = effectiveExecutionMode(this.deps.store.getSettings().executionMode, thread.contract);
        const outcome = await this.deliverToEmployee(
          thread,
          text,
          { kind: 'contract_briefing', revision: thread.contract.revision },
          executionMode,
          nowMs,
        );
        if (!outcome) continue;
        delivered += 1;
        if (typeof outcome === 'object') {
          this.deps.store.recordContractBriefingDraft(thread.id, thread.contract.revision, outcome.draftId, nowMs);
        } else {
          this.deps.store.markContractBriefed(thread.id, thread.contract.revision, nowMs);
        }
        this.deps.publishSse('chat_updated', { chatId: thread.chatId });
      }
      if (page.length < PAGE) break;
    }
  }

  /**
   * Sends a private message to the employee, or drafts it in approval mode. False when the send
   * failed; `{ draftId }` when it was drafted for the owner (nothing reached the employee yet).
   */
  private async deliverToEmployee(
    thread: CeoFollowUpThread,
    text: string,
    step: { kind: 'nudge'; number: number } | { kind: 'check_in'; etaAt: number } | { kind: 'contract_briefing'; revision: number },
    executionMode: ExecutiveExecutionMode,
    nowMs: number,
  ): Promise<boolean | { draftId: string }> {
    const label = step.kind === 'nudge' ? `متابعة تلقائية #${step.number}`
      : step.kind === 'check_in' ? 'سؤال بعد فوات الميعاد' : 'تحديث شروط المهمة';
    // #260 slice 3: a follow-up linked to a project task already waits for the owner's approval of
    // the exact text on the team path, so it never becomes an ordinary draft that could go out
    // without the project's checks.
    if (executionMode === 'approval' && !this.deps.teamGovernedChat?.(thread.chatId)) {
      const draftId = `autopilot_${step.kind}_${crypto.randomUUID()}`;
      saveExecutiveDraft(this.deps, {
        id: draftId,
        chatId: thread.chatId,
        incomingMessageId: `autopilot_${nowMs}`,
        incomingText: `[${label}]: ${thread.taskSummary}`,
        proposedReply: text,
        reasoning: `${label} لـ ${thread.employeeName ?? thread.chatId}`,
        confidence: 0.95,
        createdAt: nowMs,
      }, step.kind === 'contract_briefing' ? 'command' : step.kind);
      return step.kind === 'contract_briefing' ? { draftId } : true;
    }
    const logicalId = step.kind === 'nudge'
      ? `nudge:${thread.chatId}:${thread.taskKey}:${step.number}`
      : step.kind === 'check_in'
        ? `check_in:${thread.chatId}:${thread.taskKey}:${step.etaAt}`
        : contractBriefingLogicalId(thread.chatId, thread.taskKey, step.revision);
    try {
      await this.deps.sendDirectMessage(thread.chatId, text, logicalId);
      return true;
    } catch (err: unknown) {
      const lastDeliveryError = describeError(err);
      if (step.kind === 'contract_briefing') {
        // The briefing retries on the next tick under the same logical id; the nudge clock is untouched.
        logEvent('warn', 'executive_contract_briefing_failed', { revision: step.revision, error: lastDeliveryError });
        this.deps.publishSse('message_delivery_failed', { chatId: thread.chatId, reason: 'executive_contract_briefing_failed' });
        return false;
      }
      const failures = thread.deliveryFailureCount + 1;
      if (this.currentFollowUp(thread)) this.deps.store.updateFollowUpThreadState(thread.id, {
        deliveryFailureCount: failures,
        lastDeliveryError,
        nextNudgeAt: nowMs + NUDGE_RETRY_BACKOFF_MINUTES * 60_000,
      }, nowMs);
      const detail = step.kind === 'nudge'
        ? { reason: 'executive_nudge_failed', nudge: step.number }
        : { reason: 'executive_check_in_failed' };
      logEvent('warn', detail.reason, { ...detail, failures, error: lastDeliveryError });
      this.deps.publishSse('message_delivery_failed', { chatId: thread.chatId, ...detail, failures });
      this.deps.publishSse('chat_updated', { chatId: thread.chatId });
      return false;
    }
  }

  /** #303: tells the CEO only what the thread record shows, with wall-clock times in the workspace zone. */
  private async escalate(
    thread: CeoFollowUpThread,
    cause: { kind: 'nudges_exhausted' } | { kind: 'check_in_unanswered' } | { kind: 'repeated_misses'; misses: number } | { kind: 'contract_overdue' },
    messages: ExecutiveMessages,
    settings: CeoExecutiveSettings,
    nowMs: number,
  ): Promise<void> {
    this.deps.store.updateFollowUpThreadState(thread.id, { state: 'escalated', nextNudgeAt: null }, nowMs);
    const catalogCause: TaskEscalationCause = cause.kind;
    this.deps.emitCatalog?.(mapTaskEscalated({
      chatId: thread.chatId,
      taskKey: thread.taskKey,
      cause: catalogCause,
      nudgeCount: thread.nudgeCount,
      criticality: thread.contract?.criticality ?? null,
      revision: thread.contract?.revision ?? null,
    }));
    const today = zonedSlot(nowMs, settings.timeZone).dateKey;
    const clock = (ms: number) => {
      const slot = zonedSlot(ms, settings.timeZone);
      return slot.dateKey === today ? slot.hhmm : `${slot.dateKey} ${slot.hhmm}`;
    };
    const label = thread.employeeName ? `${thread.employeeName} (+${thread.chatId.replace(/@.*/, '')})` : thread.chatId;
    const brief = messages.escalation({
      label,
      count: thread.nudgeCount,
      task: thread.taskSummary,
      sentAt: clock(thread.createdAt),
      lastReplyAt: thread.lastEmployeeReplyAt === null ? null : clock(thread.lastEmployeeReplyAt),
      blocker: thread.blockerReason,
      missedCommitment: cause.kind === 'nudges_exhausted' || cause.kind === 'contract_overdue' || thread.etaAt === null ? undefined : {
        eta: clock(thread.etaAt),
        misses: cause.kind === 'repeated_misses' ? cause.misses : thread.missedCommitments,
        checkInAt: cause.kind === 'check_in_unanswered' && thread.checkInSentAt !== null ? clock(thread.checkInSentAt) : undefined,
      },
      draftsOnly: settings.executionMode === 'approval',
    });
    // #304 remainder: the brief names what "done" meant and by when, from the stored contract.
    const briefWithContract = thread.contract
      ? `${brief}\n${contractDigestFragment(thread.contract, settings.timeZone)}`
      : brief;
    await this.deps.sendDirectMessage(thread.ceoChatId, briefWithContract, `escalation:${thread.chatId}:${thread.taskKey}`)
      .catch((err: unknown) => logEvent('warn', 'executive_escalation_notify_failed', { error: describeError(err) }));
  }

  /**
   * Opens the conversation with the CEO for each reminder that is due. Each reminder has a fixed
   * logical ID, so a retry after a crash reuses the same ledger intent and is never sent twice.
   */
  private async deliverDueReminders(nowMs: number): Promise<number> {
    let sent = 0;
    for (const reminder of this.deps.store.reminders.listDue(nowMs)) {
      // The CEO's chat must accept assistant-initiated sends; one first seen here is opened for them.
      if (this.deps.memoryStore.getChat && this.deps.memoryStore.saveChat && !this.deps.memoryStore.getChat(reminder.ceoChatId)) {
        const digits = reminder.ceoChatId.replace(/@.*/, '');
        this.deps.memoryStore.saveChat({
          id: reminder.ceoChatId, name: `+${digits}`, phoneNumber: `+${digits}`, unreadCount: 0,
          lastMessage: '', lastTimestamp: nowMs, isGroup: false, agentMode: 'autopilot',
        });
      }
      try {
        await this.deps.sendDirectMessage(reminder.ceoChatId, reminder.message, `ceo_reminder:${reminder.id}`);
        this.deps.store.reminders.markSent(reminder.id, nowMs);
        this.deps.publishSse('chat_updated', { chatId: reminder.ceoChatId });
        sent++;
      } catch (err: unknown) {
        const after = this.deps.store.reminders.recordFailedAttempt(reminder.id);
        logEvent('warn', 'executive_reminder_send_failed', {
          error: describeErrorDetail(err), gaveUp: after?.status === 'cancelled',
        });
      }
    }
    return sent;
  }

  /**
   * #305 remainder: ages every open completion claim. Auto-accept settles first when the owner's
   * setting allows it; otherwise the stale ladder reminds, escalates, and finally parks the claim
   * back into follow-up. Each rung sends once (the stage is recorded before the next tick reads it).
   */
  private async sweepCompletionClaims(nowMs: number, settings: CeoExecutiveSettings): Promise<{ autoAccepted: number; staleNotified: number; parked: number }> {
    let autoAccepted = 0;
    let staleNotified = 0;
    let parked = 0;
    const thresholds = {
      remindHours: settings.claimStaleRemindHours,
      escalateHours: settings.claimStaleEscalateHours,
      parkHours: settings.claimStaleParkHours,
    };
    for (const claim of this.deps.store.listOpenCompletionClaims()) {
      const thread = this.deps.store.getFollowUpThread(claim.threadId);
      if (!thread || thread.completionClaimRef !== claim.ref) continue;
      const label = thread.employeeName ? `${thread.employeeName} (+${thread.chatId.replace(/@.*/, '')})` : `+${thread.chatId.replace(/@.*/, '')}`;
      const revisionCurrent = claim.contractRevision === (thread.contract?.revision ?? null);
      if (isAutoAcceptEligible({
        criticality: claim.criticality, claimedAt: claim.claimedAt, now: nowMs,
        autoAcceptHours: settings.claimAutoAcceptHours, revisionCurrent,
      })) {
        const settlement = this.deps.store.autoAcceptCompletionClaim(claim.ref, nowMs);
        if (settlement.kind === 'settled') {
          autoAccepted++;
          await this.deps.sendDirectMessage(
            thread.ceoChatId,
            renderAutoAcceptedNotice({ locale: settings.messageLocale, label, task: thread.taskSummary }),
            `claim_auto_accepted:${claim.ref}`
          ).catch((err: unknown) => logEvent('warn', 'executive_claim_auto_accept_notify_failed', { error: describeError(err) }));
          this.deps.publishSse('chat_updated', { chatId: thread.chatId });
          continue;
        }
      }
      const stage = claimStaleStageFor(nowMs - claim.claimedAt, thresholds);
      if (stage === 'parked' && claim.staleStage !== 'parked') {
        const settlement = this.deps.store.parkCompletionClaim(claim.ref, nowMs);
        if (settlement.kind !== 'settled') continue;
        parked++;
        await this.deps.sendDirectMessage(
          thread.ceoChatId,
          renderClaimParkedNotice({ locale: settings.messageLocale, label, task: thread.taskSummary }),
          `claim_parked:${claim.ref}`
        ).catch((err: unknown) => logEvent('warn', 'executive_claim_park_notify_failed', { error: describeError(err) }));
        await this.deps.sendDirectMessage(
          thread.chatId,
          renderClaimParkedEmployeeNote({ locale: settings.messageLocale, task: thread.taskSummary }),
          `claim_parked_employee:${claim.ref}`
        ).catch((err: unknown) => logEvent('warn', 'executive_claim_park_employee_failed', { error: describeError(err) }));
        this.deps.publishSse('chat_updated', { chatId: thread.chatId });
      } else if (stage === 'escalated' && claim.staleStage !== 'escalated' && claim.staleStage !== 'parked') {
        this.deps.store.advanceCompletionClaimStale(claim.ref, 'escalated', nowMs);
        staleNotified++;
        await this.deps.sendDirectMessage(
          thread.ceoChatId,
          renderClaimStaleEscalation({ locale: settings.messageLocale, label, task: thread.taskSummary, ref: claim.ref }),
          `claim_stale_escalation:${claim.ref}`
        ).catch((err: unknown) => logEvent('warn', 'executive_claim_stale_notify_failed', { error: describeError(err) }));
      } else if (stage === 'reminded' && claim.staleStage === 'none') {
        this.deps.store.advanceCompletionClaimStale(claim.ref, 'reminded', nowMs);
        staleNotified++;
        await this.deps.sendDirectMessage(
          thread.ceoChatId,
          renderClaimStaleReminder({ locale: settings.messageLocale, label, task: thread.taskSummary, ref: claim.ref }),
          `claim_stale_reminder:${claim.ref}`
        ).catch((err: unknown) => logEvent('warn', 'executive_claim_stale_notify_failed', { error: describeError(err) }));
      }
    }
    return { autoAccepted, staleNotified, parked };
  }

  private async maybeSendDailyDigest(nowMs: number): Promise<boolean> {
    const settings = this.deps.store.getSettings();
    if (!settings.ceoPhone || settings.digestTimes.length === 0) return false;
    const { dateKey, hour, minute } = zonedSlot(nowMs, settings.timeZone);
    const nowMinutes = hour * 60 + minute;

    let matchedSlot: string | null = null;
    for (const timeStr of settings.digestTimes) {
      const [hhStr, mmStr] = timeStr.split(':');
      const targetMinutes = Number(hhStr) * 60 + Number(mmStr);
      if (nowMinutes >= targetMinutes && nowMinutes < targetMinutes + 15) {
        matchedSlot = `${dateKey}-${timeStr}`;
        break;
      }
    }
    if (!matchedSlot || settings.lastDigestSlot === matchedSlot) return false;

    // #302: report only what changed since the previous digest, and only what still waits on the CEO.
    const windowStart = settings.lastDigestAt ?? nowMs - DIGEST_WINDOW_FALLBACK_MS;
    const { completed, open } = this.deps.store.listDigestWindow(windowStart, nowMs);
    const conflicts = this.deps.store.listConflicts(20).filter((c) => c.status === 'escalated_to_ceo' || c.status === 'open');
    // #465 remainder: active radar alerts still wait on the CEO; ones resolved in the window close the loop.
    const radar = this.deps.radarAlerts?.digestData(windowStart, nowMs);
    const radarActive = radar?.active ?? [];
    const radarResolved = radar?.resolved ?? [];
    if (completed.length === 0 && open.length === 0 && conflicts.length === 0 && radarActive.length === 0 && radarResolved.length === 0) {
      this.deps.store.updateSettings({ lastDigestSlot: matchedSlot }, nowMs);
      return false;
    }

    const done: string[] = [];
    const blocked: string[] = [];
    const waiting: string[] = [];

    // #306: replies kept for the digest show here as the classifier's summary and the agreed time.
    const summaries = this.deps.store.latestReplySummaries();
    // #307: what needs the CEO first, then what is late or nearly late, then the owner's priorities,
    // then the rest - so a stuck item is not the one cut at five lines.
    const prioritiesById = new Map(this.deps.store.listPriorities(nowMs).map((priority) => [priority.id, priority]));
    const priorityOf = (priorityId: string | null | undefined) => (priorityId ? prioritiesById.get(priorityId) : undefined);
    const rankedOpen = rankDigestItems(
      open.map((thread) => Object.assign({}, thread, { priorityRank: priorityOf(thread.priorityId)?.rank ?? null })),
      { now: nowMs }
    ).map((entry) => entry.task);
    for (const t of completed) {
      const label = t.employeeName || t.chatId.replace(/@.*/, '');
      const summary = summaries.get(t.taskKey) ?? summaries.get(t.chatId);
      const fragment = t.contract ? ` · ${contractDigestFragment(t.contract, settings.timeZone)}` : '';
      // #305 AC4: a completion nobody reviewed is labelled as such, never blended into reviewed work.
      const autoAccepted = this.deps.store.completionDecisionForThread(t.id)?.decision === 'auto_accepted';
      done.push(`• ${label}: ${t.taskSummary}${fragment}${summary ? ` · ${summary}` : ''}${autoAccepted ? ` · ${autoAcceptedDigestMark(settings.messageLocale)}` : ''}`);
    }
    for (const t of rankedOpen) {
      const label = t.employeeName || t.chatId.replace(/@.*/, '');
      const etaSlot = t.state === 'eta_committed' && t.etaAt !== null ? zonedSlot(t.etaAt, settings.timeZone) : null;
      const eta = etaSlot ? ` · ⏱️ ${etaSlot.dateKey === dateKey ? etaSlot.hhmm : `${etaSlot.dateKey} ${etaSlot.hhmm}`}` : '';
      const summary = summaries.get(t.taskKey) ?? summaries.get(t.chatId);
      // #307: the line says which priority the work serves, so its place in the list is explained.
      const priority = priorityOf(t.priorityId);
      const goal = priority ? ` · 🎯 ${priority.title}` : '';
      // #304 remainder: the line carries what "done" means and by when, from the stored contract.
      const fragment = t.contract ? ` · ${contractDigestFragment(t.contract, settings.timeZone)}` : '';
      const latest = `${eta}${goal}${fragment}${summary ? ` · ${summary}` : ''}`;
      if (t.state === 'awaiting_verification') {
        if (!t.completionClaimRef || t.ceoChatId !== `${settings.ceoPhone}@s.whatsapp.net`) continue;
        // #305: the digest shows how long the claim has waited, so staleness is visible daily.
        const claim = this.deps.store.getCompletionClaim(t.completionClaimRef);
        const waitedHours = claim ? Math.max(0, Math.floor((nowMs - claim.claimedAt) / 3_600_000)) : 0;
        const waited = waitedHours > 0 ? ` · ⏳ ${waitedHours}h` : '';
        blocked.push(`• ${label}: ${t.taskSummary}${latest}${waited}\n${verificationInstructions(settings.messageLocale, t.completionClaimRef)}`);
      } else if (t.state === 'blocked' || t.state === 'sick_snoozed' || t.state === 'escalated') {
        // The summary usually restates the blocker, so the line shows one or the other.
        const why = summary ? '' : t.blockerReason ? ` · ${t.blockerReason}` : '';
        blocked.push(`• ${label} (${t.state}): ${t.taskSummary}${why}${latest}`);
      } else {
        waiting.push(`• ${label}: ${t.taskSummary}${latest}`);
      }
    }
    const messages = executiveMessages(settings.messageLocale, settings.messageTemplates);
    for (const c of conflicts) {
      blocked.push(`• ⚖️ ${messages.conflictLabel} (${c.id}): ${c.summary}`);
    }
    for (const alert of radarActive) {
      blocked.push(`• ${messages.radarDigestLine({
        label: radarDealLabel(alert.chatId),
        stage: alert.stage,
        severity: alert.severity,
        severityScore: alert.severityScore,
        resolved: false
      })}`);
    }
    for (const alert of radarResolved) {
      done.push(`• ${messages.radarDigestLine({
        label: radarDealLabel(alert.chatId),
        stage: alert.stage,
        severity: alert.severity,
        severityScore: alert.severityScore,
        resolved: true
      })}`);
    }

    const digestText = messages.digest({ time: matchedSlot.slice(11), done, blocked, waiting });

    const attempts = this.digestAttempts?.slot === matchedSlot ? this.digestAttempts.count : 0;
    if (attempts >= MAX_DIGEST_ATTEMPTS_PER_SLOT) return false;
    this.digestAttempts = { slot: matchedSlot, count: attempts + 1 };

    const ceoChatId = `${settings.ceoPhone}@s.whatsapp.net`;
    try {
      await this.deps.sendDirectMessage(ceoChatId, digestText, `digest:${matchedSlot}:${ceoChatId}`);
    } catch (err: unknown) {
      // WA-AUDIT-02: leave lastDigestSlot unset so a later tick in the same window retries.
      const attempt = attempts + 1;
      logEvent('warn', 'executive_digest_failed', {
        slot: matchedSlot.slice(11), attempt, maxAttempts: MAX_DIGEST_ATTEMPTS_PER_SLOT, error: describeErrorDetail(err)
      });
      this.deps.publishSse('message_delivery_failed', {
        chatId: ceoChatId, reason: 'executive_digest_failed', slot: matchedSlot, attempt, maxAttempts: MAX_DIGEST_ATTEMPTS_PER_SLOT
      });
      return false;
    }
    this.digestAttempts = null;
    this.deps.store.updateSettings({ lastDigestSlot: matchedSlot, lastDigestAt: nowMs }, nowMs);
    return true;
  }
}
