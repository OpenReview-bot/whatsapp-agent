import {
  autoAcceptedDigestMark, claimStaleStageFor, isAutoAcceptEligible, renderAutoAcceptedNotice,
  renderClaimParkedEmployeeNote, renderClaimParkedNotice, renderClaimStaleEscalation,
  renderClaimStaleReminder, verificationInstructions,
} from './completion-verification';
import { describeError, describeErrorDetail, logEvent } from '../../../observability/safe-log';
import type { CeoExecutiveSettings } from './ceo-settings';
import { zonedSlot } from '../../../domain/zoned-time';
import { executiveMessages } from './message-templates';
import { rankDigestItems } from '../../../domain/digest-ranking';
import { radarDealLabel } from '../../../sales/radar-alerts';
import { contractDigestFragment } from './contract-briefing';
import type { FollowUpAutopilotDeps } from './followup-autopilot';

/** A failed digest is retried on later ticks inside its window, at most this many sends per slot. */
export const MAX_DIGEST_ATTEMPTS_PER_SLOT = 3;
/** #302: with no previous digest recorded, the first one reports the last day. */
const DIGEST_WINDOW_FALLBACK_MS = 24 * 60 * 60_000;

/** The daily digest's retry count for the slot it is trying, kept by the autopilot between ticks. */
export interface DigestAttemptState {
  current: { slot: string; count: number } | null;
}

/* #270: three of FollowUpAutopilot's tick steps, split out of followup-autopilot.ts. They take the
 * autopilot's deps in place of this; the bodies are unchanged. */

/**
 * Opens the conversation with the CEO for each reminder that is due. Each reminder has a fixed
 * logical ID, so a retry after a crash reuses the same ledger intent and is never sent twice.
 */
export async function deliverDueReminders(deps: FollowUpAutopilotDeps, nowMs: number): Promise<number> {
  let sent = 0;
  for (const reminder of deps.store.reminders.listDue(nowMs)) {
    // The CEO's chat must accept assistant-initiated sends; one first seen here is opened for them.
    if (deps.memoryStore.getChat && deps.memoryStore.saveChat && !deps.memoryStore.getChat(reminder.ceoChatId)) {
      const digits = reminder.ceoChatId.replace(/@.*/, '');
      deps.memoryStore.saveChat({
        id: reminder.ceoChatId, name: `+${digits}`, phoneNumber: `+${digits}`, unreadCount: 0,
        lastMessage: '', lastTimestamp: nowMs, isGroup: false, agentMode: 'autopilot',
      });
    }
    try {
      await deps.sendDirectMessage(reminder.ceoChatId, reminder.message, `ceo_reminder:${reminder.id}`);
      deps.store.reminders.markSent(reminder.id, nowMs);
      deps.publishSse('chat_updated', { chatId: reminder.ceoChatId });
      sent++;
    } catch (err: unknown) {
      const after = deps.store.reminders.recordFailedAttempt(reminder.id);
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
export async function sweepCompletionClaims(
  deps: FollowUpAutopilotDeps,
  nowMs: number,
  settings: CeoExecutiveSettings,
): Promise<{ autoAccepted: number; staleNotified: number; parked: number }> {
  let autoAccepted = 0;
  let staleNotified = 0;
  let parked = 0;
  const thresholds = {
    remindHours: settings.claimStaleRemindHours,
    escalateHours: settings.claimStaleEscalateHours,
    parkHours: settings.claimStaleParkHours,
  };
  for (const claim of deps.store.listOpenCompletionClaims()) {
    const thread = deps.store.getFollowUpThread(claim.threadId);
    if (!thread || thread.completionClaimRef !== claim.ref) continue;
    const label = thread.employeeName ? `${thread.employeeName} (+${thread.chatId.replace(/@.*/, '')})` : `+${thread.chatId.replace(/@.*/, '')}`;
    const revisionCurrent = claim.contractRevision === (thread.contract?.revision ?? null);
    if (isAutoAcceptEligible({
      criticality: claim.criticality, claimedAt: claim.claimedAt, now: nowMs,
      autoAcceptHours: settings.claimAutoAcceptHours, revisionCurrent,
    })) {
      const settlement = deps.store.autoAcceptCompletionClaim(claim.ref, nowMs);
      if (settlement.kind === 'settled') {
        autoAccepted++;
        await deps.sendDirectMessage(
          thread.ceoChatId,
          renderAutoAcceptedNotice({ locale: settings.messageLocale, label, task: thread.taskSummary }),
          `claim_auto_accepted:${claim.ref}`
        ).catch((err: unknown) => logEvent('warn', 'executive_claim_auto_accept_notify_failed', { error: describeError(err) }));
        deps.publishSse('chat_updated', { chatId: thread.chatId });
        continue;
      }
    }
    const stage = claimStaleStageFor(nowMs - claim.claimedAt, thresholds);
    if (stage === 'parked' && claim.staleStage !== 'parked') {
      const settlement = deps.store.parkCompletionClaim(claim.ref, nowMs);
      if (settlement.kind !== 'settled') continue;
      parked++;
      await deps.sendDirectMessage(
        thread.ceoChatId,
        renderClaimParkedNotice({ locale: settings.messageLocale, label, task: thread.taskSummary }),
        `claim_parked:${claim.ref}`
      ).catch((err: unknown) => logEvent('warn', 'executive_claim_park_notify_failed', { error: describeError(err) }));
      await deps.sendDirectMessage(
        thread.chatId,
        renderClaimParkedEmployeeNote({ locale: settings.messageLocale, task: thread.taskSummary }),
        `claim_parked_employee:${claim.ref}`
      ).catch((err: unknown) => logEvent('warn', 'executive_claim_park_employee_failed', { error: describeError(err) }));
      deps.publishSse('chat_updated', { chatId: thread.chatId });
    } else if (stage === 'escalated' && claim.staleStage !== 'escalated' && claim.staleStage !== 'parked') {
      deps.store.advanceCompletionClaimStale(claim.ref, 'escalated', nowMs);
      staleNotified++;
      await deps.sendDirectMessage(
        thread.ceoChatId,
        renderClaimStaleEscalation({ locale: settings.messageLocale, label, task: thread.taskSummary, ref: claim.ref }),
        `claim_stale_escalation:${claim.ref}`
      ).catch((err: unknown) => logEvent('warn', 'executive_claim_stale_notify_failed', { error: describeError(err) }));
    } else if (stage === 'reminded' && claim.staleStage === 'none') {
      deps.store.advanceCompletionClaimStale(claim.ref, 'reminded', nowMs);
      staleNotified++;
      await deps.sendDirectMessage(
        thread.ceoChatId,
        renderClaimStaleReminder({ locale: settings.messageLocale, label, task: thread.taskSummary, ref: claim.ref }),
        `claim_stale_reminder:${claim.ref}`
      ).catch((err: unknown) => logEvent('warn', 'executive_claim_stale_notify_failed', { error: describeError(err) }));
    }
  }
  return { autoAccepted, staleNotified, parked };
}

export async function maybeSendDailyDigest(
  deps: FollowUpAutopilotDeps,
  digestState: DigestAttemptState,
  nowMs: number,
): Promise<boolean> {
  const settings = deps.store.getSettings();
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
  const { completed, open } = deps.store.listDigestWindow(windowStart, nowMs);
  const conflicts = deps.store.listConflicts(20).filter((c) => c.status === 'escalated_to_ceo' || c.status === 'open');
  // #465 remainder: active radar alerts still wait on the CEO; ones resolved in the window close the loop.
  const radar = deps.radarAlerts?.digestData(windowStart, nowMs);
  const radarActive = radar?.active ?? [];
  const radarResolved = radar?.resolved ?? [];
  if (completed.length === 0 && open.length === 0 && conflicts.length === 0 && radarActive.length === 0 && radarResolved.length === 0) {
    deps.store.updateSettings({ lastDigestSlot: matchedSlot }, nowMs);
    return false;
  }

  const done: string[] = [];
  const blocked: string[] = [];
  const waiting: string[] = [];

  // #306: replies kept for the digest show here as the classifier's summary and the agreed time.
  const summaries = deps.store.latestReplySummaries();
  // #307: what needs the CEO first, then what is late or nearly late, then the owner's priorities,
  // then the rest - so a stuck item is not the one cut at five lines.
  const prioritiesById = new Map(deps.store.listPriorities(nowMs).map((priority) => [priority.id, priority]));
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
    const autoAccepted = deps.store.completionDecisionForThread(t.id)?.decision === 'auto_accepted';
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
      const claim = deps.store.getCompletionClaim(t.completionClaimRef);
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

  const attempts = digestState.current?.slot === matchedSlot ? digestState.current.count : 0;
  if (attempts >= MAX_DIGEST_ATTEMPTS_PER_SLOT) return false;
  digestState.current = { slot: matchedSlot, count: attempts + 1 };

  const ceoChatId = `${settings.ceoPhone}@s.whatsapp.net`;
  try {
    await deps.sendDirectMessage(ceoChatId, digestText, `digest:${matchedSlot}:${ceoChatId}`);
  } catch (err: unknown) {
    // WA-AUDIT-02: leave lastDigestSlot unset so a later tick in the same window retries.
    const attempt = attempts + 1;
    logEvent('warn', 'executive_digest_failed', {
      slot: matchedSlot.slice(11), attempt, maxAttempts: MAX_DIGEST_ATTEMPTS_PER_SLOT, error: describeErrorDetail(err)
    });
    deps.publishSse('message_delivery_failed', {
      chatId: ceoChatId, reason: 'executive_digest_failed', slot: matchedSlot, attempt, maxAttempts: MAX_DIGEST_ATTEMPTS_PER_SLOT
    });
    return false;
  }
  digestState.current = null;
  deps.store.updateSettings({ lastDigestSlot: matchedSlot, lastDigestAt: nowMs }, nowMs);
  return true;
}
