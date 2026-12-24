import type { DraftOutcome } from '../../../domain/send-ledger';
import { isRecord } from '../../../domain/sqlite-values';
import {
  applyContractPolicy,
  changedContractFields,
  validateDelegationContract,
} from './contract-policy';
import {
  type CeoFollowUpThread,
  type ContractAuditEntry,
  type ContractEditResult,
  type DelegationContract,
  type FollowUpThreadState,
  type ReplyRoutingRecord,
  firstIntervalMinutes,
  readStoredContract,
} from './ceo-settings-records';
import { CeoSettingsCore } from './ceo-settings-core';

/** Follow-up thread state, direct delegation, delegation contracts and contract briefings. */
export class CeoSettingsThreads extends CeoSettingsCore {
  updateFollowUpThreadState(idOrChatId: string, patch: {
    status?: 'active' | 'completed';
    state?: FollowUpThreadState;
    etaAt?: number | null;
    nudgeCount?: number;
    nextNudgeAt?: number | null;
    snoozedUntil?: number | null;
    blockerReason?: string | null;
    waitingOnMemberId?: string | null;
    lastEmployeeReplyAt?: number | null;
    completionClaimRef?: string | null;
    completionClaimRevision?: number | null;
    completionSource?: Omit<ReplyRoutingRecord, 'createdAt' | 'messagedCeo'>;
    /** #305: privacy-filtered evidence recorded on the claim's audit row. */
    completionEvidence?: { files: string[]; links: string[]; messagesSinceStart: number };
    /** #305: the open claim is being withdrawn because the employee reported partial progress. */
    completionSupersededByProgress?: boolean;
    /** #305: this transition settles the claim; the caller stamps its decision in the same transaction. */
    completionSettled?: boolean;
    checkInSentAt?: number | null;
    missedCommitments?: number;
    deliveryFailureCount?: number;
    lastDeliveryError?: string | null;
    /** #302: only an explicit clear is allowed; completion time is stamped here, not by callers. */
    ceoAckAt?: number | null;
  }, now = Date.now()): CeoFollowUpThread | undefined {
    const existing = this.getFollowUpThread(idOrChatId);
    if (!existing) return undefined;
    const status = patch.status ?? existing.status;
    const state = patch.state ?? existing.state;
    const completionClaimRef = status === 'active' && state === 'awaiting_verification'
      ? (patch.completionClaimRef !== undefined ? patch.completionClaimRef : existing.completionClaimRef ?? null)
      : null;
    // #304: the revision travels with the claim and is dropped with it, so a settled claim can never
    // be read against a contract it never saw.
    const completionClaimRevision = completionClaimRef === null
      ? null
      : (patch.completionClaimRevision !== undefined
        ? patch.completionClaimRevision
        : completionClaimRef === existing.completionClaimRef ? existing.completionClaimRevision ?? null : null);
    const etaAt = patch.etaAt !== undefined ? patch.etaAt : existing.etaAt;
    const nudgeCount = patch.nudgeCount ?? existing.nudgeCount;
    // #289: a completed task has nothing left to nudge, whatever the caller passed.
    const nextNudgeAt = status === 'completed' ? null : (patch.nextNudgeAt !== undefined ? patch.nextNudgeAt : existing.nextNudgeAt);
    const snoozedUntil = patch.snoozedUntil !== undefined ? patch.snoozedUntil : existing.snoozedUntil;
    const blockerReason = patch.blockerReason !== undefined ? patch.blockerReason : existing.blockerReason;
    const waitingOnMemberId = patch.waitingOnMemberId !== undefined ? patch.waitingOnMemberId : existing.waitingOnMemberId;
    const lastEmployeeReplyAt = patch.lastEmployeeReplyAt !== undefined ? patch.lastEmployeeReplyAt : existing.lastEmployeeReplyAt;
    const checkInSentAt = patch.checkInSentAt !== undefined ? patch.checkInSentAt : existing.checkInSentAt;
    const missedCommitments = patch.missedCommitments ?? existing.missedCommitments;
    const deliveryFailureCount = patch.deliveryFailureCount ?? existing.deliveryFailureCount;
    const lastDeliveryError = patch.lastDeliveryError !== undefined ? patch.lastDeliveryError : existing.lastDeliveryError;
    // #302: completion is stamped once, on the transition, and a reopened task forgets it.
    const completedAt = status === 'completed'
      ? (existing.status === 'completed' ? existing.completedAt : now)
      : null;
    // #302 review: a new escalation or return to active work is a new decision, so an
    // acknowledgement of the previous escalation no longer applies.
    const reEscalated = state === 'escalated' && existing.state !== 'escalated';
    const leftEscalation = existing.state === 'escalated' && state !== 'escalated';
    const reopened = existing.status === 'completed' && status === 'active';
    const clearAck = reEscalated || leftEscalation || reopened || (state === 'awaiting_verification' && patch.completionClaimRef !== undefined);
    const ceoAckAt = status === 'completed'
      ? existing.ceoAckAt
      : (patch.ceoAckAt !== undefined ? patch.ceoAckAt : (clearAck ? null : existing.ceoAckAt));

    let applied = false;
    this.db.transaction(() => {
      if (patch.completionSource) {
        const source = patch.completionSource;
        const seen = this.db.query('SELECT 1 FROM ceo_reply_routing WHERE chat_id = ? AND message_id = ?')
          .get(source.chatId, source.messageId);
        if (seen) return;
        this.recordReplyRouting({ ...source, messagedCeo: false }, now);
      }
      this.db.prepare(`
        UPDATE ceo_followup_threads
        SET status = ?, state = ?, eta_at = ?, nudge_count = ?, next_nudge_at = ?,
            snoozed_until = ?, blocker_reason = ?, waiting_on_member_id = ?,
            last_employee_reply_at = ?, check_in_sent_at = ?, missed_commitments = ?, delivery_failure_count = ?, last_delivery_error = ?,
            completed_at = ?, ceo_ack_at = ?, completion_claim_ref = ?, completion_claim_revision = ?, updated_at = ?
        WHERE id = ?
      `).run(
        status, state, etaAt, nudgeCount, nextNudgeAt,
        snoozedUntil, blockerReason, waitingOnMemberId,
        lastEmployeeReplyAt, checkInSentAt, missedCommitments, deliveryFailureCount, lastDeliveryError,
        completedAt, ceoAckAt, completionClaimRef, completionClaimRevision, now, existing.id
      );
      // #305: the claim audit moves with the thread state in this transaction. A replaced or
      // withdrawn open claim is superseded, never erased; a new claim opens its audit row.
      const priorRef = existing.completionClaimRef ?? null;
      if (priorRef !== null && priorRef !== completionClaimRef && !patch.completionSettled) {
        this.db.prepare(`UPDATE ceo_completion_claims SET decision = 'superseded', superseded_by_progress = ? WHERE ref = ? AND decision = 'pending'`)
          .run(patch.completionSupersededByProgress ? 1 : 0, priorRef);
      }
      if (completionClaimRef !== null && completionClaimRef !== priorRef && patch.completionSource) {
        this.recordCompletionClaim({
          ref: completionClaimRef,
          threadId: existing.id,
          chatId: existing.chatId,
          taskKey: existing.taskKey,
          messageId: patch.completionSource.messageId,
          evidence: patch.completionEvidence ?? { files: [], links: [], messagesSinceStart: 0 },
          contractRevision: completionClaimRevision,
          criticality: existing.contract?.criticality ?? 'normal',
        }, now);
      }
      applied = true;
      if (status === 'completed' && existing.status !== 'completed' && existing.nextNudgeAt !== null) {
        this.recordFollowUpDisposition({
          threadId: existing.id,
          dueAt: existing.nextNudgeAt,
          kind: 'withdraw',
          reason: 'the task is no longer active',
          untilAt: null,
        }, now);
      }
    }).immediate();
    return applied ? this.getFollowUpThread(existing.id) : undefined;
  }

  /** The task and its initial contract commit together after provider acceptance. */
  recordDirectDelegation(input: {
    commandId: string; chatId: string; employeeName: string | null; taskSummary: string; ceoChatId: string;
    contract: DelegationContract;
    /** #304: a command that waited for approval keeps the time it was given. */
    startedAt?: number;
  }, now = Date.now()): CeoFollowUpThread | undefined {
    let recorded: CeoFollowUpThread | undefined;
    this.db.transaction(() => {
      const existing = this.getFollowUpThreadByTaskKey(input.commandId);
      if (existing) {
        if (existing.chatId !== input.chatId || existing.ceoChatId !== input.ceoChatId) {
          throw new Error('Delegation command recipient changed');
        }
        recorded = existing;
        return;
      }
      const task = this.createFollowUpTask({
        taskKey: input.commandId,
        chatId: input.chatId,
        ceoChatId: input.ceoChatId,
        employeeName: input.employeeName,
        taskSummary: input.taskSummary,
        startedAt: input.startedAt,
        contract: input.contract
      }, now);
      if (!this.setDelegationContract(task.id, input.contract, now)?.contract) throw new Error('Delegation contract not stored');
      // The employee already read this revision: direct mode sent it as its own message, and
      // approval mode carried it inside the draft the CEO approved.
      const stored = this.getFollowUpThread(task.id);
      if (stored?.contract) this.markContractBriefed(task.id, stored.contract.revision, now);
      recorded = this.getFollowUpThread(task.id);
    }).immediate();
    return recorded;
  }

  /**
   * #304: records the contract for a thread. A revision is bumped on every write, because a reply
   * matched against the previous revision is answering an older promise. The criticality floor
   * applies here, in the single write path, and every write lands in the audit trail.
   */
  setDelegationContract(idOrChatId: string, contract: DelegationContract, now = Date.now()): CeoFollowUpThread | undefined {
    const existing = this.getFollowUpThread(idOrChatId);
    if (!existing) return undefined;
    if (!contract.deliverable.trim() || contract.deliverable.length > 300 || !contract.doneWhen.length ||
        contract.doneWhen.length > 3 || contract.doneWhen.some((entry) => !entry.trim() || entry.length > 200)) {
      throw new Error('A contract requires a deliverable and one to three criteria');
    }
    const applied = applyContractPolicy(contract);
    let written = false;
    this.db.transaction(() => {
      const updated = this.writeContractColumns(existing.id, applied, null, now);
      if (!updated) return;
      written = true;
      this.recordContractAudit(existing, applied, 'capture', now);
    }).immediate();
    return written ? this.getFollowUpThread(existing.id) : undefined;
  }

  /** Writes the contract columns and bumps the revision; expectedRevision fences panel edits. */
  protected writeContractColumns(
    threadId: string,
    contract: DelegationContract,
    expectedRevision: number | null,
    now: number,
  ): boolean {
    const fence = expectedRevision === null
      ? 'AND COALESCE(contract_revision, 0) >= 0 AND COALESCE(contract_revision, 0) < 9007199254740991'
      : 'AND COALESCE(contract_revision, 0) = ?';
    const params: Array<string | number | null> = [
      contract.deliverable,
      JSON.stringify(contract.doneWhen),
      contract.dueAt,
      contract.authority,
      contract.scopeNotes,
      contract.checkInEveryMinutes,
      JSON.stringify(contract.verifier),
      contract.criticality,
      now,
      threadId,
    ];
    if (expectedRevision !== null) params.push(expectedRevision);
    const updated = this.db.prepare(`
      UPDATE ceo_followup_threads
      SET contract_deliverable = ?, contract_done_when = ?, contract_due_at = ?, contract_authority = ?,
          contract_scope_notes = ?, contract_checkin_minutes = ?, contract_verifier = ?, contract_criticality = ?,
          contract_revision = COALESCE(contract_revision, 0) + 1, updated_at = ?
      WHERE id = ? ${fence}
    `).run(...params);
    return updated.changes === 1;
  }

  /** One audit row per contract write, in the caller's transaction: no write without its record. */
  protected recordContractAudit(
    thread: CeoFollowUpThread,
    applied: DelegationContract,
    actor: 'capture' | 'panel',
    now: number,
  ): void {
    // Read the revision the write actually stored, so the audit never disagrees with the row.
    const storedRevision = this.db.query<{ contract_revision: number | null }, [string]>(
      'SELECT contract_revision FROM ceo_followup_threads WHERE id = ?'
    ).get(thread.id)?.contract_revision ?? (thread.contract?.revision ?? 0) + 1;
    const previousRevision = storedRevision - 1;
    const stored: DelegationContract = { ...applied, revision: storedRevision };
    this.db.prepare(`
      INSERT INTO ceo_contract_audit (thread_id, chat_id, task_key, revision, previous_revision, actor, changed_fields, contract_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      thread.id, thread.chatId, thread.taskKey, stored.revision, previousRevision, actor,
      JSON.stringify(changedContractFields(thread.contract ?? null, stored)),
      JSON.stringify(stored), now,
    );
  }

  /**
   * #304 remainder: the panel's contract edit. Validated strictly, fenced by the revision the
   * editor saw, audited in the same transaction, and a cadence change reschedules the next look
   * of a pending thread so the new cadence applies now, not after the old interval.
   */
  editDelegationContract(
    idOrChatId: string,
    input: unknown,
    expectedRevision: number,
    now = Date.now(),
  ): ContractEditResult {
    const existing = this.getFollowUpThread(idOrChatId);
    if (!existing) return { kind: 'not_found' };
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
      return { kind: 'invalid', error: 'expectedRevision must be a non-negative integer' };
    }
    const validation = validateDelegationContract(input);
    if (!validation.ok) return { kind: 'invalid', error: validation.error };
    const currentRevision = existing.contract?.revision ?? 0;
    if (expectedRevision !== currentRevision) return { kind: 'conflict', currentRevision };
    const applied = applyContractPolicy({ ...validation.contract, revision: currentRevision });
    const changedFields = changedContractFields(existing.contract ?? null, applied);
    let written = false;
    this.db.transaction(() => {
      if (!this.writeContractColumns(existing.id, applied, expectedRevision, now)) return;
      written = true;
      this.recordContractAudit(existing, applied, 'panel', now);
      if (changedFields.includes('checkInEveryMinutes') && existing.status === 'active' &&
          existing.state === 'pending' && existing.nextNudgeAt !== null) {
        const nextNudgeAt = now + firstIntervalMinutes(this.getSettings(), applied) * 60_000;
        this.db.prepare('UPDATE ceo_followup_threads SET next_nudge_at = ? WHERE id = ?').run(nextNudgeAt, existing.id);
      }
    }).immediate();
    if (!written) {
      return { kind: 'conflict', currentRevision: this.getFollowUpThread(existing.id)?.contract?.revision ?? currentRevision };
    }
    const thread = this.getFollowUpThread(existing.id);
    if (!thread?.contract) return { kind: 'not_found' };
    return {
      kind: 'updated',
      thread,
      revision: thread.contract.revision,
      previousRevision: currentRevision,
      changedFields,
    };
  }

  /** #304 remainder: the contract's audit trail for one thread, newest first. */
  listContractHistory(threadId: string, limit = 20): ContractAuditEntry[] {
    const bounded = Math.max(1, Math.min(100, Math.floor(limit) || 20));
    const rows = this.db.query(
      'SELECT * FROM ceo_contract_audit WHERE thread_id = ? ORDER BY id DESC LIMIT ?'
    ).all(threadId, bounded);
    return rows.flatMap((row) => {
      if (!isRecord(row) || typeof row.thread_id !== 'string' || typeof row.contract_json !== 'string') return [];
      const contract = readStoredContract(row.contract_json);
      if (!contract) return [];
      let changedFields: string[] = [];
      if (typeof row.changed_fields === 'string') {
        try {
          const parsed: unknown = JSON.parse(row.changed_fields);
          if (Array.isArray(parsed)) changedFields = parsed.filter((entry): entry is string => typeof entry === 'string');
        } catch {
          changedFields = [];
        }
      }
      return [{
        id: typeof row.id === 'number' ? row.id : 0,
        threadId: row.thread_id,
        chatId: typeof row.chat_id === 'string' ? row.chat_id : '',
        taskKey: typeof row.task_key === 'string' ? row.task_key : '',
        revision: typeof row.revision === 'number' ? row.revision : contract.revision,
        previousRevision: typeof row.previous_revision === 'number' ? row.previous_revision : 0,
        actor: row.actor === 'panel' ? 'panel' as const : 'capture' as const,
        changedFields,
        contract,
        createdAt: typeof row.created_at === 'number' ? row.created_at : 0,
      }];
    });
  }

  /**
   * #304 remainder (AC4): active threads whose contract moved past the revision the employee
   * was briefed on. Escalated and verification-pending threads wait: the CEO is handling those
   * personally, and the briefing lands when the thread returns to ordinary follow-up.
   */
  listThreadsNeedingContractBriefing(limit = 10, offset = 0): CeoFollowUpThread[] {
    const bounded = Math.max(1, Math.min(50, Math.floor(limit) || 10));
    const skip = Math.max(0, Math.floor(offset) || 0);
    const rows = this.db.query(
      `SELECT * FROM ceo_followup_threads
       WHERE status = 'active' AND contract_revision IS NOT NULL
         AND COALESCE(contract_briefed_revision, 0) < contract_revision
         AND COALESCE(contract_briefing_draft_revision, 0) < contract_revision
         AND state IN ('pending', 'replied', 'eta_committed', 'blocked')
       ORDER BY updated_at ASC, id ASC LIMIT ? OFFSET ?`
    ).all(bounded, skip);
    return rows.flatMap((row) => {
      const mapped = this.mapFollowUpRow(row);
      return mapped?.contract ? [mapped] : [];
    });
  }

  /** Approval mode: remembers the draft raised for this revision so the next tick does not raise another. */
  recordContractBriefingDraft(threadId: string, revision: number, draftId: string, now = Date.now()): boolean {
    const updated = this.db.prepare(
      `UPDATE ceo_followup_threads
       SET contract_briefing_draft_id = ?, contract_briefing_draft_revision = ?, updated_at = ?
       WHERE id = ? AND contract_revision = ?`
    ).run(draftId, revision, now, threadId, revision);
    return updated.changes === 1;
  }

  /**
   * Approval mode: settles briefing drafts by their real outcome. A sent draft marks its revision
   * briefed (only if that revision is still current); a dropped draft leaves the revision unbriefed.
   * Returns the threads whose briefed revision moved.
   */
  syncContractBriefingDrafts(outcomeOf: (draftId: string) => DraftOutcome, now = Date.now()): CeoFollowUpThread[] {
    const pending = this.db.query<{ id: string; contract_briefing_draft_id: string; contract_briefing_draft_revision: number | null }, []>(
      `SELECT id, contract_briefing_draft_id, contract_briefing_draft_revision FROM ceo_followup_threads
       WHERE contract_briefing_draft_id IS NOT NULL LIMIT 200`
    ).all();
    const briefed: CeoFollowUpThread[] = [];
    for (const row of pending) {
      const outcome = outcomeOf(row.contract_briefing_draft_id);
      if (outcome === 'waiting') continue;
      this.db.transaction(() => {
        const cleared = this.db.prepare(
          'UPDATE ceo_followup_threads SET contract_briefing_draft_id = NULL WHERE id = ? AND contract_briefing_draft_id = ?'
        ).run(row.id, row.contract_briefing_draft_id).changes === 1;
        if (!cleared || outcome !== 'sent' || row.contract_briefing_draft_revision === null) return;
        if (this.markContractBriefed(row.id, row.contract_briefing_draft_revision, now)) {
          const thread = this.getFollowUpThread(row.id);
          if (thread) briefed.push(thread);
        }
      }).immediate();
    }
    return briefed;
  }

  /** Records that the employee was briefed on this revision; a stale mark never lands. */
  markContractBriefed(threadId: string, revision: number, now = Date.now()): boolean {
    const updated = this.db.prepare(
      'UPDATE ceo_followup_threads SET contract_briefed_revision = ?, updated_at = ? WHERE id = ? AND contract_revision = ?'
    ).run(revision, now, threadId, revision);
    return updated.changes === 1;
  }
}
