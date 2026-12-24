import type { Database } from 'bun:sqlite';
import { migrateCeoExecutiveDatabase } from './ceo-settings-schema';
import { ExecutivePreferenceStore } from './owner-preferences';
import { isValidTimeZone } from '../../../domain/zoned-time';
import { CeoReminderStore } from './ceo-reminders';
import { CeoPriorityStore } from './ceo-priorities';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { isRecord } from '../../../domain/sqlite-values';
import {
  DEFAULT_EXECUTIVE_LOCALE,
  EXECUTIVE_LOCALES,
  isExecutiveLocale,
  validateTemplateOverrides,
} from './message-templates';
import { DEFAULT_NOTIFY_POLICY, isNotifyPolicy, NOTIFY_POLICIES } from './reply-triage';
import { openDatabase } from '../../../persistence/sqlite/datastore';
import { dataFilePath } from '../../../persistence/sqlite/data-files';
import {
  type CeoExecutiveSettings,
  type CeoFollowUpThread,
  DEFAULT_DIGEST_TIMES,
  DEFAULT_NUDGE_INTERVALS,
  type DelegationContract,
  type ExecutiveExecutionMode,
  FOLLOW_UP_THREAD_STATES,
  type FollowUpThreadState,
  MAX_CLAIM_AUTO_ACCEPT_HOURS,
  MAX_CLAIM_STALE_HOURS,
  MAX_MEDIATION_MIN_WAIT_MINUTES,
  type MediationPeer,
  REPLY_ROUTING_RETENTION_MS,
  type ReplyRoutingRecord,
  clampHour,
  firstIntervalMinutes,
  isClaimAutoAcceptHours,
  isClaimStaleHours,
  isMinWait,
  mediationPeerKey,
  normalizePhoneDigits,
  parseJsonArrayRaw,
  parseStoredTemplates,
  readContract,
  sanitizeDigestTimes,
  sanitizeNudgeIntervals,
  toReplyRoutingRecord,
} from './ceo-settings-records';

/** The CEO settings store's database, settings, reply routing, roster, follow-up reads and task creation. */
export class CeoSettingsCore {
  protected readonly db: Database;
  /** #308: the owner's preferences for messages to the team, in the same database. */
  /** Things the CEO asked to come back to; the assistant opens the conversation when they are due. */
  readonly reminders: CeoReminderStore;
  readonly preferences: ExecutivePreferenceStore;
  /** #307: the owner's priorities, which the digest ranks work by. */
  readonly priorities: CeoPriorityStore;

  constructor(dataDir: string) {
    const dbPath = dataFilePath('executive', dataDir);
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = openDatabase(dbPath);
    migrateCeoExecutiveDatabase(this.db);
    this.preferences = new ExecutivePreferenceStore(this.db);
    this.reminders = new CeoReminderStore(this.db);
    this.priorities = new CeoPriorityStore(this.db);
  }

  /** #289: one row per due event; the same due time is decided once, however often the tick runs. */
  recordFollowUpDisposition(input: {
    threadId: string; dueAt: number; kind: 'send' | 'wait' | 'revise' | 'withdraw';
    reason: string; untilAt?: number | null;
  }, now = Date.now()): void {
    this.db.prepare(`INSERT OR IGNORE INTO followup_dispositions (thread_id, due_at, kind, reason, until_at, decided_at)
                     VALUES (?, ?, ?, ?, ?, ?)`)
      .run(input.threadId, input.dueAt, input.kind, input.reason, input.untilAt ?? null, now);
  }

  listFollowUpDispositions(threadId: string, limit = 5): Array<{
    threadId: string; dueAt: number; kind: 'send' | 'wait' | 'revise' | 'withdraw'; reason: string; untilAt: number | null; decidedAt: number;
  }> {
    return this.db.query(`SELECT * FROM followup_dispositions WHERE thread_id = ? ORDER BY decided_at DESC, id DESC LIMIT ?`)
      .all(threadId, limit)
      .flatMap((row) => {
        if (!isRecord(row) || typeof row.thread_id !== 'string') return [];
        const kind: 'send' | 'wait' | 'revise' | 'withdraw' = row.kind === 'wait' || row.kind === 'revise' || row.kind === 'withdraw' ? row.kind : 'send';
        return [{
          threadId: row.thread_id,
          dueAt: typeof row.due_at === 'number' ? row.due_at : 0,
          kind,
          reason: typeof row.reason === 'string' ? row.reason : '',
          untilAt: typeof row.until_at === 'number' ? row.until_at : null,
          decidedAt: typeof row.decided_at === 'number' ? row.decided_at : 0,
        }];
      });
  }

  getSettings(): CeoExecutiveSettings {
    const row = this.db
      .query(
        `SELECT ceo_phone, execution_mode, auto_follow_up_enabled, quiet_start_hour, quiet_end_hour,
                nudge_intervals_json, digest_times_json, last_digest_slot, last_digest_at, time_zone,
                message_locale, message_templates_json, notify_policy, mediation_min_wait_minutes,
                mediation_ask_peer, claim_auto_accept_hours, claim_stale_remind_hours,
                claim_stale_escalate_hours, claim_stale_park_hours, updated_at
         FROM ceo_executive_settings WHERE id = 1`
      )
      .get();
    if (!isRecord(row)) {
      return {
        ceoPhone: null,
        executionMode: 'approval',
        autoFollowUpEnabled: false,
        quietStartHour: 21,
        quietEndHour: 9,
        nudgeIntervalsMinutes: [...DEFAULT_NUDGE_INTERVALS],
        digestTimes: [...DEFAULT_DIGEST_TIMES],
        lastDigestSlot: null,
        lastDigestAt: null,
        timeZone: null,
        messageLocale: DEFAULT_EXECUTIVE_LOCALE,
        messageTemplates: {},
        notifyPolicy: DEFAULT_NOTIFY_POLICY,
        mediationMinWaitMinutes: 0,
        mediationAskPeer: true,
        claimAutoAcceptHours: null,
        claimStaleRemindHours: 24,
        claimStaleEscalateHours: 72,
        claimStaleParkHours: 168,
        updatedAt: 0,
      };
    }
    return {
      ceoPhone: typeof row.ceo_phone === 'string' ? row.ceo_phone : null,
      executionMode: row.execution_mode === 'direct' ? 'direct' : 'approval',
      autoFollowUpEnabled: row.auto_follow_up_enabled === 1,
      quietStartHour: clampHour(row.quiet_start_hour, 21),
      quietEndHour: clampHour(row.quiet_end_hour, 9),
      nudgeIntervalsMinutes: sanitizeNudgeIntervals(parseJsonArrayRaw(row.nudge_intervals_json) ?? DEFAULT_NUDGE_INTERVALS),
      digestTimes: sanitizeDigestTimes(parseJsonArrayRaw(row.digest_times_json) ?? DEFAULT_DIGEST_TIMES),
      lastDigestSlot: typeof row.last_digest_slot === 'string' ? row.last_digest_slot : null,
      lastDigestAt: typeof row.last_digest_at === 'number' ? row.last_digest_at : null,
      timeZone: typeof row.time_zone === 'string' && isValidTimeZone(row.time_zone) ? row.time_zone : null,
      messageLocale: isExecutiveLocale(row.message_locale) ? row.message_locale : DEFAULT_EXECUTIVE_LOCALE,
      messageTemplates: parseStoredTemplates(row.message_templates_json),
      notifyPolicy: isNotifyPolicy(row.notify_policy) ? row.notify_policy : DEFAULT_NOTIFY_POLICY,
      mediationMinWaitMinutes: isMinWait(row.mediation_min_wait_minutes) ? row.mediation_min_wait_minutes : 0,
      mediationAskPeer: row.mediation_ask_peer !== 0,
      // #305: an unreadable stored auto-accept value fails closed to off, never to a guess.
      claimAutoAcceptHours: isClaimAutoAcceptHours(row.claim_auto_accept_hours) ? row.claim_auto_accept_hours : null,
      claimStaleRemindHours: isClaimStaleHours(row.claim_stale_remind_hours) ? row.claim_stale_remind_hours : 24,
      claimStaleEscalateHours: isClaimStaleHours(row.claim_stale_escalate_hours) ? row.claim_stale_escalate_hours : 72,
      claimStaleParkHours: isClaimStaleHours(row.claim_stale_park_hours) ? row.claim_stale_park_hours : 168,
      updatedAt: typeof row.updated_at === 'number' ? row.updated_at : 0,
    };
  }

  updateSettings(input: {
    ceoPhone?: string | null;
    executionMode?: ExecutiveExecutionMode;
    autoFollowUpEnabled?: boolean;
    quietStartHour?: number;
    quietEndHour?: number;
    nudgeIntervalsMinutes?: number[];
    digestTimes?: string[];
    lastDigestSlot?: string | null;
    lastDigestAt?: number | null;
    timeZone?: string | null;
    messageLocale?: string;
    messageTemplates?: unknown;
    notifyPolicy?: string;
    mediationMinWaitMinutes?: number;
    mediationAskPeer?: boolean;
    claimAutoAcceptHours?: number | null;
    claimStaleRemindHours?: number;
    claimStaleEscalateHours?: number;
    claimStaleParkHours?: number;
  }, now = Date.now()): CeoExecutiveSettings {
    const current = this.getSettings();
    let nextPhone = current.ceoPhone;
    if (input.ceoPhone !== undefined) {
      if (input.ceoPhone === null || input.ceoPhone.trim() === '') {
        nextPhone = null;
      } else {
        const normalized = normalizePhoneDigits(input.ceoPhone);
        if (!normalized) {
          throw new Error('Invalid CEO phone number (expected 8-15 digits)');
        }
        // A local trunk prefix (01xxxxxxxxx) can never equal a WhatsApp ID, so the CEO would never
        // be recognized; the number must carry its country code (+201xxxxxxxxx).
        if (normalized.startsWith('0')) {
          throw new Error('CEO phone number needs its country code, for example +201xxxxxxxxx');
        }
        nextPhone = normalized;
      }
    }
    const nextMode: ExecutiveExecutionMode = input.executionMode ?? current.executionMode;
    const nextAuto = input.autoFollowUpEnabled ?? current.autoFollowUpEnabled;
    const nextQuietStart = input.quietStartHour !== undefined ? clampHour(input.quietStartHour, current.quietStartHour) : current.quietStartHour;
    const nextQuietEnd = input.quietEndHour !== undefined ? clampHour(input.quietEndHour, current.quietEndHour) : current.quietEndHour;
    const nextIntervals = input.nudgeIntervalsMinutes !== undefined
      ? sanitizeNudgeIntervals(input.nudgeIntervalsMinutes)
      : current.nudgeIntervalsMinutes;
    const nextDigestTimes = input.digestTimes !== undefined
      ? sanitizeDigestTimes(input.digestTimes)
      : current.digestTimes;
    const nextDigestSlot = input.lastDigestSlot !== undefined ? input.lastDigestSlot : current.lastDigestSlot;
    const nextDigestAt = input.lastDigestAt !== undefined ? input.lastDigestAt : current.lastDigestAt;
    let nextTimeZone = current.timeZone;
    if (input.timeZone !== undefined) {
      const zone = input.timeZone?.trim() ?? '';
      if (zone && !isValidTimeZone(zone)) throw new Error('Invalid time zone (expected an IANA zone such as Africa/Cairo)');
      nextTimeZone = zone || null;
    }
    let nextLocale = current.messageLocale;
    if (input.messageLocale !== undefined) {
      if (!isExecutiveLocale(input.messageLocale)) {
        throw new Error(`Invalid message locale (expected one of ${EXECUTIVE_LOCALES.join(', ')})`);
      }
      nextLocale = input.messageLocale;
    }
    let nextNotifyPolicy = current.notifyPolicy;
    if (input.notifyPolicy !== undefined) {
      if (!isNotifyPolicy(input.notifyPolicy)) {
        throw new Error(`Invalid notify policy (expected one of ${NOTIFY_POLICIES.join(', ')})`);
      }
      nextNotifyPolicy = input.notifyPolicy;
    }
    let nextMinWait = current.mediationMinWaitMinutes;
    if (input.mediationMinWaitMinutes !== undefined) {
      if (!isMinWait(input.mediationMinWaitMinutes)) {
        throw new Error(`Invalid mediation minimum wait (expected whole minutes from 0 to ${MAX_MEDIATION_MIN_WAIT_MINUTES})`);
      }
      nextMinWait = input.mediationMinWaitMinutes;
    }
    let nextTemplates = current.messageTemplates;
    const nextAskPeer = input.mediationAskPeer ?? current.mediationAskPeer;
    // #305: auto-accept is opt-in hours or off; the stale ladder must ascend or a rung is unreachable.
    let nextAutoAcceptHours = current.claimAutoAcceptHours;
    if (input.claimAutoAcceptHours !== undefined) {
      if (input.claimAutoAcceptHours !== null && !isClaimAutoAcceptHours(input.claimAutoAcceptHours)) {
        throw new Error(`Invalid claim auto-accept hours (expected whole hours from 1 to ${MAX_CLAIM_AUTO_ACCEPT_HOURS}, or null for off)`);
      }
      nextAutoAcceptHours = input.claimAutoAcceptHours;
    }
    const nextStaleRemind = input.claimStaleRemindHours ?? current.claimStaleRemindHours;
    const nextStaleEscalate = input.claimStaleEscalateHours ?? current.claimStaleEscalateHours;
    const nextStalePark = input.claimStaleParkHours ?? current.claimStaleParkHours;
    if (!isClaimStaleHours(nextStaleRemind) || !isClaimStaleHours(nextStaleEscalate) || !isClaimStaleHours(nextStalePark) ||
        !(nextStaleRemind < nextStaleEscalate && nextStaleEscalate < nextStalePark)) {
      throw new Error(`Invalid claim stale thresholds (expected ascending whole hours from 1 to ${MAX_CLAIM_STALE_HOURS}: remind < escalate < park)`);
    }
    if (input.messageTemplates !== undefined) {
      const checked = validateTemplateOverrides(input.messageTemplates);
      if (!checked.ok) throw new Error(checked.error);
      nextTemplates = checked.overrides;
    }

    this.db
      .prepare(`
        INSERT INTO ceo_executive_settings (
          id, ceo_phone, execution_mode, auto_follow_up_enabled, quiet_start_hour, quiet_end_hour,
          nudge_intervals_json, digest_times_json, last_digest_slot, last_digest_at, time_zone,
          message_locale, message_templates_json, notify_policy, mediation_min_wait_minutes,
          mediation_ask_peer, claim_auto_accept_hours, claim_stale_remind_hours,
          claim_stale_escalate_hours, claim_stale_park_hours, updated_at
        )
        VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          ceo_phone = excluded.ceo_phone,
          execution_mode = excluded.execution_mode,
          auto_follow_up_enabled = excluded.auto_follow_up_enabled,
          quiet_start_hour = excluded.quiet_start_hour,
          quiet_end_hour = excluded.quiet_end_hour,
          nudge_intervals_json = excluded.nudge_intervals_json,
          digest_times_json = excluded.digest_times_json,
          last_digest_slot = excluded.last_digest_slot,
          last_digest_at = excluded.last_digest_at,
          time_zone = excluded.time_zone,
          message_locale = excluded.message_locale,
          message_templates_json = excluded.message_templates_json,
          notify_policy = excluded.notify_policy,
          mediation_min_wait_minutes = excluded.mediation_min_wait_minutes,
          mediation_ask_peer = excluded.mediation_ask_peer,
          claim_auto_accept_hours = excluded.claim_auto_accept_hours,
          claim_stale_remind_hours = excluded.claim_stale_remind_hours,
          claim_stale_escalate_hours = excluded.claim_stale_escalate_hours,
          claim_stale_park_hours = excluded.claim_stale_park_hours,
          updated_at = excluded.updated_at
      `)
      .run(
        nextPhone,
        nextMode,
        nextAuto ? 1 : 0,
        nextQuietStart,
        nextQuietEnd,
        JSON.stringify(nextIntervals),
        JSON.stringify(nextDigestTimes),
        nextDigestSlot,
        nextDigestAt,
        nextTimeZone,
        nextLocale,
        JSON.stringify(nextTemplates),
        nextNotifyPolicy,
        nextMinWait,
        nextAskPeer ? 1 : 0,
        nextAutoAcceptHours,
        nextStaleRemind,
        nextStaleEscalate,
        nextStalePark,
        now
      );
    return this.getSettings();
  }

  /**
   * #306: keeps the outcome of an employee reply, without its text, for the task log.
   * The first record for a message stands; records older than 30 days are pruned.
   */
  recordReplyRouting(record: Omit<ReplyRoutingRecord, 'createdAt'>, now = Date.now()): void {
    this.db
      .prepare(`INSERT OR IGNORE INTO ceo_reply_routing (chat_id, task_key, message_id, routing, reason, messaged_ceo, summary, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(record.chatId, record.taskKey, record.messageId, record.routing, record.reason, record.messagedCeo ? 1 : 0, record.summary, now);
    // The newest reply that says something about a task stays, however old, so the digest keeps its context.
    this.db.prepare(`DELETE FROM ceo_reply_routing WHERE created_at < ? AND id NOT IN (
      SELECT MAX(id) FROM ceo_reply_routing WHERE routing != 'ignore' GROUP BY chat_id, task_key
    )`).run(now - REPLY_ROUTING_RETENTION_MS);
  }

  markReplyRoutingNotified(chatId: string, messageId: string): void {
    this.db.prepare('UPDATE ceo_reply_routing SET messaged_ceo = 1 WHERE chat_id = ? AND message_id = ?').run(chatId, messageId);
  }

  /**
   * #306: the summary of the newest reply on each chat's current task, for the digest. An acknowledgement
   * does not replace it; a newer reply without a summary (an absence, an unreadable reply) clears it.
   */
  latestReplySummaries(): Map<string, string> {
    const rows = this.db
      .query(`SELECT r.chat_id AS chat_id, r.task_key AS task_key, r.summary AS summary
              FROM ceo_reply_routing r
              JOIN ceo_followup_threads t ON t.chat_id = r.chat_id
                AND (t.task_key = r.task_key OR t.id = r.task_key)
              WHERE r.summary IS NOT NULL
                AND r.id = (SELECT MAX(id) FROM ceo_reply_routing n
                            WHERE n.chat_id = r.chat_id AND n.task_key = r.task_key AND n.routing != 'ignore')`)
      .all();
    const summaries = new Map<string, string>();
    for (const row of rows) {
      if (isRecord(row) && typeof row.summary === 'string') {
        if (typeof row.task_key === 'string') summaries.set(row.task_key, row.summary);
        if (typeof row.chat_id === 'string') summaries.set(row.chat_id, row.summary);
      }
    }
    return summaries;
  }

  /** Oldest first. */
  listReplyRoutings(chatId: string, limit = 200): ReplyRoutingRecord[] {
    const rows = this.db
      .query(`SELECT chat_id, task_key, message_id, routing, reason, messaged_ceo, summary, created_at
              FROM ceo_reply_routing WHERE chat_id = ? ORDER BY id DESC LIMIT ?`)
      .all(chatId, limit);
    return rows.flatMap((row) => {
      const record = toReplyRoutingRecord(row);
      return record ? [record] : [];
    }).toReversed();
  }

  isVerifiedCeoSender(senderJid: string): boolean {
    const { ceoPhone } = this.getSettings();
    if (!ceoPhone) return false;
    const senderDigits = normalizePhoneDigits(senderJid);
    return senderDigits !== null && senderDigits === ceoPhone;
  }

  createFollowUpTask(input: {
    id?: string;
    chatId: string;
    employeeName?: string | null;
    taskSummary: string;
    ceoChatId: string;
    taskKey?: string;
    nextNudgeAt?: number | null;
    startedAt?: number;
    /** #304: the contract's own check-in cadence applies from the first look. */
    contract?: DelegationContract | null;
  }, now = Date.now()): CeoFollowUpThread {
    const settings = this.getSettings();
    const firstIntervalMin = firstIntervalMinutes(settings, input.contract);
    const defaultNextNudge = input.nextNudgeAt !== undefined
      ? input.nextNudgeAt
      : (settings.autoFollowUpEnabled ? now + firstIntervalMin * 60_000 : null);
    const id = input.id?.trim() || crypto.randomUUID();
    const taskKey = input.taskKey?.trim() || crypto.randomUUID();

    this.db
      .prepare(`
        INSERT INTO ceo_followup_threads (
          id, chat_id, task_key, employee_name, task_summary, ceo_chat_id, status, state,
          nudge_count, next_nudge_at, created_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, 'active', 'pending', 0, ?, ?, ?)
      `)
      .run(id, input.chatId, taskKey, input.employeeName ?? null, input.taskSummary, input.ceoChatId, defaultNextNudge, input.startedAt ?? now, now);

    this.closeMediationWaits(input.chatId, now);
    const saved = this.getFollowUpThread(id);
    if (!saved) throw new Error('Failed to persist follow-up thread');
    return saved;
  }

  /** #305: opens the audit row for a claim; a claim that finishes a withdrawn partial links it. */
  recordCompletionClaim(input: {
    ref: string; threadId: string; chatId: string; taskKey: string; messageId: string;
    evidence: { files: string[]; links: string[]; messagesSinceStart: number };
    contractRevision: number | null; criticality: 'low' | 'normal' | 'high'; remainderOfRef?: string | null;
  }, now: number): void {
    const remainderOfRef = input.remainderOfRef !== undefined ? input.remainderOfRef : (() => {
      const prior = this.db.query(
        `SELECT ref FROM ceo_completion_claims
         WHERE thread_id = ? AND decision = 'superseded' AND superseded_by_progress = 1
         ORDER BY claimed_at DESC LIMIT 1`
      ).get(input.threadId);
      return isRecord(prior) && typeof prior.ref === 'string' ? prior.ref : null;
    })();
    this.db.prepare(`
      INSERT OR IGNORE INTO ceo_completion_claims
        (ref, thread_id, chat_id, task_key, message_id, evidence_json, contract_revision, criticality, claimed_at, remainder_of_ref)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.ref, input.threadId, input.chatId, input.taskKey, input.messageId,
      JSON.stringify(input.evidence), input.contractRevision, input.criticality, now, remainderOfRef
    );
  }

  protected mapFollowUpRow(row: unknown): CeoFollowUpThread | undefined {
    if (!isRecord(row) || typeof row.chat_id !== 'string' || typeof row.task_summary !== 'string' || typeof row.ceo_chat_id !== 'string') {
      return undefined;
    }
    const matchedState = FOLLOW_UP_THREAD_STATES.find((s) => s === row.state);
    const rawState: FollowUpThreadState = matchedState ?? (row.status === 'completed' ? 'completed' : 'pending');

    const rawId = typeof row.id === 'string' && row.id
      ? row.id
      : (typeof row.task_key === 'string' && row.task_key
          ? row.task_key
          : `legacy-${row.chat_id}-${typeof row.created_at === 'number' ? row.created_at : 0}`);

    const rawTaskKey = typeof row.task_key === 'string' && row.task_key
      ? row.task_key
      : `legacy-${typeof row.created_at === 'number' ? row.created_at : 0}`;

    return {
      id: rawId,
      chatId: row.chat_id,
      taskKey: rawTaskKey,
      employeeName: typeof row.employee_name === 'string' ? row.employee_name : null,
      taskSummary: row.task_summary,
      ceoChatId: row.ceo_chat_id,
      status: row.status === 'completed' ? 'completed' : 'active',
      state: rawState,
      etaAt: typeof row.eta_at === 'number' ? row.eta_at : null,
      nudgeCount: typeof row.nudge_count === 'number' ? row.nudge_count : 0,
      nextNudgeAt: typeof row.next_nudge_at === 'number' ? row.next_nudge_at : null,
      snoozedUntil: typeof row.snoozed_until === 'number' ? row.snoozed_until : null,
      blockerReason: typeof row.blocker_reason === 'string' ? row.blocker_reason : null,
      waitingOnMemberId: typeof row.waiting_on_member_id === 'string' ? row.waiting_on_member_id : null,
      lastEmployeeReplyAt: typeof row.last_employee_reply_at === 'number' ? row.last_employee_reply_at : null,
      checkInSentAt: typeof row.check_in_sent_at === 'number' ? row.check_in_sent_at : null,
      missedCommitments: typeof row.missed_commitments === 'number' ? row.missed_commitments : 0,
      deliveryFailureCount: typeof row.delivery_failure_count === 'number' ? row.delivery_failure_count : 0,
      lastDeliveryError: typeof row.last_delivery_error === 'string' ? row.last_delivery_error : null,
      completionClaimRef: typeof row.completion_claim_ref === 'string' ? row.completion_claim_ref : null,
      completedAt: typeof row.completed_at === 'number' ? row.completed_at : null,
      ceoAckAt: typeof row.ceo_ack_at === 'number' ? row.ceo_ack_at : null,
      contract: readContract(row),
      contractBriefedRevision: typeof row.contract_briefed_revision === 'number' ? row.contract_briefed_revision : null,
      priorityId: typeof row.priority_id === 'string' ? row.priority_id : null,
      teamTask: typeof row.tc_project_id === 'string' && typeof row.tc_objective_id === 'string'
        && typeof row.tc_task_id === 'string' && typeof row.tc_linked_at === 'number'
        ? { projectId: row.tc_project_id, objectiveId: row.tc_objective_id, taskId: row.tc_task_id, linkedAt: row.tc_linked_at }
        : null,
      completionClaimRevision: typeof row.completion_claim_revision === 'number' ? row.completion_claim_revision : null,
      createdAt: typeof row.created_at === 'number' ? row.created_at : 0,
      updatedAt: typeof row.updated_at === 'number' ? row.updated_at : 0,
    };
  }

  getFollowUpThread(idOrChatId: string): CeoFollowUpThread | undefined {
    let row = this.db
      .query('SELECT * FROM ceo_followup_threads WHERE id = ? OR task_key = ? LIMIT 1')
      .get(idOrChatId, idOrChatId);
    if (!row) {
      row = this.db
        .query(`SELECT * FROM ceo_followup_threads WHERE chat_id = ? ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END, updated_at DESC LIMIT 1`)
        .get(idOrChatId);
    }
    return this.mapFollowUpRow(row);
  }

  getFollowUpThreadByTaskKey(taskKey: string): CeoFollowUpThread | undefined {
    const row = this.db.query('SELECT * FROM ceo_followup_threads WHERE task_key = ? LIMIT 1').get(taskKey);
    return this.mapFollowUpRow(row);
  }

  /** #295: ends the open waits of one employee, on one colleague or on all of them. */
  closeMediationWaits(threadChatId: string, now: number, peer?: MediationPeer): void {
    try {
      if (peer) {
        this.db.query('UPDATE team_mediation_decisions SET closed_at = ? WHERE thread_chat_id = ? AND peer_key = ? AND closed_at IS NULL')
          .run(now, threadChatId, mediationPeerKey(peer));
      } else {
        this.db.query('UPDATE team_mediation_decisions SET closed_at = ? WHERE thread_chat_id = ? AND closed_at IS NULL').run(now, threadChatId);
      }
    } catch {
      // Table may not exist yet in legacy or partial test databases
    }
  }
}
