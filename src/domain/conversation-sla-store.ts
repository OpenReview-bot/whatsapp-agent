/**
 * #899: SQLite persistence for the conversation SLA escalation ladder.
 * Tables live in memory.core beside conversation_lifecycle_events so chat
 * deletion, merges, and contact erasure stay atomic in one database.
 */
import type { Database } from 'bun:sqlite';
import {
  DEFAULT_SLA_SETTINGS,
  isSlaSourceReason,
  isSlaStage,
  parseSlaBreaches,
  toChatSlaSummary,
  type ChatSlaSummary,
  type ConversationSlaSettings,
  type ConversationSlaState,
  type SlaStage,
} from './conversation-sla';
import {
  numberColumn,
  optionalNumber,
  optionalText,
  sqliteRow,
  textColumn,
} from './db-decoders';
import { parseJson } from './sqlite-values';
import type { AgentMode, ConversationStatus } from './types';
import { parseConversationStatus } from './conversation-lifecycle';

export function createConversationSlaTables(db: Database): void {
  db.run(`
    CREATE TABLE IF NOT EXISTS conversation_sla_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      enabled INTEGER NOT NULL DEFAULT 0,
      pickup_target_minutes INTEGER NOT NULL DEFAULT 15,
      first_response_target_minutes INTEGER NOT NULL DEFAULT 30,
      resolution_target_minutes INTEGER NOT NULL DEFAULT 240,
      escalation_target_minutes INTEGER NOT NULL DEFAULT 60,
      escalation_step_minutes INTEGER NOT NULL DEFAULT 60,
      expiry_target_minutes INTEGER NOT NULL DEFAULT 1440,
      max_escalations INTEGER NOT NULL DEFAULT 3,
      max_notifications_per_cycle INTEGER NOT NULL DEFAULT 5,
      time_zone TEXT,
      working_start_hour INTEGER,
      working_end_hour INTEGER,
      auto_resume_autopilot INTEGER NOT NULL DEFAULT 0,
      auto_resume_kill_switch INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0
    );
  `);
  db.run(`
    CREATE TABLE IF NOT EXISTS conversation_sla_state (
      chat_id TEXT PRIMARY KEY,
      cycle_id TEXT NOT NULL,
      source_reason TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      anchor_message_at INTEGER,
      anchor_message_id TEXT,
      last_human_reply_at INTEGER,
      pickup_due_at INTEGER,
      first_response_due_at INTEGER,
      resolution_due_at INTEGER,
      escalation_due_at INTEGER,
      expiry_due_at INTEGER,
      picked_up_at INTEGER,
      first_responded_at INTEGER,
      resolved_at INTEGER,
      stage TEXT NOT NULL DEFAULT 'ok',
      breaches_json TEXT NOT NULL DEFAULT '[]',
      escalation_count INTEGER NOT NULL DEFAULT 0,
      last_escalated_at INTEGER,
      last_notified_at INTEGER,
      auto_resumed_at INTEGER,
      updated_at INTEGER NOT NULL
    );
  `);
  db.run(`CREATE INDEX IF NOT EXISTS idx_conversation_sla_stage ON conversation_sla_state(stage, updated_at DESC);`);
  db.run(`
    CREATE TABLE IF NOT EXISTS conversation_sla_notifications (
      dedup_key TEXT PRIMARY KEY,
      chat_id TEXT NOT NULL,
      cycle_id TEXT NOT NULL,
      rung TEXT NOT NULL,
      recipient_kind TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
  `);
  db.run(`CREATE INDEX IF NOT EXISTS idx_conversation_sla_notif_cycle ON conversation_sla_notifications(chat_id, cycle_id);`);
}

export interface SlaCandidateChat {
  chatId: string;
  conversationStatus: ConversationStatus;
  agentMode: AgentMode;
  assignee?: string;
  hasPendingHeldDraft: boolean;
  lastCustomerMessageAt?: number;
  lastCustomerMessageId?: string;
  lastHumanReplyAt?: number;
}

function decodeSettings(value: unknown): ConversationSlaSettings {
  const row = sqliteRow(value);
  const startHour = optionalNumber(row, 'working_start_hour');
  const endHour = optionalNumber(row, 'working_end_hour');
  return {
    enabled: numberColumn(row, 'enabled') === 1,
    pickupTargetMinutes: numberColumn(row, 'pickup_target_minutes'),
    firstResponseTargetMinutes: numberColumn(row, 'first_response_target_minutes'),
    resolutionTargetMinutes: numberColumn(row, 'resolution_target_minutes'),
    escalationTargetMinutes: numberColumn(row, 'escalation_target_minutes'),
    escalationStepMinutes: numberColumn(row, 'escalation_step_minutes'),
    expiryTargetMinutes: numberColumn(row, 'expiry_target_minutes'),
    maxEscalations: numberColumn(row, 'max_escalations'),
    maxNotificationsPerCycle: numberColumn(row, 'max_notifications_per_cycle'),
    timeZone: optionalText(row, 'time_zone') ?? null,
    workingHours: startHour !== undefined && endHour !== undefined ? { startHour, endHour } : null,
    autoResumeAutopilot: numberColumn(row, 'auto_resume_autopilot') === 1,
    autoResumeKillSwitch: numberColumn(row, 'auto_resume_kill_switch') === 1,
    updatedAt: numberColumn(row, 'updated_at'),
  };
}

function decodeState(value: unknown): ConversationSlaState {
  const row = sqliteRow(value);
  const rawStage = row.stage;
  const rawReason = row.source_reason;
  return {
    chatId: textColumn(row, 'chat_id'),
    cycleId: textColumn(row, 'cycle_id'),
    sourceReason: isSlaSourceReason(rawReason) ? rawReason : 'pending',
    startedAt: numberColumn(row, 'started_at'),
    anchorMessageAt: optionalNumber(row, 'anchor_message_at'),
    anchorMessageId: optionalText(row, 'anchor_message_id'),
    lastHumanReplyAt: optionalNumber(row, 'last_human_reply_at'),
    pickupDueAt: optionalNumber(row, 'pickup_due_at'),
    firstResponseDueAt: optionalNumber(row, 'first_response_due_at'),
    resolutionDueAt: optionalNumber(row, 'resolution_due_at'),
    escalationDueAt: optionalNumber(row, 'escalation_due_at'),
    expiryDueAt: optionalNumber(row, 'expiry_due_at'),
    pickedUpAt: optionalNumber(row, 'picked_up_at'),
    firstRespondedAt: optionalNumber(row, 'first_responded_at'),
    resolvedAt: optionalNumber(row, 'resolved_at'),
    stage: isSlaStage(rawStage) ? rawStage : 'ok',
    breaches: parseSlaBreaches(parseJson(textColumn(row, 'breaches_json'))),
    escalationCount: numberColumn(row, 'escalation_count'),
    lastEscalatedAt: optionalNumber(row, 'last_escalated_at'),
    lastNotifiedAt: optionalNumber(row, 'last_notified_at'),
    autoResumedAt: optionalNumber(row, 'auto_resumed_at'),
    updatedAt: numberColumn(row, 'updated_at'),
  };
}

export class ConversationSlaStore {
  constructor(private readonly db: Database) {}

  getSettings(): ConversationSlaSettings {
    const row = this.db.query('SELECT * FROM conversation_sla_settings WHERE id = 1;').get();
    return row ? decodeSettings(row) : { ...DEFAULT_SLA_SETTINGS };
  }

  saveSettings(patch: Partial<ConversationSlaSettings>, now = Date.now()): ConversationSlaSettings {
    const next: ConversationSlaSettings = {
      ...this.getSettings(),
      ...patch,
      updatedAt: now,
    };
    this.db.run(
      `INSERT INTO conversation_sla_settings (
         id, enabled, pickup_target_minutes, first_response_target_minutes,
         resolution_target_minutes, escalation_target_minutes, escalation_step_minutes,
         expiry_target_minutes, max_escalations, max_notifications_per_cycle,
         time_zone, working_start_hour, working_end_hour,
         auto_resume_autopilot, auto_resume_kill_switch, updated_at
       ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         enabled = excluded.enabled,
         pickup_target_minutes = excluded.pickup_target_minutes,
         first_response_target_minutes = excluded.first_response_target_minutes,
         resolution_target_minutes = excluded.resolution_target_minutes,
         escalation_target_minutes = excluded.escalation_target_minutes,
         escalation_step_minutes = excluded.escalation_step_minutes,
         expiry_target_minutes = excluded.expiry_target_minutes,
         max_escalations = excluded.max_escalations,
         max_notifications_per_cycle = excluded.max_notifications_per_cycle,
         time_zone = excluded.time_zone,
         working_start_hour = excluded.working_start_hour,
         working_end_hour = excluded.working_end_hour,
         auto_resume_autopilot = excluded.auto_resume_autopilot,
         auto_resume_kill_switch = excluded.auto_resume_kill_switch,
         updated_at = excluded.updated_at;`,
      [
        next.enabled ? 1 : 0,
        next.pickupTargetMinutes,
        next.firstResponseTargetMinutes,
        next.resolutionTargetMinutes,
        next.escalationTargetMinutes,
        next.escalationStepMinutes,
        next.expiryTargetMinutes,
        next.maxEscalations,
        next.maxNotificationsPerCycle,
        next.timeZone,
        next.workingHours ? next.workingHours.startHour : null,
        next.workingHours ? next.workingHours.endHour : null,
        next.autoResumeAutopilot ? 1 : 0,
        next.autoResumeKillSwitch ? 1 : 0,
        next.updatedAt,
      ],
    );
    return next;
  }

  getState(chatId: string): ConversationSlaState | undefined {
    const row = this.db.query('SELECT * FROM conversation_sla_state WHERE chat_id = ?;').get(chatId);
    return row ? decodeState(row) : undefined;
  }

  upsertState(state: ConversationSlaState): void {
    this.db.run(
      `INSERT INTO conversation_sla_state (
         chat_id, cycle_id, source_reason, started_at, anchor_message_at, anchor_message_id,
         last_human_reply_at, pickup_due_at, first_response_due_at, resolution_due_at,
         escalation_due_at, expiry_due_at, picked_up_at, first_responded_at, resolved_at,
         stage, breaches_json, escalation_count, last_escalated_at, last_notified_at,
         auto_resumed_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(chat_id) DO UPDATE SET
         cycle_id = excluded.cycle_id,
         source_reason = excluded.source_reason,
         started_at = excluded.started_at,
         anchor_message_at = excluded.anchor_message_at,
         anchor_message_id = excluded.anchor_message_id,
         last_human_reply_at = excluded.last_human_reply_at,
         pickup_due_at = excluded.pickup_due_at,
         first_response_due_at = excluded.first_response_due_at,
         resolution_due_at = excluded.resolution_due_at,
         escalation_due_at = excluded.escalation_due_at,
         expiry_due_at = excluded.expiry_due_at,
         picked_up_at = excluded.picked_up_at,
         first_responded_at = excluded.first_responded_at,
         resolved_at = excluded.resolved_at,
         stage = excluded.stage,
         breaches_json = excluded.breaches_json,
         escalation_count = excluded.escalation_count,
         last_escalated_at = excluded.last_escalated_at,
         last_notified_at = excluded.last_notified_at,
         auto_resumed_at = excluded.auto_resumed_at,
         updated_at = excluded.updated_at;`,
      [
        state.chatId,
        state.cycleId,
        state.sourceReason,
        state.startedAt,
        state.anchorMessageAt ?? null,
        state.anchorMessageId ?? null,
        state.lastHumanReplyAt ?? null,
        state.pickupDueAt ?? null,
        state.firstResponseDueAt ?? null,
        state.resolutionDueAt ?? null,
        state.escalationDueAt ?? null,
        state.expiryDueAt ?? null,
        state.pickedUpAt ?? null,
        state.firstRespondedAt ?? null,
        state.resolvedAt ?? null,
        state.stage,
        JSON.stringify(state.breaches),
        state.escalationCount,
        state.lastEscalatedAt ?? null,
        state.lastNotifiedAt ?? null,
        state.autoResumedAt ?? null,
        state.updatedAt,
      ],
    );
  }

  listStates(options: { stage?: SlaStage; breachedOnly?: boolean; activeOnly?: boolean; limit?: number } = {}): ConversationSlaState[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (options.stage) {
      clauses.push('stage = ?');
      params.push(options.stage);
    }
    if (options.breachedOnly) {
      clauses.push("stage != 'ok'");
    }
    if (options.activeOnly) {
      clauses.push('resolved_at IS NULL');
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 100)));
    const rows = this.db
      .query(`SELECT * FROM conversation_sla_state ${where} ORDER BY updated_at DESC LIMIT ?;`)
      .all(...params, limit);
    return rows.map(decodeState);
  }

  listSummariesForChats(chatIds: readonly string[]): Map<string, ChatSlaSummary> {
    const result = new Map<string, ChatSlaSummary>();
    if (chatIds.length === 0) return result;
    const placeholders = chatIds.map(() => '?').join(', ');
    const rows = this.db
      .query(`SELECT * FROM conversation_sla_state WHERE resolved_at IS NULL AND chat_id IN (${placeholders});`)
      .all(...chatIds);
    for (const raw of rows) {
      const state = decodeState(raw);
      result.set(state.chatId, toChatSlaSummary(state));
    }
    return result;
  }

  claimNotification(
    dedupKey: string,
    chatId: string,
    cycleId: string,
    rung: string,
    recipientKind: 'owner' | 'roster',
    now = Date.now(),
  ): boolean {
    const res = this.db.run(
      `INSERT OR IGNORE INTO conversation_sla_notifications (dedup_key, chat_id, cycle_id, rung, recipient_kind, created_at)
       VALUES (?, ?, ?, ?, ?, ?);`,
      [dedupKey, chatId, cycleId, rung, recipientKind, now],
    );
    return res.changes > 0;
  }

  countCycleNotifications(chatId: string, cycleId: string): number {
    const row = this.db
      .query<{ c: number }, [string, string]>(
        'SELECT COUNT(*) AS c FROM conversation_sla_notifications WHERE chat_id = ? AND cycle_id = ?;',
      )
      .get(chatId, cycleId);
    return row?.c ?? 0;
  }

  /**
   * Lists every chat that is currently held/handed-off/assigned OR already has
   * an open SLA cycle so closures and breaches stay synchronized in one sweep.
   */
  listCandidateChats(limit = 500): SlaCandidateChat[] {
    const bounded = Math.max(1, Math.min(1000, Math.floor(limit)));
    const rows = this.db
      .query(
        `SELECT
           c.id,
           c.conversation_status,
           c.agent_mode,
           c.assignee,
           EXISTS(SELECT 1 FROM drafts d WHERE d.chat_id = c.id AND d.status = 'pending' AND d.hold IS NOT NULL) AS has_held_draft,
           (SELECT m.id FROM messages m WHERE m.chat_id = c.id AND m.is_from_me = 0 AND m.deleted_at IS NULL ORDER BY m.timestamp DESC, m.rowid DESC LIMIT 1) AS last_customer_id,
           (SELECT m.timestamp FROM messages m WHERE m.chat_id = c.id AND m.is_from_me = 0 AND m.deleted_at IS NULL ORDER BY m.timestamp DESC, m.rowid DESC LIMIT 1) AS last_customer_at,
           (SELECT m.timestamp FROM messages m WHERE m.chat_id = c.id AND m.is_from_me = 1 AND m.deleted_at IS NULL ORDER BY m.timestamp DESC, m.rowid DESC LIMIT 1) AS last_human_at
         FROM chats c
         LEFT JOIN conversation_sla_state s ON s.chat_id = c.id
         WHERE (
           (c.conversation_status != 'resolved' AND (
             c.conversation_status = 'pending'
             OR c.agent_mode = 'human'
             OR c.assignee IS NOT NULL
             OR EXISTS(SELECT 1 FROM drafts d WHERE d.chat_id = c.id AND d.status = 'pending' AND d.hold IS NOT NULL)
           ))
           OR (s.chat_id IS NOT NULL AND s.resolved_at IS NULL)
         )
         ORDER BY COALESCE(c.last_timestamp, 0) ASC
         LIMIT ?;`,
      )
      .all(bounded);
    return rows.map((raw) => {
      const row = sqliteRow(raw);
      const rawMode = row.agent_mode;
      const agentMode: AgentMode = rawMode === 'human' || rawMode === 'copilot' ? rawMode : 'autopilot';
      return {
        chatId: textColumn(row, 'id'),
        conversationStatus: parseConversationStatus(row.conversation_status) ?? 'open',
        agentMode,
        assignee: optionalText(row, 'assignee'),
        hasPendingHeldDraft: Number(row.has_held_draft ?? 0) === 1,
        lastCustomerMessageId: optionalText(row, 'last_customer_id'),
        lastCustomerMessageAt: optionalNumber(row, 'last_customer_at'),
        lastHumanReplyAt: optionalNumber(row, 'last_human_at'),
      };
    });
  }
}
