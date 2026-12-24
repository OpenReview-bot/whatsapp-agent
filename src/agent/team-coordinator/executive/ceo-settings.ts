import type { DraftOutcome } from '../../../domain/send-ledger';
import type { CeoPriority } from './ceo-priorities';
import { isRecord } from '../../../domain/sqlite-values';
import { parseMediationBrief, type MediationBrief } from './mediation-brief';
import {
  type CeoFollowUpThread,
  type DelegationContract,
  type ExecutiveTeamTaskLink,
  MAX_ROSTER_CONTEXT,
  type MediationDecision,
  type MediationDecisionRow,
  type MediationPeer,
  type TeamConflict,
  type TeamConflictStatus,
  type TeamRosterMember,
  clampHour,
  mapMediationDecision,
  mediationPeerKey,
  normalizePhoneDigits,
  parseDecisionOptions,
  parseStringArray,
  readBrief,
  readStoredContract,
} from './ceo-settings-records';
export {
  FOLLOW_UP_THREAD_STATES,
  MAX_CLAIM_AUTO_ACCEPT_HOURS,
  MAX_CLAIM_STALE_HOURS,
  MAX_MEDIATION_MIN_WAIT_MINUTES,
  MAX_ROSTER_CONTEXT,
  describeRosterMember,
  firstIntervalMinutes,
  normalizePhoneDigits,
  sanitizeDigestTimes,
  sanitizeNudgeIntervals,
} from './ceo-settings-records';
export type {
  CeoExecutiveSettings,
  CeoFollowUpThread,
  CompletionClaimRecord,
  CompletionSettlement,
  ContractAuditEntry,
  ContractEditResult,
  DelegationContract,
  ExecutiveExecutionMode,
  ExecutiveTeamTaskLink,
  FollowUpThreadState,
  MediationDecision,
  MediationPeer,
  ReplyRoutingRecord,
  TeamConflict,
  TeamConflictStatus,
  TeamRosterMember,
} from './ceo-settings-records';
import { CeoSettingsClaims } from './ceo-settings-claims';

export class CeoExecutiveSettingsStore extends CeoSettingsClaims {
  upsertRosterMember(input: {
    id?: string;
    name: string;
    role: string;
    phone: string;
    aliases?: string[];
    workStartHour?: number;
    workEndHour?: number;
    active?: boolean;
    /** Omitted keeps the saved context; an empty string clears it. */
    context?: string;
  }, now = Date.now()): TeamRosterMember {
    const digits = normalizePhoneDigits(input.phone);
    if (!digits) throw new Error('Invalid team member phone number');
    if (digits.startsWith('0')) throw new Error('Team member phone number needs its country code, for example +201xxxxxxxxx');
    const name = input.name.trim();
    const role = input.role.trim() || 'team';
    if (!name) throw new Error('Team member name is required');
    const chatId = `${digits}@s.whatsapp.net`;
    const id = input.id?.trim() || `member_${digits}`;
    const aliases = (input.aliases ?? []).map((a) => a.trim()).filter(Boolean);
    const workStart = clampHour(input.workStartHour, 9);
    const workEnd = clampHour(input.workEndHour, 21);
    const active = input.active ?? true;
    const context = input.context?.trim().slice(0, MAX_ROSTER_CONTEXT);

    // Editing a member by id may change their number: update that row in place, unless the
    // new number already belongs to someone else on the roster.
    const editing = input.id?.trim() ? this.getRosterMemberById(input.id.trim()) : undefined;
    if (editing) {
      const holder = this.getRosterMemberByChatId(chatId);
      if (holder && holder.id !== editing.id) throw new Error(`This number already belongs to ${holder.name} on the roster`);
      this.db.prepare(`
        UPDATE team_roster SET name = ?, role = ?, phone = ?, chat_id = ?, aliases_json = ?, work_start_hour = ?,
          work_end_hour = ?, active = ?, context = ?, updated_at = ?
        WHERE id = ?
      `).run(name, role, `+${digits}`, chatId, JSON.stringify(input.aliases ? aliases : editing.aliases),
        input.workStartHour === undefined ? editing.workStartHour : workStart,
        input.workEndHour === undefined ? editing.workEndHour : workEnd,
        active ? 1 : 0, context ?? editing.context, now, editing.id);
      const updated = this.getRosterMemberById(editing.id);
      if (!updated) throw new Error('Failed to save roster member');
      return updated;
    }

    const existingContext = this.getRosterMemberByChatId(chatId)?.context ?? '';
    this.db
      .prepare(`
        INSERT INTO team_roster (id, name, role, phone, chat_id, aliases_json, work_start_hour, work_end_hour, active, context, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(chat_id) DO UPDATE SET
          name = excluded.name,
          role = excluded.role,
          phone = excluded.phone,
          aliases_json = excluded.aliases_json,
          work_start_hour = excluded.work_start_hour,
          work_end_hour = excluded.work_end_hour,
          active = excluded.active,
          context = excluded.context,
          updated_at = excluded.updated_at
      `)
      .run(id, name, role, `+${digits}`, chatId, JSON.stringify(aliases), workStart, workEnd, active ? 1 : 0, context ?? existingContext, now);

    const saved = this.getRosterMemberByChatId(chatId);
    if (!saved) throw new Error('Failed to save roster member');
    return saved;
  }

  private mapRosterRow(row: unknown): TeamRosterMember | undefined {
    if (!isRecord(row) || typeof row.id !== 'string' || typeof row.name !== 'string' || typeof row.chat_id !== 'string') {
      return undefined;
    }
    return {
      id: row.id,
      name: row.name,
      role: typeof row.role === 'string' ? row.role : 'team',
      phone: typeof row.phone === 'string' ? row.phone : `+${row.chat_id.replace(/@.*/, '')}`,
      chatId: row.chat_id,
      aliases: parseStringArray(row.aliases_json, []),
      workStartHour: clampHour(row.work_start_hour, 9),
      workEndHour: clampHour(row.work_end_hour, 21),
      active: row.active !== 0,
      context: typeof row.context === 'string' ? row.context : '',
      updatedAt: typeof row.updated_at === 'number' ? row.updated_at : 0,
    };
  }

  getRosterMemberByChatId(chatId: string): TeamRosterMember | undefined {
    const row = this.db.query('SELECT * FROM team_roster WHERE chat_id = ?').get(chatId);
    return this.mapRosterRow(row);
  }

  listRoster(activeOnly = false): TeamRosterMember[] {
    const sql = activeOnly
      ? 'SELECT * FROM team_roster WHERE active = 1 ORDER BY name ASC'
      : 'SELECT * FROM team_roster ORDER BY name ASC';
    const rows = this.db.query(sql).all();
    const list: TeamRosterMember[] = [];
    for (const row of rows) {
      const mapped = this.mapRosterRow(row);
      if (mapped) list.push(mapped);
    }
    return list;
  }

  getRosterMemberById(id: string): TeamRosterMember | undefined {
    return this.mapRosterRow(this.db.query('SELECT * FROM team_roster WHERE id = ?').get(id));
  }

  deleteRosterMember(id: string): boolean {
    const res = this.db.query('DELETE FROM team_roster WHERE id = ?').run(id);
    return res.changes > 0;
  }

  resolveRosterMember(query: string): TeamRosterMember | undefined {
    const q = query.trim().toLowerCase();
    if (!q) return undefined;
    const digits = normalizePhoneDigits(q);
    const members = this.listRoster(true);
    if (digits) {
      const byPhone = members.find((m) => normalizePhoneDigits(m.phone) === digits);
      if (byPhone) return byPhone;
    }
    return members.find((m) =>
      m.name.toLowerCase() === q
      || m.role.toLowerCase() === q
      || m.aliases.some((a) => a.toLowerCase() === q)
      || m.name.toLowerCase().includes(q)
      || m.role.toLowerCase().includes(q)
    );
  }

  /**
   * #302: the CEO has seen this escalation. It leaves the digest's "needs your decision" list
   * without closing the task, so the employee follow-up itself is untouched.
   */
  acknowledgeFollowUpThread(idOrChatId: string, now = Date.now()): boolean {
    const existing = this.getFollowUpThread(idOrChatId);
    if (!existing || existing.status !== 'active' || existing.state !== 'escalated') return false;
    const result = this.db.prepare(
      `UPDATE ceo_followup_threads
       SET ceo_ack_at = ?, updated_at = ?
       WHERE id = ? AND status = 'active' AND state = 'escalated'`
    ).run(now, now, existing.id);
    return result.changes > 0;
  }

  /**
   * #302: the nudge loop's own query. It returns every active thread whose next look is due, with no
   * row cap, so older due work cannot be hidden behind newer rows. A thread waiting on its check-in
   * answer carries no next nudge and is included on purpose: its window still has to be evaluated.
   * #304 remainder: a thread whose contract deadline has passed is due at once, nudge schedule or not.
   */
  listDueFollowUps(now: number): CeoFollowUpThread[] {
    const rows = this.db.query(
      `SELECT * FROM ceo_followup_threads
       WHERE status = 'active' AND ((next_nudge_at IS NOT NULL AND next_nudge_at <= ?) OR check_in_sent_at IS NOT NULL
         OR (contract_due_at IS NOT NULL AND contract_due_at < ?))
       ORDER BY next_nudge_at IS NULL, next_nudge_at ASC, updated_at ASC`
    ).all(now, now);
    return rows.flatMap((row) => {
      const mapped = this.mapFollowUpRow(row);
      return mapped ? [mapped] : [];
    });
  }

  /**
   * #302: the digest's two lists. Completed work is limited to the window since the previous digest;
   * open work is everything still active and not yet acknowledged by the CEO.
   */
  listDigestWindow(sinceMs: number, untilMs: number): { completed: CeoFollowUpThread[]; open: CeoFollowUpThread[] } {
    const completedRows = this.db.query(
      `SELECT * FROM ceo_followup_threads
       WHERE status = 'completed' AND COALESCE(completed_at, updated_at) >= ? AND COALESCE(completed_at, updated_at) < ?
       ORDER BY COALESCE(completed_at, updated_at) DESC`
    ).all(sinceMs, untilMs);
    const openRows = this.db.query(
      `SELECT * FROM ceo_followup_threads
       WHERE status = 'active' AND ceo_ack_at IS NULL
       ORDER BY updated_at DESC`
    ).all();
    const mapped = (rows: unknown[]) => rows.flatMap((row) => {
      const value = this.mapFollowUpRow(row);
      return value ? [value] : [];
    });
    return { completed: mapped(completedRows), open: mapped(openRows) };
  }

  /** Approval mode: the follow-up a CEO command will start once its draft is sent. */
  savePendingCommand(input: {
    draftId: string; chatId: string; employeeName: string | null; taskSummary: string; ceoChatId: string;
    /** #304: the contract the command carries, recorded now so approval mode does not lose it. */
    contract?: DelegationContract;
  }, now = Date.now()): void {
    this.db
      .query('INSERT OR IGNORE INTO ceo_pending_commands (draft_id, chat_id, employee_name, task_summary, ceo_chat_id, created_at, contract_json) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(input.draftId, input.chatId, input.employeeName, input.taskSummary, input.ceoChatId, now,
        input.contract ? JSON.stringify(input.contract) : null);
  }

  hasPendingCommand(chatId: string): boolean {
    return this.db.query('SELECT 1 FROM ceo_pending_commands WHERE chat_id = ? LIMIT 1').get(chatId) !== null;
  }

  /**
   * Starts the follow-up of each command whose draft went out, timed from the command, and forgets
   * the commands whose draft never will. Each command starts once; returns the threads started now.
   */
  syncPendingCommands(outcomeOf: (draftId: string) => DraftOutcome, now = Date.now()): CeoFollowUpThread[] {
    const pending = this.db
      .query<{ draft_id: string; chat_id: string; employee_name: string | null; task_summary: string; ceo_chat_id: string; created_at: number; contract_json: string | null }, []>(
        'SELECT draft_id, chat_id, employee_name, task_summary, ceo_chat_id, created_at, contract_json FROM ceo_pending_commands ORDER BY created_at'
      )
      .all();
    const started: CeoFollowUpThread[] = [];
    for (const command of pending) {
      const outcome = outcomeOf(command.draft_id);
      if (outcome === 'waiting') continue;
      const rawContract = command.contract_json;
      const contract = outcome === 'sent' && rawContract !== null ? readStoredContract(rawContract) : null;
      if (outcome === 'sent' && rawContract !== null && !contract) continue;
      this.db.transaction(() => {
        const claimed = this.db.query('DELETE FROM ceo_pending_commands WHERE draft_id = ? AND contract_json IS ?')
          .run(command.draft_id, rawContract).changes === 1;
        if (!claimed || outcome === 'dropped') return;
        const thread = contract
          ? this.recordDirectDelegation({
            commandId: `pending:${command.draft_id}`, chatId: command.chat_id, employeeName: command.employee_name,
            taskSummary: command.task_summary, ceoChatId: command.ceo_chat_id, contract, startedAt: command.created_at,
          }, now)
          : this.upsertFollowUpThread({
            chatId: command.chat_id,
            employeeName: command.employee_name,
            taskSummary: command.task_summary,
            ceoChatId: command.ceo_chat_id,
            startedAt: command.created_at,
          }, now);
        if (thread) started.push(thread);
      }).immediate();
    }
    return started;
  }

  /** #307: the owner's priorities, most important first. */
  listPriorities(now = Date.now()): CeoPriority[] {
    return this.priorities.live(now);
  }

  /**
   * #307: replaces the owner's priorities in the order given. A task that pointed at a priority the
   * owner dropped becomes untagged rather than keeping a link to something that no longer exists.
   */
  replacePriorities(inputs: readonly { id?: string; title: string; endsAt?: number | null }[], now = Date.now()): CeoPriority[] {
    const applied = this.priorities.replace(inputs, now);
    this.db.query('UPDATE ceo_followup_threads SET priority_id = NULL WHERE priority_id IS NOT NULL AND priority_id NOT IN (SELECT id FROM ceo_priorities)').run();
    return applied;
  }

  /**
   * #307: the one priority a task serves, or null to untag it. The task's own timestamps are left
   * alone: tagging is the owner's filing, not news about the work, so it must not reorder by age.
   */
  setThreadPriority(idOrChatId: string, priorityId: string | null): CeoFollowUpThread | undefined {
    const existing = this.getFollowUpThread(idOrChatId);
    if (!existing) return undefined;
    if (priorityId !== null && !this.priorities.get(priorityId)) throw new Error('unknown_priority');
    this.db.query('UPDATE ceo_followup_threads SET priority_id = ? WHERE id = ?').run(priorityId, existing.id);
    return this.getFollowUpThread(existing.id);
  }

  /**
   * #260 slice 3: point a follow-up task at a Team Coordinator task, or clear the link with null.
   * The caller checks the ids against the main database first; the store only records them.
   * A completed task keeps its link as history but cannot gain a new one.
   */
  setTeamTaskLink(threadId: string, link: Omit<ExecutiveTeamTaskLink, 'linkedAt'> | null, now: number): CeoFollowUpThread | undefined {
    const existing = this.getFollowUpThread(threadId);
    if (!existing || existing.id !== threadId) return undefined;
    if (link === null) {
      this.db.query(`UPDATE ceo_followup_threads SET tc_project_id = NULL, tc_objective_id = NULL, tc_task_id = NULL,
        tc_linked_at = NULL WHERE id = ?`).run(existing.id);
      return this.getFollowUpThread(existing.id);
    }
    if (existing.status !== 'active') throw new Error('follow_up_not_active');
    if (![link.projectId, link.objectiveId, link.taskId].every(value => typeof value === 'string' && value.trim().length > 0)) {
      throw new TypeError('invalid_team_task_link');
    }
    // One linked active follow-up per chat, and one per task: checked and written together.
    this.db.transaction(() => {
      const clash = this.db.query(`SELECT 1 FROM ceo_followup_threads WHERE status = 'active' AND tc_task_id IS NOT NULL
        AND id <> ? AND (chat_id = ? OR tc_task_id = ?) LIMIT 1`).get(existing.id, existing.chatId, link.taskId);
      if (clash) throw new Error('team_link_conflict');
      this.db.query(`UPDATE ceo_followup_threads SET tc_project_id = ?, tc_objective_id = ?, tc_task_id = ?, tc_linked_at = ?
        WHERE id = ?`).run(link.projectId, link.objectiveId, link.taskId, now, existing.id);
    }).immediate();
    return this.getFollowUpThread(existing.id);
  }

  /**
   * #260 slice 3: the active follow-ups on a chat that are linked to a Team Coordinator task. The
   * link route allows one per chat; more than one means the caller must fail closed, never pick.
   */
  listActiveLinkedThreads(chatId: string): CeoFollowUpThread[] {
    return this.db.query(`SELECT * FROM ceo_followup_threads WHERE chat_id = ? AND status = 'active'
      AND tc_task_id IS NOT NULL ORDER BY id`).all(chatId).flatMap((row) => {
      const mapped = this.mapFollowUpRow(row);
      return mapped ? [mapped] : [];
    });
  }

  /** #260 slice 3: the active follow-up already linked to a Team Coordinator task, if any. */
  findActiveByTeamTask(taskId: string): CeoFollowUpThread | undefined {
    const row = this.db.query(`SELECT * FROM ceo_followup_threads WHERE tc_task_id = ? AND status = 'active' LIMIT 1`).get(taskId);
    return this.mapFollowUpRow(row);
  }

  listFollowUpThreadsForChat(chatId: string, status?: CeoFollowUpThread['status']): CeoFollowUpThread[] {
    const rows = status
      ? this.db.query('SELECT * FROM ceo_followup_threads WHERE chat_id = ? AND status = ? ORDER BY updated_at DESC').all(chatId, status)
      : this.db.query('SELECT * FROM ceo_followup_threads WHERE chat_id = ? ORDER BY updated_at DESC').all(chatId);
    return rows.flatMap((r) => {
      const mapped = this.mapFollowUpRow(r);
      return mapped ? [mapped] : [];
    });
  }

  listFollowUpChatIds(): string[] {
    return this.db.query<{ chat_id: string }, []>('SELECT DISTINCT chat_id FROM ceo_followup_threads').all().map((row) => row.chat_id);
  }

  pageFollowUps(status:'active'|'completed',offset:number,limit:number) {
    const total=this.db.query<{n:number},[string]>('SELECT COUNT(*) AS n FROM ceo_followup_threads WHERE status=?').get(status)?.n??0;
    const items=this.db.query('SELECT * FROM ceo_followup_threads WHERE status=? ORDER BY updated_at DESC, id ASC LIMIT ? OFFSET ?')
      .all(status,limit,offset).flatMap(row=>{const value=this.mapFollowUpRow(row);return value?[value]:[]});
    return {items,total,nextOffset:offset+limit<total?offset+limit:null};
  }

  pageOpenConflicts(offset:number,limit:number) {
    const total=this.db.query<{n:number},[]>("SELECT COUNT(*) AS n FROM team_conflicts WHERE status IN ('open','escalated_to_ceo')").get()?.n??0;
    const items=this.db.query("SELECT * FROM team_conflicts WHERE status IN ('open','escalated_to_ceo') ORDER BY updated_at DESC,id ASC LIMIT ? OFFSET ?")
      .all(limit,offset).flatMap(row=>{const value=this.mapConflictRow(row);return value?[value]:[]});
    return {items,total,nextOffset:offset+limit<total?offset+limit:null};
  }

  listFollowUpThreads(limit = 20, status?: CeoFollowUpThread['status']): CeoFollowUpThread[] {
    const rows = status
      ? this.db.query('SELECT * FROM ceo_followup_threads WHERE status = ? ORDER BY updated_at DESC LIMIT ?').all(status, limit)
      : this.db.query('SELECT * FROM ceo_followup_threads ORDER BY updated_at DESC LIMIT ?').all(limit);
    const threads: CeoFollowUpThread[] = [];
    for (const row of rows) {
      const mapped = this.mapFollowUpRow(row);
      if (mapped) threads.push(mapped);
    }
    return threads;
  }

  createConflict(input: {
    id?: string;
    threadChatId: string;
    peerChatId?: string | null;
    summary: string;
    status: TeamConflictStatus;
    options?: Array<{ key: 'A' | 'B'; label: string }>;
    resolution?: string | null;
  }, now = Date.now()): TeamConflict {
    const id = input.id?.trim() || `conflict_${crypto.randomUUID().slice(0, 8)}`;
    const options = input.options ?? [];
    this.db.prepare(`
      INSERT INTO team_conflicts (id, thread_chat_id, peer_chat_id, summary, status, options_json, resolution, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      input.threadChatId,
      input.peerChatId ?? null,
      input.summary,
      input.status,
      JSON.stringify(options),
      input.resolution ?? null,
      now,
      now
    );
    const saved = this.getConflict(id);
    if (!saved) throw new Error('Failed to create conflict');
    return saved;
  }

  private mapConflictRow(row: unknown): TeamConflict | undefined {
    if (!isRecord(row) || typeof row.id !== 'string' || typeof row.thread_chat_id !== 'string' || typeof row.summary !== 'string') {
      return undefined;
    }
    const status: TeamConflictStatus = row.status === 'auto_resolved' || row.status === 'escalated_to_ceo' || row.status === 'resolved'
      ? row.status
      : 'open';
    return {
      id: row.id,
      threadChatId: row.thread_chat_id,
      peerChatId: typeof row.peer_chat_id === 'string' ? row.peer_chat_id : null,
      summary: row.summary,
      status,
      options: parseDecisionOptions(row.options_json),
      resolution: typeof row.resolution === 'string' ? row.resolution : null,
      createdAt: typeof row.created_at === 'number' ? row.created_at : 0,
      updatedAt: typeof row.updated_at === 'number' ? row.updated_at : 0,
    };
  }

  /** #295: records a "when" decision once per employee message; a repeat of the same message keeps the first. */
  recordMediationDecision(input: {
    threadChatId: string;
    peer: MediationPeer;
    sourceMessageId: string;
    /** The employee message the wait started from; a resumed run names it too. */
    originMessageId?: string;
    /** When the minimum wait started counting; defaults to now. */
    clockStart?: number;
    decision: MediationDecision['decision'];
    reason: string;
    waitUntil: number | null;
    conflictId: string | null;
  }, now = Date.now()): void {
    this.db.query(`
      INSERT OR IGNORE INTO team_mediation_decisions (thread_chat_id, peer_chat_id, peer_name, peer_key,
        source_message_id, origin_message_id, decision, reason, wait_until, conflict_id, clock_start, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(input.threadChatId, input.peer.chatId, input.peer.name, mediationPeerKey(input.peer), input.sourceMessageId,
      input.originMessageId ?? input.sourceMessageId, input.decision, input.reason, input.waitUntil, input.conflictId,
      input.clockStart ?? now, now);
    // Closed decisions are kept 30 days, for the record of how a wait was handled.
    this.db.query('DELETE FROM team_mediation_decisions WHERE closed_at IS NOT NULL AND closed_at < ?').run(now - 30 * 24 * 60 * 60_000);
  }

  /** #295: true once the colleague has been asked privately since this task started. */
  peerAskedSince(threadChatId: string, since: number): boolean {
    return this.db
      .query("SELECT 1 FROM team_mediation_decisions WHERE thread_chat_id = ? AND reason = 'peer_asked' AND created_at >= ? LIMIT 1")
      .get(threadChatId, since) !== null;
  }

  getMediationDecision(threadChatId: string, sourceMessageId: string): MediationDecision | undefined {
    const row = this.db.query<MediationDecisionRow, [string, string]>(
      'SELECT * FROM team_mediation_decisions WHERE thread_chat_id = ? AND source_message_id = ?'
    ).get(threadChatId, sourceMessageId);
    return row ? mapMediationDecision(row) : undefined;
  }

  /** #295: the decisions on one employee's reported waits, oldest first. */
  listMediationDecisions(threadChatId: string, limit = 50): MediationDecision[] {
    return this.db.query<MediationDecisionRow, [string, number]>(
      'SELECT * FROM team_mediation_decisions WHERE thread_chat_id = ? ORDER BY id ASC LIMIT ?'
    ).all(threadChatId, limit).map(mapMediationDecision);
  }

  /**
   * #295: the latest open wait of this employee on this colleague since `since` (the start of the
   * current task), which carries the minimum-wait clock forward; undefined on a first report.
   */
  openMediationWait(threadChatId: string, peer: MediationPeer, since: number): MediationDecision | undefined {
    const row = this.db.query<MediationDecisionRow, [string, string, number]>(`
      SELECT * FROM team_mediation_decisions
      WHERE thread_chat_id = ? AND peer_key = ? AND decision = 'wait' AND closed_at IS NULL AND created_at >= ?
      ORDER BY id DESC LIMIT 1
    `).get(threadChatId, mediationPeerKey(peer), since);
    return row ? mapMediationDecision(row) : undefined;
  }

  /** #295: moves a wait's due time, after a run that failed before deciding. */
  deferMediationWait(id: number, until: number): void {
    this.db.query('UPDATE team_mediation_decisions SET wait_until = ? WHERE id = ? AND closed_at IS NULL').run(until, id);
  }

  /** #295: ends one wait, by its row. */
  closeMediationWait(id: number, now: number): void {
    this.db.query('UPDATE team_mediation_decisions SET closed_at = ? WHERE id = ? AND closed_at IS NULL').run(now, id);
  }

  /** #295: ends an employee's open waits on everyone but this colleague. */
  closeOtherMediationWaits(threadChatId: string, peer: MediationPeer, now: number): void {
    this.db.query('UPDATE team_mediation_decisions SET closed_at = ? WHERE thread_chat_id = ? AND peer_key <> ? AND closed_at IS NULL')
      .run(now, threadChatId, mediationPeerKey(peer));
  }

  /** #295: open waits whose time has passed and that no later decision on the same wait replaced. */
  listDueMediationWaits(now: number, limit = 20): MediationDecision[] {
    return this.db.query<MediationDecisionRow, [number, number]>(`
      SELECT * FROM team_mediation_decisions AS d
      WHERE d.decision = 'wait' AND d.closed_at IS NULL AND d.wait_until <= ?
        AND NOT EXISTS (SELECT 1 FROM team_mediation_decisions AS later
          WHERE later.thread_chat_id = d.thread_chat_id AND later.peer_key = d.peer_key AND later.id > d.id)
      ORDER BY d.wait_until ASC, d.id ASC LIMIT ?
    `).all(now, limit).map(mapMediationDecision);
  }

  /** Internal assistant note, deliberately omitted from generic conflict/dashboard/MCP projections. */
  getConflictBrief(id: string): MediationBrief | null {
    const row = this.db.query<{ brief_json: string | null }, [string]>(
      "SELECT brief_json FROM team_conflicts WHERE id=? AND brief_stage='advisory'"
    ).get(id);
    return readBrief(row?.brief_json);
  }

  /** First valid advisory note wins; it cannot change a conflict decision or its update time. */
  setConflictBrief(id: string, input: MediationBrief): MediationBrief | null {
    const brief = parseMediationBrief(input);
    if (!brief) return null;
    this.db.query("UPDATE team_conflicts SET brief_json=?, brief_stage='advisory' WHERE id=? AND status='escalated_to_ceo' AND brief_json IS NULL")
      .run(JSON.stringify(brief), id);
    return this.getConflictBrief(id);
  }

  getConflict(id: string): TeamConflict | undefined {
    const row = this.db.query('SELECT * FROM team_conflicts WHERE id = ?').get(id);
    return this.mapConflictRow(row);
  }

  listConflicts(limit = 20): TeamConflict[] {
    const rows = this.db.query('SELECT * FROM team_conflicts ORDER BY updated_at DESC LIMIT ?').all(limit);
    const list: TeamConflict[] = [];
    for (const row of rows) {
      const mapped = this.mapConflictRow(row);
      if (mapped) list.push(mapped);
    }
    return list;
  }

  resolveConflict(id: string, status: TeamConflictStatus, resolution: string, now = Date.now()): TeamConflict | undefined {
    this.db.prepare('UPDATE team_conflicts SET status = ?, resolution = ?, updated_at = ? WHERE id = ?')
      .run(status, resolution, now, id);
    return this.getConflict(id);
  }

  close(): void {
    this.db.close();
  }
}
