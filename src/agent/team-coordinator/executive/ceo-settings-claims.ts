import { isRecord } from '../../../domain/sqlite-values';
import {
  type CeoFollowUpThread,
  type CompletionClaimRecord,
  type CompletionSettlement,
  firstIntervalMinutes,
  hasPersistedContract,
  readVerifiedContractRevision,
} from './ceo-settings-records';
import { CeoSettingsThreads } from './ceo-settings-threads';

/** Follow-up thread upserts and the completion claim lifecycle. */
export class CeoSettingsClaims extends CeoSettingsThreads {
  upsertFollowUpThread(input: {
    id?: string;
    chatId: string;
    employeeName?: string | null;
    taskSummary: string;
    ceoChatId: string;
    taskKey?: string;
    nextNudgeAt?: number | null;
    startedAt?: number;
  }, now = Date.now()): CeoFollowUpThread {
    const id = input.id?.trim();
    const taskKey = input.taskKey?.trim();
    const lookupKey = id || taskKey;
    const existing = lookupKey
      ? this.getFollowUpThread(lookupKey)
      : this.db
          .query(`SELECT * FROM ceo_followup_threads WHERE chat_id = ? AND status = 'active' AND task_summary = ? LIMIT 1`)
          .get(input.chatId, input.taskSummary);

    if (existing) {
      const mapped = this.mapFollowUpRow(existing);
      if (mapped) {
        const updated = this.updateFollowUpThreadState(mapped.id, {
          nextNudgeAt: input.nextNudgeAt,
          status: 'active',
          state: 'pending',
          nudgeCount: 0,
        }, now);
        if (updated) return updated;
      }
    }

    return this.createFollowUpTask(input, now);
  }

  settleCompletionClaim(input: { ref: string; ceoChatId: string; sender: string; approve: boolean; reason?: string | null }, now: number): CompletionSettlement {
    let outcome: CompletionSettlement = { kind: 'unmatched' };
    this.db.transaction(() => {
      if (!/^\d+(?::\d+)?@s\.whatsapp\.net$/.test(input.sender) ||
        !this.isVerifiedCeoSender(input.sender) || input.ceoChatId !== `${this.getSettings().ceoPhone}@s.whatsapp.net`) return;
      const row = this.db.query(`
        SELECT * FROM ceo_followup_threads
        WHERE completion_claim_ref = ? AND ceo_chat_id = ?
          AND state = 'awaiting_verification' AND status = 'active'
      `).get(input.ref, input.ceoChatId);
      const thread = this.mapFollowUpRow(row);
      if (!thread) return;
      // #304: the CEO has rewritten the contract since this claim was made, so approving it would
      // accept work against a promise the employee never saw. The claim stays open and is refused.
      const claimedRevision = thread.completionClaimRevision ?? null;
      if (!isRecord(row)) return;
      const currentRevision = readVerifiedContractRevision(row);
      const unreadableContract = currentRevision === null && hasPersistedContract(row);
      if (unreadableContract || claimedRevision !== currentRevision) {
        outcome = { kind: 'stale', thread, claimedRevision, currentRevision };
        return;
      }
      const firstInterval = firstIntervalMinutes(this.getSettings(), thread.contract) * 60_000;
      const settled = this.updateFollowUpThreadState(thread.id, input.approve
        ? { status: 'completed', state: 'completed', nextNudgeAt: null, etaAt: null, completionSettled: true }
        : { state: 'replied', nextNudgeAt: now + firstInterval, completionSettled: true }, now);
      if (settled) {
        // #305: the decision lands on the claim's audit row in the same transaction as the state.
        this.decideCompletionClaimAudit(input.ref, input.approve ? 'approved' : 'rejected', input.sender, now, input.reason ?? null);
        outcome = { kind: 'settled', thread: settled };
      }
    }).immediate();
    return outcome;
  }

  getCompletionClaim(ref: string): CompletionClaimRecord | null {
    const row = this.db.query('SELECT * FROM ceo_completion_claims WHERE ref = ?').get(ref);
    return this.mapCompletionClaimRow(row);
  }

  listCompletionClaims(threadId: string): CompletionClaimRecord[] {
    return this.db.query('SELECT * FROM ceo_completion_claims WHERE thread_id = ? ORDER BY claimed_at ASC, ref ASC')
      .all(threadId)
      .flatMap((row) => {
        const mapped = this.mapCompletionClaimRow(row);
        return mapped ? [mapped] : [];
      });
  }

  /** #305: claims still waiting on a verifier whose thread is still awaiting verification. */
  listOpenCompletionClaims(): CompletionClaimRecord[] {
    return this.db.query(`
      SELECT c.* FROM ceo_completion_claims c
      JOIN ceo_followup_threads t ON t.id = c.thread_id
      WHERE c.decision = 'pending' AND t.status = 'active' AND t.state = 'awaiting_verification'
        AND t.completion_claim_ref = c.ref
      ORDER BY c.claimed_at ASC
    `).all().flatMap((row) => {
      const mapped = this.mapCompletionClaimRow(row);
      return mapped ? [mapped] : [];
    });
  }

  /** The newest claim decision for a thread, for digest marking; null when no claim was ever made. */
  completionDecisionForThread(threadId: string): CompletionClaimRecord | null {
    const row = this.db.query('SELECT * FROM ceo_completion_claims WHERE thread_id = ? ORDER BY claimed_at DESC, ref DESC LIMIT 1').get(threadId);
    return this.mapCompletionClaimRow(row);
  }

  /** #305: records a stale-ladder rung once; a decided claim never advances. */
  advanceCompletionClaimStale(ref: string, stage: 'reminded' | 'escalated' | 'parked', now: number): void {
    this.db.prepare(`UPDATE ceo_completion_claims SET stale_stage = ?, stale_stage_at = ? WHERE ref = ? AND decision = 'pending'`)
      .run(stage, now, ref);
  }

  /**
   * #305: settles a claim without review under the owner's auto-accept setting. The same revision
   * fence as a manual approval applies, and only an explicitly low-criticality claim can settle.
   */
  autoAcceptCompletionClaim(ref: string, now: number): CompletionSettlement {
    let outcome: CompletionSettlement = { kind: 'unmatched' };
    this.db.transaction(() => {
      const settings = this.getSettings();
      if (settings.claimAutoAcceptHours === null) return;
      const claim = this.getCompletionClaim(ref);
      if (!claim || claim.decision !== 'pending' || claim.criticality !== 'low') return;
      if (now - claim.claimedAt < settings.claimAutoAcceptHours * 3_600_000) return;
      const thread = this.getFollowUpThread(claim.threadId);
      if (!thread || thread.status !== 'active' || thread.state !== 'awaiting_verification' || thread.completionClaimRef !== ref) return;
      // A contract that names a roster member as verifier was never meant to settle unreviewed.
      // Only the CEO can settle today, so such a claim waits for the CEO instead of auto-accepting.
      if (typeof thread.contract?.verifier === 'object') return;
      const row = this.db.query('SELECT * FROM ceo_followup_threads WHERE id = ?').get(thread.id);
      if (!isRecord(row)) return;
      const currentRevision = readVerifiedContractRevision(row);
      const unreadableContract = currentRevision === null && hasPersistedContract(row);
      if (unreadableContract || claim.contractRevision !== currentRevision) {
        outcome = { kind: 'stale', thread, claimedRevision: claim.contractRevision, currentRevision };
        return;
      }
      const settled = this.updateFollowUpThreadState(thread.id, { status: 'completed', state: 'completed', nextNudgeAt: null, etaAt: null, completionSettled: true }, now);
      if (settled) {
        this.decideCompletionClaimAudit(ref, 'auto_accepted', 'auto_accept', now, null);
        outcome = { kind: 'settled', thread: settled };
      }
    }).immediate();
    return outcome;
  }

  /**
   * #305: the ladder's last rung. The claim expires unreviewed, the task returns to follow-up with
   * a fresh look scheduled, and nothing is accepted — the safe parked state is never silent.
   */
  parkCompletionClaim(ref: string, now: number): CompletionSettlement {
    let outcome: CompletionSettlement = { kind: 'unmatched' };
    this.db.transaction(() => {
      const claim = this.getCompletionClaim(ref);
      if (!claim || claim.decision !== 'pending') return;
      const thread = this.getFollowUpThread(claim.threadId);
      if (!thread || thread.status !== 'active' || thread.state !== 'awaiting_verification' || thread.completionClaimRef !== ref) return;
      const firstInterval = firstIntervalMinutes(this.getSettings(), thread.contract) * 60_000;
      const settled = this.updateFollowUpThreadState(thread.id, { state: 'replied', nextNudgeAt: now + firstInterval, completionSettled: true }, now);
      if (settled) {
        this.db.prepare(`UPDATE ceo_completion_claims SET decision = 'expired_parked', stale_stage = 'parked', stale_stage_at = ? WHERE ref = ? AND decision = 'pending'`)
          .run(now, ref);
        outcome = { kind: 'settled', thread: settled };
      }
    }).immediate();
    return outcome;
  }

  /** #305: a completion the owner records directly still leaves its audit row. */
  recordManualCompletion(threadId: string, now: number): void {
    const thread = this.getFollowUpThread(threadId);
    if (!thread) return;
    this.db.prepare(`
      INSERT OR IGNORE INTO ceo_completion_claims
        (ref, thread_id, chat_id, task_key, message_id, contract_revision, criticality, claimed_at, decision, verified_by, verified_at)
      VALUES (?, ?, ?, ?, 'manual', ?, ?, ?, 'approved', 'owner', ?)
    `).run(
      crypto.randomUUID(), thread.id, thread.chatId, thread.taskKey,
      thread.contract?.revision ?? null, thread.contract?.criticality ?? 'normal', now, now
    );
  }

  protected decideCompletionClaimAudit(
    ref: string, decision: 'approved' | 'rejected' | 'auto_accepted', verifiedBy: string, now: number, reason: string | null
  ): void {
    this.db.prepare(`UPDATE ceo_completion_claims SET decision = ?, verified_by = ?, verified_at = ?, reason = ? WHERE ref = ? AND decision = 'pending'`)
      .run(decision, verifiedBy, now, reason, ref);
  }

  protected mapCompletionClaimRow(row: unknown): CompletionClaimRecord | null {
    if (!isRecord(row) || typeof row.ref !== 'string' || typeof row.thread_id !== 'string') return null;
    const decision: CompletionClaimRecord['decision'] =
      row.decision === 'approved' || row.decision === 'rejected' || row.decision === 'auto_accepted' ||
      row.decision === 'superseded' || row.decision === 'expired_parked' ? row.decision : 'pending';
    const staleStage: CompletionClaimRecord['staleStage'] =
      row.stale_stage === 'reminded' || row.stale_stage === 'escalated' || row.stale_stage === 'parked' ? row.stale_stage : 'none';
    let evidence: CompletionClaimRecord['evidence'] = { files: [], links: [], messagesSinceStart: 0 };
    if (typeof row.evidence_json === 'string') {
      try {
        const parsed: unknown = JSON.parse(row.evidence_json);
        if (isRecord(parsed)) {
          evidence = {
            files: Array.isArray(parsed.files) ? parsed.files.filter((f): f is string => typeof f === 'string') : [],
            links: Array.isArray(parsed.links) ? parsed.links.filter((l): l is string => typeof l === 'string') : [],
            messagesSinceStart: typeof parsed.messagesSinceStart === 'number' ? parsed.messagesSinceStart : 0,
          };
        }
      } catch { /* a claim with unreadable evidence still audits its decision */ }
    }
    return {
      ref: row.ref,
      threadId: row.thread_id,
      chatId: typeof row.chat_id === 'string' ? row.chat_id : '',
      taskKey: typeof row.task_key === 'string' ? row.task_key : '',
      messageId: typeof row.message_id === 'string' ? row.message_id : '',
      evidence,
      contractRevision: typeof row.contract_revision === 'number' ? row.contract_revision : null,
      criticality: row.criticality === 'low' || row.criticality === 'high' ? row.criticality : 'normal',
      claimedAt: typeof row.claimed_at === 'number' ? row.claimed_at : 0,
      decision,
      verifiedBy: typeof row.verified_by === 'string' ? row.verified_by : null,
      verifiedAt: typeof row.verified_at === 'number' ? row.verified_at : null,
      reason: typeof row.reason === 'string' ? row.reason : null,
      staleStage,
      staleStageAt: typeof row.stale_stage_at === 'number' ? row.stale_stage_at : null,
      remainderOfRef: typeof row.remainder_of_ref === 'string' ? row.remainder_of_ref : null,
    };
  }
}
