import type { Database } from 'bun:sqlite';
import { addColumnIfMissing, migrateOwnedDatabase } from '../../../persistence/sqlite/migrations';
import { CEO_PRIORITIES_SCHEMA } from './ceo-priorities';
import { CEO_REMINDERS_SCHEMA } from './ceo-reminders';
import { OWNER_PREFERENCES_SCHEMA } from './owner-preferences';

/**
 * Schema and migrations of the executive database (split out of ceo-settings.ts for #270).
 * CeoExecutiveSettingsStore runs them once when it opens the database.
 */

/**
 * #295: each "when" decision the mediator takes on a reported wait, and the owner's minimum wait.
 * A decision to step in names the conflict it opened. A wait is closed once the mediator steps in on
 * it or the employee reports anything else, and a colleague off the roster is known by the name given.
 */
const MEDIATION_TIMING_SCHEMA = `
  ALTER TABLE ceo_executive_settings ADD COLUMN mediation_min_wait_minutes INTEGER NOT NULL DEFAULT 0;
  CREATE TABLE IF NOT EXISTS team_mediation_decisions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    thread_chat_id TEXT NOT NULL,
    peer_chat_id TEXT,
    peer_name TEXT NOT NULL,
    peer_key TEXT NOT NULL,
    source_message_id TEXT NOT NULL,
    origin_message_id TEXT NOT NULL,
    decision TEXT NOT NULL CHECK (decision IN ('intervene_now', 'wait')),
    reason TEXT NOT NULL,
    wait_until INTEGER,
    conflict_id TEXT REFERENCES team_conflicts(id),
    clock_start INTEGER NOT NULL,
    closed_at INTEGER,
    created_at INTEGER NOT NULL,
    UNIQUE (thread_chat_id, source_message_id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_team_mediation_decisions_peer ON team_mediation_decisions(thread_chat_id, peer_key, id);
  CREATE INDEX IF NOT EXISTS idx_team_mediation_decisions_due ON team_mediation_decisions(wait_until) WHERE decision = 'wait' AND closed_at IS NULL;
`;
/** #306: the employee-reply routing log and the owner's notify policy. */
const REPLY_ROUTING_SCHEMA = `
  ALTER TABLE ceo_executive_settings ADD COLUMN notify_policy TEXT;
  CREATE TABLE IF NOT EXISTS ceo_reply_routing (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id TEXT NOT NULL,
    task_key TEXT NOT NULL,
    message_id TEXT NOT NULL,
    routing TEXT NOT NULL CHECK (routing IN ('ignore', 'digest', 'notify', 'decide')),
    reason TEXT NOT NULL,
    messaged_ceo INTEGER NOT NULL DEFAULT 0,
    summary TEXT,
    created_at INTEGER NOT NULL,
    UNIQUE (chat_id, message_id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_ceo_reply_routing_task ON ceo_reply_routing(chat_id, task_key, id);
  CREATE INDEX IF NOT EXISTS idx_ceo_reply_routing_created ON ceo_reply_routing(created_at);
`;

/** Brings the executive database to the latest schema version. */
export function migrateCeoExecutiveDatabase(database: Database): void {
  migrateOwnedDatabase(database, 'executive', [
    { version: 1, name: 'baseline', up: () => createBaselineSchema(database) },
    { version: 2, name: 'reply_routing', up: (db) => db.exec(REPLY_ROUTING_SCHEMA) },
    { version: 3, name: 'mediation_timing', up: (db) => db.exec(MEDIATION_TIMING_SCHEMA) },
    { version: 4, name: 'owner_preferences', up: (db) => db.exec(OWNER_PREFERENCES_SCHEMA) },
    { version: 5, name: 'stable_task_identity', up: (db) => migrateToStableTaskIdentity(db) },
    { version: 6, name: 'ceo_reminders', up: (db) => db.exec(CEO_REMINDERS_SCHEMA) },
    { version: 7, name: 'roster_context', up: (db) => addRosterContext(db) },
    { version: 8, name: 'digest_window', up: (db) => addDigestWindowColumns(db) },
    // #289 landed after the digest window, so its table takes the next version rather than
    // reusing 8: an install that already ran 8 must still get this one.
    { version: 9, name: 'followup_dispositions', up: (db) => addFollowUpDispositions(db) },
    { version: 10, name: 'completion_claim_reference', up: (db) => {
      addColumnIfMissing(db, 'ceo_followup_threads', 'completion_claim_ref', 'completion_claim_ref TEXT');
      db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_ceo_completion_claim ON ceo_followup_threads(completion_claim_ref) WHERE completion_claim_ref IS NOT NULL');
    } },
    // #304: a delegated task carries an explicit contract. Every column is nullable, so a thread
    // created before this migration keeps exactly today's behaviour. Numbered above #305's
    // completion_claim_reference (10) because that one is already on main.
    { version: 11, name: 'delegation_contract', up: (db) => addDelegationContractColumns(db) },
    // #295: a mediation records the structured brief it reasoned from, so a proposal can be
    // reviewed part by part. Nullable: a conflict opened before this has no brief and reads as before.
    { version: 12, name: 'mediation_brief', up: (db) => addMediationBriefColumns(db) },
    // #304: a command waiting for its draft to be approved carries its contract, so a follow-up
    // started later in approval mode keeps what the CEO asked for. Nullable: old rows are unchanged.
    { version: 13, name: 'pending_command_contract', up: (db) => addPendingCommandContractColumn(db) },
    // #304: a claim records the contract revision it answered, so an approval cannot settle a
    // claim the CEO has since rewritten. Nullable: a thread without a contract has no revision.
    // Numbered 14 because the pending-command contract took 13 on main.
    { version: 14, name: 'completion_claim_revision', up: (db) => addCompletionClaimRevisionColumn(db) },
    // #307: the CEO's short priorities list, and the one priority a task can serve. Nullable: a
    // task created before this is untagged and ranks exactly as it does today.
    { version: 15, name: 'ceo_priorities', up: (db) => addCeoPriorities(db) },
    // #295: the mediator asks the colleague before escalating. On for existing installs, because
    // that is the behaviour the issue asks for; the column exists so the owner can turn it off.
    { version: 16, name: 'mediation_ask_peer', up: (db) => {
      addColumnIfMissing(db, 'ceo_executive_settings', 'mediation_ask_peer', 'mediation_ask_peer INTEGER NOT NULL DEFAULT 1');
    } },
    // #305 remainder: the completion_claims audit table and the owner's auto-accept / stale-claim
    // settings. Auto-accept stays off (NULL) until the owner sets it; a claim already waiting
    // when this lands gets its audit row from the thread's live reference.
    { version: 17, name: 'completion_claims_audit', up: (db) => addCompletionClaimsAudit(db) },
    // #304 remainder: contract edits are audited, and the thread records which revision the
    // employee was last briefed on so an edit owes exactly one update briefing (AC4).
    // Numbered 18 because #305's completion_claims audit took 17 on main.
    { version: 18, name: 'contract_audit_and_briefing', up: (db) => addContractAuditAndBriefing(db) },
    // #260 slice 3: a follow-up task can point at the Team Coordinator project task it serves.
    // The ids reference the main database's tc_* rows; nothing is copied between stores.
    { version: 19, name: 'team_task_link', up: (db) => {
      addColumnIfMissing(db, 'ceo_followup_threads', 'tc_project_id', 'tc_project_id TEXT');
      addColumnIfMissing(db, 'ceo_followup_threads', 'tc_objective_id', 'tc_objective_id TEXT');
      addColumnIfMissing(db, 'ceo_followup_threads', 'tc_task_id', 'tc_task_id TEXT');
      addColumnIfMissing(db, 'ceo_followup_threads', 'tc_linked_at', 'tc_linked_at INTEGER');
    } },
  ]);
}

/** A database that never held a roster gets the table here, with the column already in it. */
function addRosterContext(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS team_roster (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      role TEXT NOT NULL,
      phone TEXT NOT NULL,
      chat_id TEXT NOT NULL UNIQUE,
      aliases_json TEXT NOT NULL DEFAULT '[]',
      work_start_hour INTEGER NOT NULL DEFAULT 9,
      work_end_hour INTEGER NOT NULL DEFAULT 21,
      active INTEGER NOT NULL DEFAULT 1,
      updated_at INTEGER NOT NULL
    ) STRICT;
  `);
  addColumnIfMissing(db, 'team_roster', 'context', "context TEXT NOT NULL DEFAULT ''");
}

/** #302: a digest needs a window to report against, and an escalation needs a way to leave the list. */
function addDigestWindowColumns(db: Database): void {
  addColumnIfMissing(db, 'ceo_executive_settings', 'last_digest_at', 'last_digest_at INTEGER');
  addColumnIfMissing(db, 'ceo_followup_threads', 'completed_at', 'completed_at INTEGER');
  addColumnIfMissing(db, 'ceo_followup_threads', 'ceo_ack_at', 'ceo_ack_at INTEGER');
}

/** #307: the owner's priorities, and the link from a task to the one it serves. */
function addCeoPriorities(db: Database): void {
  db.exec(CEO_PRIORITIES_SCHEMA);
  addColumnIfMissing(db, 'ceo_followup_threads', 'priority_id', 'priority_id TEXT');
}

/** #304: the contract a delegated task carries, as nullable columns so old rows are unchanged. */
function addDelegationContractColumns(db: Database): void {
  addColumnIfMissing(db, 'ceo_followup_threads', 'contract_deliverable', 'contract_deliverable TEXT');
  addColumnIfMissing(db, 'ceo_followup_threads', 'contract_done_when', 'contract_done_when TEXT');
  addColumnIfMissing(db, 'ceo_followup_threads', 'contract_due_at', 'contract_due_at INTEGER');
  addColumnIfMissing(db, 'ceo_followup_threads', 'contract_authority', 'contract_authority TEXT');
  addColumnIfMissing(db, 'ceo_followup_threads', 'contract_scope_notes', 'contract_scope_notes TEXT');
  addColumnIfMissing(db, 'ceo_followup_threads', 'contract_checkin_minutes', 'contract_checkin_minutes INTEGER');
  addColumnIfMissing(db, 'ceo_followup_threads', 'contract_verifier', 'contract_verifier TEXT');
  addColumnIfMissing(db, 'ceo_followup_threads', 'contract_criticality', 'contract_criticality TEXT');
  addColumnIfMissing(db, 'ceo_followup_threads', 'contract_revision', 'contract_revision INTEGER');
}

/** #304: the contract travels with a command that waits for approval. */
function addPendingCommandContractColumn(db: Database): void {
  const table = db.query<{ name: string }, []>('PRAGMA table_info(ceo_pending_commands)').all();
  if (table.length === 0) return;
  addColumnIfMissing(db, 'ceo_pending_commands', 'contract_json', 'contract_json TEXT');
}

/** #304: the contract revision a completion claim answered. */
function addCompletionClaimRevisionColumn(db: Database): void {
  addColumnIfMissing(db, 'ceo_followup_threads', 'completion_claim_revision', 'completion_claim_revision INTEGER');
}

/** #304 remainder: the contract audit trail, and the last revision the employee was briefed on. */
function addContractAuditAndBriefing(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ceo_contract_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_id TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      task_key TEXT NOT NULL,
      revision INTEGER NOT NULL,
      previous_revision INTEGER NOT NULL,
      actor TEXT NOT NULL CHECK (actor IN ('capture', 'panel')),
      changed_fields TEXT NOT NULL,
      contract_json TEXT NOT NULL,
      created_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS idx_ceo_contract_audit_thread ON ceo_contract_audit(thread_id, id DESC);
  `);
  addColumnIfMissing(db, 'ceo_followup_threads', 'contract_briefed_revision', 'contract_briefed_revision INTEGER');
  // Approval mode: the briefing draft raised for a revision. The revision counts as briefed only
  // once that draft is actually sent; a rejected draft leaves it unbriefed and is not re-raised.
  addColumnIfMissing(db, 'ceo_followup_threads', 'contract_briefing_draft_id', 'contract_briefing_draft_id TEXT');
  addColumnIfMissing(db, 'ceo_followup_threads', 'contract_briefing_draft_revision', 'contract_briefing_draft_revision INTEGER');
}

/** #295: the structured brief behind a mediation, as nullable columns so old rows are unchanged. */
function addMediationBriefColumns(db: Database): void {
  // A database that never held a conflict gets the table from the baseline; only add the columns
  // when the table is there, so a legacy schema from before conflicts existed still upgrades.
  const table = db.query<{ name: string }, []>('PRAGMA table_info(team_conflicts)').all();
  if (table.length === 0) return;
  addColumnIfMissing(db, 'team_conflicts', 'brief_json', 'brief_json TEXT');
  addColumnIfMissing(db, 'team_conflicts', 'brief_stage', 'brief_stage TEXT');
}

/** #305 remainder: the claim audit table, its settings, and a backfill for claims already waiting. */
function addCompletionClaimsAudit(db: Database): void {
  addColumnIfMissing(db, 'ceo_executive_settings', 'claim_auto_accept_hours', 'claim_auto_accept_hours INTEGER');
  addColumnIfMissing(db, 'ceo_executive_settings', 'claim_stale_remind_hours', 'claim_stale_remind_hours INTEGER NOT NULL DEFAULT 24');
  addColumnIfMissing(db, 'ceo_executive_settings', 'claim_stale_escalate_hours', 'claim_stale_escalate_hours INTEGER NOT NULL DEFAULT 72');
  addColumnIfMissing(db, 'ceo_executive_settings', 'claim_stale_park_hours', 'claim_stale_park_hours INTEGER NOT NULL DEFAULT 168');
  db.exec(`
    CREATE TABLE IF NOT EXISTS ceo_completion_claims (
      ref TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      task_key TEXT NOT NULL,
      message_id TEXT NOT NULL,
      evidence_json TEXT NOT NULL DEFAULT '{"files":[],"links":[],"messagesSinceStart":0}',
      contract_revision INTEGER,
      criticality TEXT NOT NULL DEFAULT 'normal' CHECK (criticality IN ('low', 'normal', 'high')),
      claimed_at INTEGER NOT NULL,
      decision TEXT NOT NULL DEFAULT 'pending' CHECK (decision IN ('pending', 'approved', 'rejected', 'auto_accepted', 'superseded', 'expired_parked')),
      verified_by TEXT,
      verified_at INTEGER,
      reason TEXT,
      stale_stage TEXT NOT NULL DEFAULT 'none' CHECK (stale_stage IN ('none', 'reminded', 'escalated', 'parked')),
      stale_stage_at INTEGER,
      remainder_of_ref TEXT,
      superseded_by_progress INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    CREATE INDEX IF NOT EXISTS idx_ceo_completion_claims_thread ON ceo_completion_claims(thread_id, claimed_at);
    CREATE INDEX IF NOT EXISTS idx_ceo_completion_claims_open ON ceo_completion_claims(decision, claimed_at) WHERE decision = 'pending';
  `);
  const threadsTable = db.query<{ name: string }, []>('PRAGMA table_info(ceo_followup_threads)').all();
  if (threadsTable.length === 0) return;
  db.exec(`
    INSERT OR IGNORE INTO ceo_completion_claims (ref, thread_id, chat_id, task_key, message_id, contract_revision, criticality, claimed_at)
    SELECT completion_claim_ref, id, chat_id, task_key, 'legacy', completion_claim_revision,
           CASE WHEN contract_criticality IN ('low', 'high') THEN contract_criticality ELSE 'normal' END,
           updated_at
    FROM ceo_followup_threads
    WHERE completion_claim_ref IS NOT NULL AND state = 'awaiting_verification' AND status = 'active';
  `);
}

/** #289: every due nudge records the one decision taken, so the CEO can see why one never arrived. */
function addFollowUpDispositions(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS followup_dispositions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_id TEXT NOT NULL,
      due_at INTEGER NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('send', 'wait', 'revise', 'withdraw')),
      reason TEXT NOT NULL,
      until_at INTEGER,
      decided_at INTEGER NOT NULL,
      UNIQUE(thread_id, due_at)
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_followup_dispositions_thread_due ON followup_dispositions(thread_id, due_at);
    CREATE INDEX IF NOT EXISTS idx_followup_dispositions_thread ON followup_dispositions(thread_id, decided_at DESC);
  `);
}

function migrateToStableTaskIdentity(db: Database): void {
  addColumnIfMissing(db, 'ceo_executive_settings', 'time_zone', 'time_zone TEXT');
  addColumnIfMissing(db, 'ceo_executive_settings', 'message_locale', 'message_locale TEXT');
  addColumnIfMissing(db, 'ceo_executive_settings', 'message_templates_json', 'message_templates_json TEXT');
  addColumnIfMissing(db, 'ceo_executive_settings', 'notify_policy', 'notify_policy TEXT');
  addColumnIfMissing(db, 'ceo_executive_settings', 'mediation_min_wait_minutes', 'mediation_min_wait_minutes INTEGER');

  const tableInfo = db.query<{ name: string; pk: number }, []>('PRAGMA table_info(ceo_followup_threads)').all();
  const idCol = tableInfo.find((c) => c.name === 'id');
  if (idCol && idCol.pk === 1) {
    return;
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS ceo_followup_threads_v5 (
      id TEXT PRIMARY KEY,
      chat_id TEXT NOT NULL,
      task_key TEXT NOT NULL UNIQUE,
      employee_name TEXT,
      task_summary TEXT NOT NULL,
      ceo_chat_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'completed')),
      state TEXT NOT NULL DEFAULT 'pending',
      eta_at INTEGER,
      nudge_count INTEGER NOT NULL DEFAULT 0,
      next_nudge_at INTEGER,
      snoozed_until INTEGER,
      blocker_reason TEXT,
      waiting_on_member_id TEXT,
      last_employee_reply_at INTEGER,
      check_in_sent_at INTEGER,
      missed_commitments INTEGER NOT NULL DEFAULT 0,
      delivery_failure_count INTEGER NOT NULL DEFAULT 0,
      last_delivery_error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;
  `);

  const oldRows = db.query<Record<string, unknown>, []>('SELECT * FROM ceo_followup_threads').all();
  const insertStmt = db.prepare(`
    INSERT OR IGNORE INTO ceo_followup_threads_v5 (
      id, chat_id, task_key, employee_name, task_summary, ceo_chat_id, status, state,
      eta_at, nudge_count, next_nudge_at, snoozed_until, blocker_reason, waiting_on_member_id,
      last_employee_reply_at, check_in_sent_at, missed_commitments, delivery_failure_count,
      last_delivery_error, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  for (const row of oldRows) {
    const chatId = typeof row.chat_id === 'string' ? row.chat_id : '';
    const createdAt = typeof row.created_at === 'number' ? row.created_at : Date.now();
    const rawTaskKey = typeof row.task_key === 'string' && row.task_key ? row.task_key : `legacy-${chatId}-${createdAt}`;
    const rawId = typeof row.id === 'string' && row.id ? row.id : rawTaskKey;
    insertStmt.run(
      rawId,
      chatId,
      rawTaskKey,
      typeof row.employee_name === 'string' ? row.employee_name : null,
      typeof row.task_summary === 'string' ? row.task_summary : '',
      typeof row.ceo_chat_id === 'string' ? row.ceo_chat_id : '',
      row.status === 'completed' ? 'completed' : 'active',
      typeof row.state === 'string' ? row.state : 'pending',
      typeof row.eta_at === 'number' ? row.eta_at : null,
      typeof row.nudge_count === 'number' ? row.nudge_count : 0,
      typeof row.next_nudge_at === 'number' ? row.next_nudge_at : null,
      typeof row.snoozed_until === 'number' ? row.snoozed_until : null,
      typeof row.blocker_reason === 'string' ? row.blocker_reason : null,
      typeof row.waiting_on_member_id === 'string' ? row.waiting_on_member_id : null,
      typeof row.last_employee_reply_at === 'number' ? row.last_employee_reply_at : null,
      typeof row.check_in_sent_at === 'number' ? row.check_in_sent_at : null,
      typeof row.missed_commitments === 'number' ? row.missed_commitments : 0,
      typeof row.delivery_failure_count === 'number' ? row.delivery_failure_count : 0,
      typeof row.last_delivery_error === 'string' ? row.last_delivery_error : null,
      createdAt,
      typeof row.updated_at === 'number' ? row.updated_at : createdAt
    );
  }

  db.exec(`
    DROP TABLE ceo_followup_threads;
    ALTER TABLE ceo_followup_threads_v5 RENAME TO ceo_followup_threads;
    CREATE INDEX IF NOT EXISTS idx_ceo_followup_threads_chat ON ceo_followup_threads(chat_id, status);
    CREATE INDEX IF NOT EXISTS idx_ceo_followup_threads_updated ON ceo_followup_threads(updated_at DESC);
  `);
}

/** The schema as releases up to 1.9 created it; safe to run on any of their databases. */
function createBaselineSchema(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ceo_executive_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      ceo_phone TEXT,
      execution_mode TEXT NOT NULL DEFAULT 'approval' CHECK (execution_mode IN ('approval', 'direct')),
      auto_follow_up_enabled INTEGER NOT NULL DEFAULT 0,
      quiet_start_hour INTEGER NOT NULL DEFAULT 21,
      quiet_end_hour INTEGER NOT NULL DEFAULT 9,
      nudge_intervals_json TEXT NOT NULL DEFAULT '[180,360,60]',
      digest_times_json TEXT NOT NULL DEFAULT '["10:00","18:00"]',
      last_digest_slot TEXT,
      updated_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS ceo_pending_commands (
      draft_id TEXT PRIMARY KEY,
      chat_id TEXT NOT NULL,
      employee_name TEXT,
      task_summary TEXT NOT NULL,
      ceo_chat_id TEXT NOT NULL,
      created_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS idx_ceo_pending_commands_chat ON ceo_pending_commands(chat_id);
    CREATE TABLE IF NOT EXISTS ceo_followup_threads (
      chat_id TEXT PRIMARY KEY,
      employee_name TEXT,
      task_summary TEXT NOT NULL,
      ceo_chat_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'completed')),
      state TEXT NOT NULL DEFAULT 'pending',
      eta_at INTEGER,
      nudge_count INTEGER NOT NULL DEFAULT 0,
      next_nudge_at INTEGER,
      snoozed_until INTEGER,
      blocker_reason TEXT,
      waiting_on_member_id TEXT,
      last_employee_reply_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS team_roster (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      role TEXT NOT NULL,
      phone TEXT NOT NULL,
      chat_id TEXT NOT NULL UNIQUE,
      aliases_json TEXT NOT NULL DEFAULT '[]',
      work_start_hour INTEGER NOT NULL DEFAULT 9,
      work_end_hour INTEGER NOT NULL DEFAULT 21,
      active INTEGER NOT NULL DEFAULT 1,
      updated_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS team_conflicts (
      id TEXT PRIMARY KEY,
      thread_chat_id TEXT NOT NULL,
      peer_chat_id TEXT,
      summary TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'auto_resolved', 'escalated_to_ceo', 'resolved')),
      options_json TEXT NOT NULL DEFAULT '[]',
      resolution TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;
  `);
  const addIfMissing = (table: string, column: string, ddl: string) => addColumnIfMissing(db, table, column, ddl);
  addIfMissing('ceo_executive_settings', 'auto_follow_up_enabled', 'auto_follow_up_enabled INTEGER NOT NULL DEFAULT 0');
  addIfMissing('ceo_executive_settings', 'quiet_start_hour', 'quiet_start_hour INTEGER NOT NULL DEFAULT 21');
  addIfMissing('ceo_executive_settings', 'quiet_end_hour', 'quiet_end_hour INTEGER NOT NULL DEFAULT 9');
  addIfMissing('ceo_executive_settings', 'nudge_intervals_json', `nudge_intervals_json TEXT NOT NULL DEFAULT '[180,360,60]'`);
  addIfMissing('ceo_executive_settings', 'digest_times_json', `digest_times_json TEXT NOT NULL DEFAULT '["10:00","18:00"]'`);
  addIfMissing('ceo_executive_settings', 'last_digest_slot', 'last_digest_slot TEXT');
  addIfMissing('ceo_executive_settings', 'time_zone', 'time_zone TEXT');
  addIfMissing('ceo_executive_settings', 'message_locale', 'message_locale TEXT');
  addIfMissing('ceo_executive_settings', 'message_templates_json', 'message_templates_json TEXT');

  addIfMissing('ceo_followup_threads', 'state', `state TEXT NOT NULL DEFAULT 'pending'`);
  addIfMissing('ceo_followup_threads', 'eta_at', 'eta_at INTEGER');
  addIfMissing('ceo_followup_threads', 'nudge_count', 'nudge_count INTEGER NOT NULL DEFAULT 0');
  addIfMissing('ceo_followup_threads', 'next_nudge_at', 'next_nudge_at INTEGER');
  addIfMissing('ceo_followup_threads', 'snoozed_until', 'snoozed_until INTEGER');
  addIfMissing('ceo_followup_threads', 'blocker_reason', 'blocker_reason TEXT');
  addIfMissing('ceo_followup_threads', 'check_in_sent_at', 'check_in_sent_at INTEGER');
  addIfMissing('ceo_followup_threads', 'missed_commitments', 'missed_commitments INTEGER NOT NULL DEFAULT 0');
  addIfMissing('ceo_followup_threads', 'waiting_on_member_id', 'waiting_on_member_id TEXT');
  addIfMissing('ceo_followup_threads', 'last_employee_reply_at', 'last_employee_reply_at INTEGER');
  addIfMissing('ceo_followup_threads', 'delivery_failure_count', 'delivery_failure_count INTEGER NOT NULL DEFAULT 0');
  addIfMissing('ceo_followup_threads', 'last_delivery_error', 'last_delivery_error TEXT');
  addIfMissing('ceo_followup_threads', 'task_key', 'task_key TEXT');
}
