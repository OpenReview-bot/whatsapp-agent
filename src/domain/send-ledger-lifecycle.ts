import { isRecord } from './sqlite-values';
import { randomUUID } from 'node:crypto';
import { isTeamTextInput, type TeamDeliveryVerifier } from '../agent/team-coordinator/delivery';
import { autoDecisionKey } from './draft-outcomes';
import { logEvent } from '../observability/safe-log';
import {
  type PacingRecord,
  type SendAttempt,
  type SendIntent,
  SendIntentConflictError,
  type SendIntentInput,
  type SendIntentState,
  payloadHash,
  readNumber,
  readRow,
  readText,
} from './send-ledger-types';

/** #464: an image intent carries one public https URL; the bytes are fetched under the SSRF guard at dispatch. */
import { SendLedgerCore } from './send-ledger-core';

/** Intent creation, batching, supersession, pacing and the claim-to-acceptance attempt lifecycle. */
export class SendLedgerLifecycle extends SendLedgerCore {
  createIntent(input: SendIntentInput, now = Date.now()): SendIntent {
    return this.createIntentWithStatus(input, now).intent;
  }

  /** Reports genuine first insertion inside the same SQLite transaction as idempotency. */
  createIntentWithStatus(input: SendIntentInput, now = Date.now()): { intent: SendIntent; created: boolean } {
    return this.atomic(() => {
      const existing = this.getBySource(input);
      if (existing) {
        if (existing.payloadHash !== payloadHash(input)) throw new SendIntentConflictError();
        return { intent: existing, created: false };
      }
      return { intent: this.insertIntent(input, now), created: true };
    });
  }

  createRetryIntent(input: SendIntentInput, now = Date.now()): SendIntent {
    return this.createRetryIntentWithStatus(input, now).intent;
  }

  createRetryIntentWithStatus(input: SendIntentInput, now = Date.now()): { intent: SendIntent; created: boolean } {
    const parentIntentId = input.parentIntentId;
    if (!parentIntentId) throw new Error('Retry must reference its original send intent');
    return this.atomic(() => {
      const parent = this.getIntent(parentIntentId);
      if (!parent || parent.state !== 'uncertain') throw new Error('Retry parent is not uncertain');
      if (parent.sourceKind === 'team' || input.sourceKind === 'team') {
        throw new Error('Ambiguous team intent cannot be manually replayed');
      }
      const existing = this.db.prepare('SELECT * FROM send_intents WHERE parent_intent_id=? LIMIT 1')
        .get(parentIntentId);
      if (existing) return { intent: this.rowToIntent(existing), created: false };
      return { intent: this.insertIntent(input, now), created: true };
    });
  }

  /**
   * WA-015: every part of a multipart reply commits in one transaction before the first
   * part dispatches, so a crash mid-reply never leaves later parts without durable identity.
   * Idempotent per part: a crash between commit and dispatch replays to the same intents.
   */
  createTextBatch(inputs: SendIntentInput[], now = Date.now()): Array<{ intent: SendIntent; created: boolean }> {
    if (!inputs.length) throw new Error('A reply batch requires at least one part');
    if (inputs.some((input) => input.actionKind !== 'text' || input.sourceKind === 'team')) {
      throw new Error('Reply batches carry text parts only');
    }
    return this.atomic(() => {
      // Resolve idempotency for every part before inserting anything: a conflicting
      // part must fail the whole batch, not half of it.
      const resolved = inputs.map((input) => {
        const existing = this.getBySource(input);
        if (existing) {
          if (existing.payloadHash !== payloadHash(input)) throw new SendIntentConflictError();
          return { intent: existing, created: false };
        }
        return undefined;
      });
      const batchId = resolved.find((item) => item?.intent.batchId)?.intent.batchId ?? randomUUID();
      return inputs.map((input, ordinal) =>
        resolved[ordinal] ?? { intent: this.insertIntent(input, now, { batchId, batchOrdinal: ordinal }), created: true }
      );
    });
  }

  /** The durable first bubble anchors the inbound message answered by this batch. */
  batchFirst(id: string): SendIntent | undefined {
    const intent = this.getIntent(id);
    if (!intent?.batchId) return undefined;
    const row = this.db.prepare('SELECT * FROM send_intents WHERE batch_id=? AND batch_ordinal=0 LIMIT 1')
      .get(intent.batchId);
    return row ? this.rowToIntent(row) : undefined;
  }

  supersedePreparing(id: string, attemptId: string, now = Date.now(), reason = 'superseded_by_newer_inbound'): SendIntent | undefined {
    return this.transitionAttempt(id, attemptId, 'superseded', 'pre_send_failed', reason, now);
  }

  /**
   * #495: withdraw every queued intent whose answered message was edited
   * or deleted. An intent answers its replyToMessageId, or its batch's
   * first bubble's. Only queued intents can be withdrawn — nothing
   * already on the wire is ever claimed to have been stopped.
   */
  supersedeQueuedForAnsweredMessage(chatId: string, messageIds: readonly string[], reason: string, now = Date.now()): SendIntent[] {
    const answered = new Set(messageIds);
    const rows = this.db.prepare(
      "SELECT * FROM send_intents WHERE chat_id=? AND state='queued' ORDER BY created_at ASC, batch_ordinal ASC"
    ).all(chatId);
    const superseded: SendIntent[] = [];
    for (const row of rows) {
      const intent = this.rowToIntent(row);
      const answeredId = intent.replyToMessageId ?? this.batchFirst(intent.id)?.replyToMessageId;
      if (!answeredId || !answered.has(answeredId)) continue;
      const stopped = this.supersede(intent.id, reason, now);
      if (stopped) superseded.push(stopped);
    }
    return superseded;
  }

  /**
   * #624: every intent recorded against an answered message (any state,
   * any source), newest 200 in the chat. The correction policy filters to
   * agent-written replies the customer has received.
   */
  intentsForAnsweredMessage(chatId: string, messageId: string): SendIntent[] {
    const rows = this.db.prepare(
      'SELECT * FROM send_intents WHERE chat_id=? ORDER BY created_at DESC LIMIT 200'
    ).all(chatId);
    const matched: SendIntent[] = [];
    for (const row of rows) {
      const intent = this.rowToIntent(row);
      const answeredId = intent.replyToMessageId ?? this.batchFirst(intent.id)?.replyToMessageId;
      if (answeredId === messageId) matched.push(intent);
    }
    return matched;
  }

  /** WA-015: the batch part that must finish before this one may dispatch. */
  batchPredecessor(id: string): SendIntent | undefined {
    const intent = this.getIntent(id);
    if (!intent?.batchId || intent.batchOrdinal === undefined || intent.batchOrdinal === 0) return undefined;
    const row = this.db.prepare('SELECT * FROM send_intents WHERE batch_id=? AND batch_ordinal=? LIMIT 1')
      .get(intent.batchId, intent.batchOrdinal - 1);
    return row ? this.rowToIntent(row) : undefined;
  }

  /**
   * #332: a bubble the customer's next message made pointless. Only a queued bubble can be withdrawn,
   * so nothing already on the wire is ever claimed to have been stopped.
   */
  supersede(id: string, reason: string, now = Date.now()): SendIntent | undefined {
    return this.atomic(() => {
      const intent = this.getIntent(id);
      if (!intent || intent.state !== 'queued') return undefined;
      const changed = this.db.prepare(`UPDATE send_intents SET state='superseded', updated_at=? WHERE id=? AND state='queued'`).run(now, id);
      if (changed.changes !== 1) return undefined;
      this.event(id, 'queued', 'superseded', reason, now);
      return this.getIntent(id);
    });
  }

  /** Unsent text remains useful until a later reply is accepted, within a short prompt window. */
  recentSuperseded(chatId: string, sinceMs: number, limit = 10): SendIntent[] {
    const rows = this.db.prepare(`
      SELECT cancelled.* FROM send_intents cancelled
      WHERE cancelled.chat_id = ? AND cancelled.state = 'superseded' AND cancelled.updated_at >= ?
        AND NOT EXISTS (
          SELECT 1 FROM send_intents next
          JOIN send_attempts accepted ON accepted.intent_id = next.id AND accepted.outcome = 'accepted'
          WHERE next.chat_id = cancelled.chat_id AND next.action_kind IN ('text', 'voice', 'reaction')
            AND accepted.finished_at > cancelled.updated_at
        )
      ORDER BY cancelled.updated_at DESC, cancelled.batch_ordinal ASC LIMIT ?
    `).all(chatId, sinceMs, limit);
    return rows.map((r) => this.rowToIntent(r));
  }

  /**
   * #257: hold a queued intent until `retryAt` without burning an attempt.
   * The hold reason lands in the event log, so a budget/pause hold is never
   * a silent drop; `due()` picks the intent up again when the hold expires.
   */
  holdQueued(id: string, reason: string, retryAt: number, now = Date.now()): SendIntent | undefined {
    return this.atomic(() => {
      const intent = this.getIntent(id);
      if (!intent || intent.state !== 'queued') return undefined;
      const changed = this.db.prepare(`
        UPDATE send_intents SET next_attempt_at=?, updated_at=? WHERE id=? AND state='queued'
      `).run(retryAt, now, id);
      if (changed.changes !== 1) return undefined;
      this.event(id, 'queued', 'queued', reason, now);
      return this.getIntent(id);
    });
  }

  failQueued(id: string, reason: string, now = Date.now()): SendIntent | undefined {
    return this.atomic(() => {
      const intent = this.getIntent(id);
      if (!intent || intent.state !== 'queued') return undefined;
      const changed = this.db.prepare(`UPDATE send_intents SET state='failed', updated_at=? WHERE id=? AND state='queued'`).run(now, id);
      if (changed.changes !== 1) return undefined;
      this.event(id, 'queued', 'failed', reason, now);
      return this.getIntent(id);
    });
  }

  /** Read-modify-write of the durable pacing record; callers hold the transaction. */
  protected updatePacingLocked(id: string, mutate: (pacing: PacingRecord) => PacingRecord | undefined): SendIntent | undefined {
    const intent = this.getIntent(id);
    if (!intent?.pacing) return undefined;
    const next = mutate(intent.pacing);
    if (!next) return intent;
    const row = readRow(this.db.prepare('SELECT payload_json FROM send_intents WHERE id=? LIMIT 1').get(id));
    const payload: unknown = JSON.parse(readText(row, 'payload_json'));
    if (!isRecord(payload)) throw new Error('Invalid send intent payload');
    payload.pacing = next;
    this.db.prepare('UPDATE send_intents SET payload_json=? WHERE id=?').run(JSON.stringify(payload), id);
    return this.getIntent(id);
  }

  /** #331: record that the inbound was marked read; the first instant wins. */
  markPacingRead(id: string, atMs: number): SendIntent | undefined {
    return this.atomic(() => this.updatePacingLocked(id, (pacing) =>
      pacing.readMarkedAt === undefined ? { ...pacing, readMarkedAt: atMs } : undefined));
  }

  /** #508: record the measured receipt-to-send latency; the first measurement wins. */
  recordPacingActual(id: string, actualLatencyMs: number): SendIntent | undefined {
    return this.atomic(() => this.updatePacingLocked(id, (pacing) =>
      pacing.actualLatencyMs === undefined ? { ...pacing, actualLatencyMs: Math.max(0, Math.floor(actualLatencyMs)) } : undefined));
  }

  /**
   * #496: hold a queued reply while the customer types. Only a queued intent
   * can be deferred, the new due instant never moves backwards, and the spent
   * deferral is persisted so the cap holds across restarts.
   */
  deferQueued(id: string, untilMs: number, deferralUsedMs: number, now = Date.now()): SendIntent | undefined {
    return this.atomic(() => {
      const intent = this.getIntent(id);
      if (!intent || intent.state !== 'queued' || untilMs <= intent.nextAttemptAt) return undefined;
      const changed = this.db.prepare(
        `UPDATE send_intents SET next_attempt_at=?, updated_at=? WHERE id=? AND state='queued'`
      ).run(untilMs, now, id);
      if (changed.changes !== 1) return undefined;
      this.event(id, 'queued', 'queued', 'presence_deferred', now);
      // The timeline lives on the batch's first intent; later bubbles spend
      // from the same persisted deferral budget.
      const pacingOwnerId = intent.pacing ? id : this.batchFirst(id)?.id;
      if (pacingOwnerId) this.updatePacingLocked(pacingOwnerId, (pacing) => ({ ...pacing, deferralUsedMs }));
      return this.getIntent(id);
    });
  }

  /**
   * #331: the persisted inter-bubble gap becomes the successor's durable due
   * instant, so a crash resume keeps the timeline's rhythm instead of
   * firing the remaining bubbles back to back.
   */
  scheduleBatchSuccessor(id: string, atMs: number, now = Date.now()): void {
    const intent = this.getIntent(id);
    if (!intent?.batchId || intent.batchOrdinal === undefined) return;
    this.db.prepare(`
      UPDATE send_intents SET next_attempt_at=MAX(next_attempt_at, ?), updated_at=?
      WHERE batch_id=? AND batch_ordinal=? AND state='queued'
    `).run(atMs, now, intent.batchId, intent.batchOrdinal + 1);
  }

  /**
   * #508: an owner manual send answers the chat, so every still-queued
   * autopilot reply for it is stale. Claimed intents are already on the wire
   * and are never claimed to have been stopped.
   */
  supersedeQueuedAutopilotForChat(chatId: string, reason: string, now = Date.now()): SendIntent[] {
    const rows = this.db.prepare(`
      SELECT id FROM send_intents WHERE chat_id=? AND source_kind='autopilot' AND state='queued'
      ORDER BY created_at ASC, batch_ordinal ASC
    `).all(chatId).map(readRow);
    const superseded: SendIntent[] = [];
    for (const row of rows) {
      const stopped = this.supersede(readText(row, 'id'), reason, now);
      if (stopped) superseded.push(stopped);
    }
    return superseded;
  }

  claim(id: string, owner: string, now = Date.now(), leaseMs = 30_000): { intent: SendIntent; attempt: SendAttempt } | undefined {
    return this.atomic(() => {
      const intent = this.getIntent(id);
      if (!intent || intent.state !== 'queued' || intent.nextAttemptAt > now) return undefined;
      if (intent.expiresAt && intent.expiresAt <= now) {
        this.db.prepare(`UPDATE send_intents SET state='failed', updated_at=? WHERE id=?`).run(now, id);
        this.event(id, 'queued', 'failed', 'expired', now);
        return undefined;
      }
      const changed = this.db.prepare(`
        UPDATE send_intents SET state='attempting', attempt_count=attempt_count+1,
        lease_expires_at=?, updated_at=? WHERE id=? AND state='queued'
      `).run(now + leaseMs, now, id);
      if (changed.changes !== 1) return undefined;
      const attempt: SendAttempt = {
        id: randomUUID(), intentId: id, leaseOwner: owner, startedAt: now,
        outcome: 'attempting', traceId: id
      };
      this.db.prepare(`
        INSERT INTO send_attempts (id, intent_id, lease_owner, started_at, outcome, trace_id)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(attempt.id, id, owner, now, attempt.outcome, id);
      this.event(id, 'queued', 'attempting', 'claimed', now);
      const claimedIntent = this.getIntent(id);
      if (!claimedIntent) throw new Error(`Failed to load claimed send intent ${id}`);
      return { intent: claimedIntent, attempt };
    });
  }

  /**
   * WA-004: the only path that may mark network start. Fails closed unless this attempt still
   * owns an unexpired lease on an intent that is still attempting: an expired or recovered
   * claim must never reach the transport, because a retry may already own the intent.
   */
  tryMarkNetworkStarted(id: string, attemptId: string, now = Date.now(), verifyTeam?: TeamDeliveryVerifier): boolean {
    return this.atomic(() => {
      const intent = this.getIntent(id);
      if (!intent || intent.state !== 'attempting' ||
          !intent.leaseExpiresAt || intent.leaseExpiresAt <= now) return false;
      if (intent.sourceKind === 'team') {
        const currentAttempt = this.db.prepare(`SELECT 1 FROM send_attempts WHERE id=? AND intent_id=?
          AND outcome='attempting' AND network_started_at IS NULL`).get(attemptId, id);
        if (!currentAttempt || !isTeamTextInput(intent) || intent.expiresAt <= now
          || verifyTeam?.(intent, this.db, now) !== true) return false;
      }
      const changed = this.db.prepare(`
        UPDATE send_attempts SET network_started_at=?
        WHERE id=? AND intent_id=? AND outcome='attempting' AND network_started_at IS NULL
      `).run(now, attemptId, id);
      return changed.changes === 1;
    });
  }

  /**
   * WA-004: a fenced attempt provably never reached the network (network_started_at is NULL),
   * so it is safe to requeue without reconciliation. If the sweeper already recovered the
   * intent, return the current state instead of touching it.
   */
  requeueFencedPreNetwork(id: string, attemptId: string, retryAt: number, maxAttempts: number, now = Date.now()): SendIntent | undefined {
    const intent = this.getIntent(id);
    if (!intent) return undefined;
    if (intent.state !== 'attempting') return intent;
    const terminal = intent.attemptCount >= maxAttempts;
    return this.transitionAttempt(
      id, attemptId, terminal ? 'failed' : 'queued', 'pre_send_failed',
      'lease_fenced_pre_network', now, undefined, terminal ? 0 : retryAt
    ) ?? this.getIntent(id);
  }

  protected transitionAttempt(
    id: string, attemptId: string, state: SendIntentState,
    outcome: SendAttempt['outcome'], reason: string, now: number,
    nativeMessageId?: string, retryAt = 0
  ): SendIntent | undefined {
    return this.atomic(() => {
      const intent = this.getIntent(id);
      if (!intent || intent.state !== 'attempting') return undefined;
      const updated = this.db.prepare(`
        UPDATE send_attempts SET outcome=?, finished_at=?, failure_code=?,
          network_started_at=CASE WHEN ?='pre_send_failed' THEN NULL ELSE network_started_at END
        WHERE id=? AND intent_id=? AND outcome='attempting' AND (? != 'superseded' OR network_started_at IS NULL)
      `).run(outcome, now, reason, outcome, attemptId, id, state);
      if (updated.changes !== 1) return undefined;
      this.db.prepare(`
        UPDATE send_intents SET state=?, native_message_id=COALESCE(?, native_message_id),
        next_attempt_at=?, lease_expires_at=NULL, updated_at=? WHERE id=?
      `).run(state, nativeMessageId ?? null, retryAt, now, id);
      this.event(id, 'attempting', state, reason, now);
      return this.getIntent(id);
    });
  }

  accepted(id: string, attemptId: string, nativeMessageId: string, now = Date.now()): SendIntent | undefined {
    if (!nativeMessageId.trim()) throw new Error('Native message ID required');
    const intent = this.transitionAttempt(id, attemptId, 'accepted', 'accepted', 'transport_accepted', now, nativeMessageId)
      ?? this.lateAcceptance(id, attemptId, nativeMessageId, now);
    // #297: a confirmed autopilot dispatch is the auto_sent outcome of the
    // decision that produced it; unconfirmed sends never count as sent.
    if (intent?.state === 'accepted' && intent.sourceKind === 'autopilot' && intent.replyToMessageId) {
      try {
        this.draftOutcomes.recordOwnerOutcome({
          decisionKey: autoDecisionKey(intent.chatId, intent.replyToMessageId),
          outcome: 'auto_sent',
          sendIntentId: intent.id,
          nativeMessageId,
          source: 'send_ledger_accepted',
          decidedAt: now
        });
      } catch (err: unknown) {
        logEvent('warn', 'draft_outcome_record_failed', { intent: intent.id, error: err instanceof Error ? err.message : 'unknown' });
      }
    }
    if (intent?.state !== 'accepted') return intent;
    // #210: a receipt may have arrived before this acceptance named the native id.
    this.atomic(() => this.applyBufferedReceipts(intent.id, now));
    return this.getIntent(intent.id);
  }

  /**
   * A sweeper can mark a slow in-flight attempt `uncertain` (lease expired) before the transport
   * answers. If that same attempt then returns a native ID, the send is no longer uncertain:
   * record the ID so receipts correlate and nobody retries a message that was delivered.
   * Only the interrupted attempt itself qualifies, and only while the intent is still uncertain.
   */
  /**
   * #215 (AC-20): an uncertain send that evidence shows did land (its own message seen in the chat)
   * becomes accepted with that native id, so receipts correlate and nobody resends it. A retry child
   * that has not started is withdrawn, as with a late transport acceptance.
   */
  reconcileFromEvidence(id: string, nativeMessageId: string, now = Date.now()): SendIntent | undefined {
    return this.atomic(() => {
      const intent = this.getIntent(id);
      if (!intent || intent.state !== 'uncertain' || !nativeMessageId) return undefined;
      const changed = this.db.prepare(`
        UPDATE send_intents SET state='accepted', native_message_id=?, updated_at=? WHERE id=? AND state='uncertain'
      `).run(nativeMessageId, Math.max(now, intent.updatedAt), id);
      if (changed.changes !== 1) return undefined;
      this.event(id, 'uncertain', 'accepted', 'reconciled_from_evidence', Math.max(now, intent.updatedAt));
      const retry = this.db.prepare('SELECT id, state FROM send_intents WHERE parent_intent_id=? LIMIT 1').get(id);
      const child = retry === null ? null : readRow(retry);
      if (child?.state === 'queued') {
        const childId = readText(child, 'id');
        this.db.prepare(`UPDATE send_intents SET state='failed', updated_at=? WHERE id=? AND state='queued'`).run(now, childId);
        this.event(childId, 'queued', 'failed', 'superseded_by_reconciliation', now);
      }
      return this.getIntent(id);
    });
  }

  /** Records that an evidence check ran on an uncertain send, with its verdict, without changing state. */
  recordReconcileCheck(id: string, verdict: string, now = Date.now()): void {
    const intent = this.getIntent(id);
    if (!intent || intent.state !== 'uncertain') return;
    this.event(id, 'uncertain', 'uncertain', `reconcile_${verdict}`, now);
  }

  /** True when a native message id already belongs to some intent in this chat. */
  nativeIdClaimed(chatId: string, nativeMessageId: string): boolean {
    return this.db.prepare('SELECT 1 FROM send_intents WHERE chat_id=? AND native_message_id=? LIMIT 1').get(chatId, nativeMessageId) !== null;
  }

  protected lateAcceptance(id: string, attemptId: string, nativeMessageId: string, now: number): SendIntent | undefined {
    return this.atomic(() => {
      const intent = this.getIntent(id);
      if (!intent || intent.state !== 'uncertain') return undefined;
      // Never record acceptance before the interruption it follows, even if the clock moved backwards.
      const result = this.db.prepare('SELECT finished_at FROM send_attempts WHERE id=? AND intent_id=?').get(attemptId, id);
      const interrupted = result === null ? null : readRow(result);
      const finishedAt = interrupted === null || interrupted.finished_at === null
        ? null : readNumber(interrupted, 'finished_at');
      const effectiveNow = Math.max(now, finishedAt ?? 0, intent.updatedAt);
      const changed = this.db.prepare(`
        UPDATE send_attempts SET outcome='accepted', failure_code='late_transport_acceptance', finished_at=?
        WHERE id=? AND intent_id=? AND outcome='uncertain' AND failure_code='process_interrupted'
      `).run(effectiveNow, attemptId, id);
      if (changed.changes !== 1) return undefined;
      this.db.prepare(`
        UPDATE send_intents SET state='accepted', native_message_id=?, updated_at=? WHERE id=? AND state='uncertain'
      `).run(nativeMessageId, effectiveNow, id);
      this.event(id, 'uncertain', 'accepted', 'late_transport_acceptance', effectiveNow);
      // The message exists, so a retry child that has not started must not send a second copy.
      const retry = this.db.prepare('SELECT id, state FROM send_intents WHERE parent_intent_id=? LIMIT 1').get(id);
      const child = retry === null ? null : readRow(retry);
      if (child?.state === 'queued') {
        const childId = readText(child, 'id');
        this.db.prepare(`UPDATE send_intents SET state='failed', updated_at=? WHERE id=? AND state='queued'`).run(now, childId);
        this.event(childId, 'queued', 'failed', 'superseded_by_late_acceptance', now);
      } else if (child) {
        // The retry already started or finished: a duplicate may have reached the customer. Make that visible.
        this.event(id, 'accepted', 'accepted', 'late_acceptance_after_retry_started', now);
      }
      return this.getIntent(id);
    });
  }

  uncertain(id: string, attemptId: string, reason = 'ambiguous_failure', now = Date.now()): SendIntent | undefined {
    return this.transitionAttempt(id, attemptId, 'uncertain', 'uncertain', reason, now);
  }

  /** Terminal pre-network policy refusal; a stale recipient must never be retried. */
  failAttempt(id: string, attemptId: string, reason: string, now = Date.now()): SendIntent | undefined {
    return this.transitionAttempt(id, attemptId, 'failed', 'pre_send_failed', reason, now);
  }

  preSendFailure(id: string, attemptId: string, retryAt: number, maxAttempts: number, now = Date.now()): SendIntent | undefined {
    const intent = this.getIntent(id);
    if (!intent || intent.state !== 'attempting') return undefined;
    const willRetry = intent.attemptCount < maxAttempts;
    return this.transitionAttempt(
      id, attemptId, willRetry ? 'queued' : 'failed', 'pre_send_failed',
      willRetry ? 'pre_network_retry' : 'pre_network_attempts_exhausted',
      now, undefined, willRetry ? retryAt : 0
    );
  }

  recoverInterrupted(now = Date.now()): number {
    return this.atomic(() => {
      const rows = this.db.prepare(`
        SELECT id FROM send_intents WHERE state='attempting' AND lease_expires_at <= ? LIMIT 1000
      `).all(now);
      for (const row of rows) {
        const id = readText(readRow(row), 'id');
        this.db.prepare(`
          UPDATE send_attempts SET outcome='uncertain', finished_at=?, failure_code='process_interrupted'
          WHERE intent_id=? AND outcome='attempting'
        `).run(now, id);
        this.db.prepare(`
          UPDATE send_intents SET state='uncertain', lease_expires_at=NULL, updated_at=?
          WHERE id=?
        `).run(now, id);
        this.event(id, 'attempting', 'uncertain', 'process_interrupted', now);
      }
      return rows.length;
    });
  }

  /**
   * WA-AUDIT-06: intents for one chat whose WhatsApp call started at or after `sinceMs`,
   * newest first. Bounded, because the outbound gate only needs the last minute.
   */
  recentNetworkStarts(chatId: string, sinceMs: number, limit = 200): Array<{ intent: SendIntent; networkStartedAt: number }> {
    const rows = this.db.prepare(`
      SELECT i.*, MAX(a.network_started_at) AS gate_network_started_at
      FROM send_intents i JOIN send_attempts a ON a.intent_id = i.id
      WHERE i.chat_id = ? AND a.network_started_at IS NOT NULL AND a.network_started_at >= ?
      GROUP BY i.id ORDER BY gate_network_started_at DESC LIMIT ?
    `).all(chatId, sinceMs, limit);
    return rows.map((row) => {
      const startedAt = readRow(row).gate_network_started_at;
      return { intent: this.rowToIntent(row), networkStartedAt: typeof startedAt === 'number' ? startedAt : 0 };
    });
  }

  /** Count distinct reply turns in retained ledger evidence. The current turn is a replay, not a new slot. */
  countAutopilotReplyTurns(chatId: string, currentMessageId: string, stopAt: number): number {
    const rows = this.db.query<{ source_id: string }, [string, string]>(`
      SELECT source_id FROM send_intents
      WHERE chat_id = ? AND source_kind = 'autopilot' AND state != 'failed'
        AND action_kind IN ('text', 'voice', 'reaction')
        AND created_at >= coalesce((
          SELECT MAX(a.network_started_at)
          FROM send_intents owner JOIN send_attempts a ON a.intent_id = owner.id
          WHERE owner.chat_id = ? AND owner.source_kind IN ('ui', 'draft')
            AND owner.action_kind IN ('text', 'voice')
            AND owner.state IN ('accepted', 'delivered', 'read')
        ), 0)
    `).iterate(chatId, chatId);
    const prefix = `${chatId}:`;
    const seen = new Set<string>();
    for (const row of rows) {
      if (!row.source_id.startsWith(prefix)) continue;
      const turn = /^(.*):(?:part-\d+-of-\d+|voice|reaction)$/.exec(row.source_id.slice(prefix.length))?.[1];
      if (!turn || turn === currentMessageId) continue;
      seen.add(turn);
      if (seen.size >= stopAt) break;
    }
    return seen.size;
  }
}
