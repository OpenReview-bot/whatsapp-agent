import { isRecord } from './sqlite-values';
import { randomUUID } from 'node:crypto';
import { MUTE_EVIDENCE_HORIZON_MS, isTransportClassFailureCode } from '../transport/mute-signal';
import type { RecipientBinding } from '../identity/contact-directory';
import { computeEditRatio } from './draft-outcomes';
import { logEvent } from '../observability/safe-log';
import {
  type DraftOutcome,
  type PersistedSendSummary,
  RECEIPT_BUFFER_MAX_AGE_MS,
  RECEIPT_RANK,
  SENT_STATES,
  type SendActionKind,
  type SendAttempt,
  type SendEvent,
  type SendIntent,
  type SendIntentInput,
  draftPromptStamp,
  isSendState,
  readNumber,
  readRow,
  readState,
  readText,
  roundedAverage,
} from './send-ledger-types';
export {
  RECEIPT_BUFFER_MAX_AGE_MS,
  SENT_STATES,
  STATUS_BROADCAST_JID,
  SendIntentConflictError,
  isValidImageMediaUrl,
  isValidReaction,
  isValidStatusPayload,
} from './send-ledger-types';
export type {
  DraftOutcome,
  PacingRecord,
  PersistedSendSummary,
  SendActionKind,
  SendAttempt,
  SendEvent,
  SendIntent,
  SendIntentInput,
  SendIntentState,
  SendInteractiveIntentInput,
  SendStatusPayload,
  SendTemplateComponent,
  SendTemplateEligibility,
  SendTemplateIntentInput,
  SendTemplatePayload,
} from './send-ledger-types';

import { SendLedgerLifecycle } from './send-ledger-lifecycle';

export class SendLedger extends SendLedgerLifecycle {
  /**
   * #211: one sweep's bounded, fair share of due work. Looks at the oldest
   * `window` due intents and takes them round-robin across chats (each chat
   * keeps its own order), so one chat's backlog cannot starve the others.
   * What does not fit stays queued for the next sweep and is counted.
   */
  dueFair(now = Date.now(), limit = 20, window = 500): { intents: SendIntent[]; deferred: number; windowFull: boolean } {
    // Select on ids and chats only; full payloads (which can carry media) load for the picked few.
    const span = Math.max(limit, window);
    const candidates = this.db.prepare(`
      SELECT id, chat_id FROM send_intents WHERE state='queued' AND next_attempt_at <= ?
      ORDER BY created_at ASC LIMIT ?
    `).all(now, span).flatMap((row) => {
      if (!isRecord(row) || typeof row.id !== 'string' || typeof row.chat_id !== 'string') return [];
      return [{ id: row.id, chatId: row.chat_id }];
    });
    const intents = fairSelect(candidates, limit).flatMap((picked) => {
      const intent = this.getIntent(picked.id);
      return intent ? [intent] : [];
    });
    return { intents, deferred: candidates.length - intents.length, windowFull: candidates.length >= span };
  }

  due(now = Date.now(), limit = 20): SendIntent[] {
    const rows = this.db.prepare(`
      SELECT * FROM send_intents WHERE state='queued' AND next_attempt_at <= ?
      ORDER BY created_at ASC LIMIT ?
    `).all(now, limit);
    return rows.map((r) => this.rowToIntent(r));
  }

  /** Looks up the latest intent matched to a native provider message id in one chat. */
  findByNativeMessageId(chatId: string, nativeMessageId: string): SendIntent | undefined {
    const row = this.db.prepare(`
      SELECT * FROM send_intents WHERE chat_id=? AND native_message_id=?
      ORDER BY created_at DESC LIMIT 1
    `).get(chatId, nativeMessageId);
    return row ? this.rowToIntent(row) : undefined;
  }

  /** Provider failure is terminal only for a correlated, not-yet-read native message. */
  deliveryFailed(chatId: string, nativeMessageId: string, now = Date.now()): SendIntent | undefined {
    if (!chatId || !nativeMessageId) return undefined;
    return this.atomic(() => {
      const row = this.db.prepare(`
        SELECT * FROM send_intents WHERE chat_id=? AND native_message_id=?
        ORDER BY created_at DESC LIMIT 1
      `).get(chatId, nativeMessageId);
      if (!row) {
        this.bufferReceipt(chatId, nativeMessageId, 'failed', now);
        return undefined;
      }
      const intent = this.rowToIntent(row);
      if (intent.state !== 'accepted' && intent.state !== 'delivered') return undefined;
      const updated = this.db.prepare(
        "UPDATE send_intents SET state='failed',updated_at=? WHERE id=? AND state IN ('accepted','delivered')"
      ).run(now, intent.id);
      if (updated.changes !== 1) return undefined;
      this.event(intent.id, intent.state, 'failed', 'provider_delivery_failed', now);
      return this.getIntent(intent.id);
    });
  }

  advanceReceipt(chatId: string, nativeMessageId: string, status: 'sent' | 'delivered' | 'read', now = Date.now()): SendIntent | undefined {
    if (!chatId || !nativeMessageId) return undefined;
    return this.atomic(() => {
      const row = this.db.prepare(`
        SELECT * FROM send_intents WHERE chat_id=? AND native_message_id=?
        ORDER BY created_at DESC LIMIT 1
      `).get(chatId, nativeMessageId);
      if (!row) {
        // #210: the receipt beat the acceptance that records this native id. Keep it until then.
        if (status !== 'sent') this.bufferReceipt(chatId, nativeMessageId, status, now);
        return undefined;
      }
      const intent = this.rowToIntent(row);
      const next = status === 'sent' ? 'accepted' : status;
      const beforeRank = RECEIPT_RANK[intent.state];
      const nextRank = RECEIPT_RANK[next];
      if (beforeRank === undefined || nextRank === undefined || nextRank <= beforeRank) return undefined;
      this.db.prepare('UPDATE send_intents SET state=?, updated_at=? WHERE id=?').run(next, now, intent.id);
      this.event(intent.id, intent.state, next, 'whatsapp_receipt', now);
      return this.getIntent(intent.id);
    });
  }

  /**
   * #210 repair sweep: buffered receipts whose intent has since recorded its native id are applied
   * (covers an acceptance written by a path that did not drain the buffer); receipts older than
   * `maxAgeMs` that still match nothing are dropped. Returns what it did.
   */
  repairReceiptBuffer(now = Date.now(), maxAgeMs = RECEIPT_BUFFER_MAX_AGE_MS): { applied: number; expired: number } {
    return this.atomic(() => {
      const pending = this.db.prepare(`
        SELECT DISTINCT b.chat_id, b.native_message_id, i.id AS intent_id
        FROM send_receipt_buffer b
        JOIN send_intents i ON i.chat_id = b.chat_id AND i.native_message_id = b.native_message_id
        LIMIT 500
      `).all();
      for (const row of pending) this.applyBufferedReceipts(readText(readRow(row), 'intent_id'), now);
      const expired = this.db.prepare('DELETE FROM send_receipt_buffer WHERE received_at < ?').run(now - maxAgeMs).changes;
      return { applied: pending.length, expired };
    });
  }

  /** #210: receipts still waiting for their acceptance, for the inspector and tests. */
  bufferedReceiptCount(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM send_receipt_buffer').get();
    return row === null ? 0 : readNumber(readRow(row), 'n');
  }

  /**
   * Claims a pending draft and records its send in one transaction. A text draft with several
   * `parts` becomes one ordered bubble batch: part 1 keeps the draft's source identity (so
   * outcome and retry lookups are unchanged) and only part 1 quotes the customer's message.
   */
  approveDraft(
    draftId: string, text: string, policyRevision: number, now = Date.now(),
    actionKind: SendActionKind = 'text', recipientBinding?: RecipientBinding, parts?: string[]
  ): { created: boolean; intent?: SendIntent; intents?: SendIntent[] } {
    return this.atomic(() => {
      const result = this.db.prepare('SELECT id, chat_id, incoming_message_id, status, expires_at, proposed_reply, tool_call, confidence, created_at, intent, gate_json, executive, prompt_stamp FROM drafts WHERE id=?').get(draftId);
      if (result === null) return { created: false };
      const row = readRow(result);
      // #415: a held draft past its expiry is terminal and can never become a send.
      const expiresAt = row.expires_at;
      if (readText(row, 'status') === 'pending' && typeof expiresAt === 'number' && expiresAt <= now) {
        this.db.prepare(`UPDATE drafts SET status='expired' WHERE id=? AND status='pending'`).run(draftId);
        this.recordDraftOutcome(row, draftId, 'expired', null, undefined, now);
        return { created: false };
      }
      // #459: an approved draft's send carries the prompt stamp that produced the draft.
      const stamp = draftPromptStamp(row.prompt_stamp);
      const identity: SendIntentInput = {
        sourceKind: 'draft', sourceId: draftId, sourceRevision: 1,
        actionKind, chatId: readText(row, 'chat_id'),
        text, replyToMessageId: readText(row, 'incoming_message_id'), policyRevision,
        recipientBinding,
        ...(stamp ? { promptHash: stamp.hash, promptVersionIds: stamp.versionIds } : {})
      };
      if (readText(row, 'status') !== 'pending') {
        return { created: false, intent: this.getBySource(identity) };
      }
      const updated = this.db.prepare(`
        UPDATE drafts SET status='approved', proposed_reply=? WHERE id=? AND status='pending'
      `).run(text, draftId);
      if (updated.changes !== 1) return { created: false, intent: this.getBySource(identity) };
      const bubbles = actionKind === 'text' ? (parts ?? []).filter((part) => part.trim()) : [];
      // #297: the claim is the owner's label — as-is when the sent text is the
      // proposed text, edited (with its ratio) otherwise. Tool drafts carry no
      // proposed reply to compare, so they record acceptance without a ratio.
      const proposed = readText(row, 'proposed_reply');
      const isToolDraft = row.tool_call !== null && row.tool_call !== undefined;
      const editRatio = isToolDraft ? null : computeEditRatio(proposed, text);
      const outcome = editRatio !== null && editRatio > 0 ? 'accepted_edited' : 'accepted_as_is';
      if (bubbles.length < 2) {
        const intent = this.insertIntent(identity, now);
        this.recordDraftOutcome(row, draftId, outcome, editRatio, intent.id, now);
        return { created: true, intent, intents: [intent] };
      }
      const batchId = randomUUID();
      const intents = bubbles.map((part, ordinal) => this.insertIntent({
        ...identity,
        sourceId: ordinal === 0 ? draftId : `${draftId}:part-${ordinal + 1}-of-${bubbles.length}`,
        text: part,
        replyToMessageId: ordinal === 0 ? identity.replyToMessageId : undefined,
      }, now, { batchId, batchOrdinal: ordinal }));
      this.recordDraftOutcome(row, draftId, outcome, editRatio, intents[0]?.id, now);
      return { created: true, intent: intents[0], intents };
    });
  }

  /**
   * #297: appends the owner's outcome for a draft claim or expiry. A draft saved
   * before outcome recording has no decision row; one is backfilled from the
   * draft row so its label is not lost. Executive drafts never record.
   */
  private recordDraftOutcome(
    row: ReturnType<typeof readRow>, draftId: string,
    outcome: 'accepted_as_is' | 'accepted_edited' | 'expired',
    editRatio: number | null, sendIntentId: string | undefined, now: number
  ): void {
    if (row.executive !== null && row.executive !== undefined) return;
    try {
      const gateParsed: unknown = typeof row.gate_json === 'string' ? JSON.parse(row.gate_json) : null;
      const gate = isRecord(gateParsed) ? gateParsed : null;
      this.draftOutcomes.recordDecision({
        decisionKey: draftId,
        draftId,
        brandId: 'default',
        chatId: readText(row, 'chat_id'),
        inboundMessageId: readText(row, 'incoming_message_id'),
        intent: typeof row.intent === 'string' && row.intent ? row.intent : 'unknown',
        modelConfidence: typeof row.confidence === 'number' ? row.confidence : 0,
        gateAction: typeof gate?.action === 'string' ? gate.action : 'draft',
        gateReason: typeof gate?.reason === 'string' ? gate.reason : 'legacy_draft_backfill',
        matchedRuleId: typeof gate?.matchedRuleId === 'string' ? gate.matchedRuleId : null,
        minConfidence: typeof gate?.minConfidence === 'number' ? gate.minConfidence : undefined,
        agentMode: typeof gate?.agentMode === 'string' ? gate.agentMode : undefined,
        features: { toolDraft: row.tool_call !== null && row.tool_call !== undefined },
        decidedAt: typeof row.created_at === 'number' ? row.created_at : now
      });
      this.draftOutcomes.recordOwnerOutcome({
        decisionKey: draftId, outcome, editRatio, sendIntentId,
        source: 'send_ledger_approve', decidedAt: now
      });
    } catch (err: unknown) {
      logEvent('warn', 'draft_outcome_record_failed', { draft: draftId, error: err instanceof Error ? err.message : 'unknown' });
    }
  }

  draftOutcome(draftId: string): DraftOutcome {
    const draft = this.db.prepare('SELECT status FROM drafts WHERE id=?').get(draftId);
    if (draft === null) return 'dropped';
    const status = readText(readRow(draft), 'status');
    if (status === 'pending') return 'waiting';
    if (status === 'rejected' || status === 'expired') return 'dropped';
    // A send in the draft's retry chain that went out decides, wherever it ran.
    // Otherwise the newest retry decides, because an older send it replaced is no longer offered.
    const states = this.db.prepare(`
      WITH RECURSIVE chain(id, state, depth) AS (
        SELECT id, state, 0 FROM send_intents WHERE source_kind='draft' AND source_id=?
        UNION ALL
        SELECT retry.id, retry.state, chain.depth + 1 FROM send_intents AS retry JOIN chain ON retry.parent_intent_id = chain.id
      )
      SELECT state FROM chain ORDER BY depth DESC
    `).all(draftId).map((row) => readText(readRow(row), 'state'));
    const [newest] = states;
    if (newest === undefined) return status === 'sent' ? 'sent' : 'waiting';
    if (states.some((state) => isSendState(state) && SENT_STATES.has(state))) return 'sent';
    return newest === 'failed' ? 'dropped' : 'waiting';
  }

  getOutstanding(chatId: string): SendIntent[] {
    const rows = this.db.prepare(`
      SELECT parent.* FROM send_intents AS parent
      WHERE parent.chat_id=? AND parent.source_kind!='team' AND parent.state IN ('queued', 'attempting', 'uncertain', 'failed')
        AND NOT EXISTS (
          SELECT 1 FROM send_intents AS retry WHERE retry.parent_intent_id=parent.id
        )
      ORDER BY parent.created_at DESC LIMIT 100
    `).all(chatId);
    return rows.map((row) => this.rowToIntent(row));
  }

  /** Read-only aggregate with no message, recipient, source or native IDs. */
  getDiagnosticsSummary(now = Date.now()): PersistedSendSummary {
    // BEGIN DEFERRED shares one read snapshot across both aggregates while
    // allowing WAL writers on other connections to continue independently.
    return this.atomic<PersistedSendSummary>(() => {
      const states: PersistedSendSummary['states'] = {
        queued: 0, attempting: 0, accepted: 0, delivered: 0,
        read: 0, uncertain: 0, failed: 0, superseded: 0
      };
      const rows = this.db.prepare('SELECT state, COUNT(*) AS count FROM send_intents GROUP BY state')
        .all().map(readRow);
      for (const row of rows) {
        if (isSendState(row.state)) {
          states[row.state] = readNumber(row, 'count');
        }
      }
      const oldest = readRow(this.db.prepare("SELECT MIN(updated_at) AS at FROM send_intents WHERE state='uncertain'")
        .get());
      const delay = readRow(this.db.prepare(`
        SELECT COUNT(*) AS samples,
          AVG(CAST(json_extract(payload_json, '$.pacing.sampledDelayMs') AS REAL)) AS avg_sampled,
          AVG(CAST(json_extract(payload_json, '$.pacing.actualLatencyMs') AS REAL)) AS avg_actual
        FROM send_intents
        WHERE json_extract(payload_json, '$.pacing.actualLatencyMs') IS NOT NULL
      `).get());
      return {
        source: 'sqlite_send_ledger',
        totalIntents: Object.values(states).reduce((total, count) => total + count, 0),
        states,
        oldestUncertainAgeMs: oldest.at === null ? 0 : Math.max(0, now - readNumber(oldest, 'at')),
        replyDelay: {
          samples: readNumber(delay, 'samples'),
          avgSampledMs: roundedAverage(delay.avg_sampled),
          avgActualMs: roundedAverage(delay.avg_actual)
        }
      };
    }, 'deferred');
  }

  /**
   * #451: mute-watchdog evidence. Unacked sends are intents whose latest
   * attempt reached the transport (network started) but never produced an
   * acceptance — still `attempting` past their lease, or `uncertain`. An
   * `accepted` intent got a native message id from the transport (server
   * acknowledgement), so it never counts: a recipient phone that is off
   * leaves sends accepted-but-undelivered, which is not a dead socket.
   * Transport failures are uncertain attempts whose failure code classifies
   * as transport/meta-side (the Meta mute variant's evidence).
   */
  getMuteEvidence(now = Date.now()): {
    sends: { sentAt: number; ackLevel: 0 }[];
    transportFailures: { failedAt: number }[];
  } {
    const since = now - MUTE_EVIDENCE_HORIZON_MS;
    const unacked = this.db.prepare(`
      SELECT MAX(a.network_started_at) AS sent_at
      FROM send_intents AS i
      JOIN send_attempts AS a ON a.intent_id = i.id
      WHERE i.state IN ('attempting', 'uncertain')
        AND a.network_started_at IS NOT NULL
        AND a.network_started_at >= ?
      GROUP BY i.id
      ORDER BY sent_at ASC
      LIMIT 200
    `).all(since).map(readRow);
    const failures = this.db.prepare(`
      SELECT failure_code, finished_at FROM send_attempts
      WHERE outcome = 'uncertain' AND network_started_at IS NOT NULL
        AND finished_at IS NOT NULL AND finished_at >= ?
      ORDER BY finished_at ASC
      LIMIT 500
    `).all(since).map(readRow);
    return {
      sends: unacked.map((row) => ({ sentAt: readNumber(row, 'sent_at'), ackLevel: 0 as const })),
      transportFailures: failures
        .filter((row) => isTransportClassFailureCode(typeof row.failure_code === 'string' ? row.failure_code : undefined))
        .map((row) => ({ failedAt: readNumber(row, 'finished_at') })),
    };
  }

  getAttempts(id: string): SendAttempt[] {
    const rows = this.db.prepare('SELECT * FROM (SELECT * FROM send_attempts WHERE intent_id=? ORDER BY started_at DESC, id DESC LIMIT 100) ORDER BY started_at ASC, id ASC').all(id);
    return rows.map(value => {
      const row = readRow(value);
      const { outcome } = row;
      if (outcome !== 'attempting' && outcome !== 'accepted' &&
          outcome !== 'pre_send_failed' && outcome !== 'uncertain') throw new Error('Invalid send attempt outcome');
      return {
        id: readText(row, 'id'), intentId: readText(row, 'intent_id'), leaseOwner: readText(row, 'lease_owner'),
        startedAt: readNumber(row, 'started_at'),
        networkStartedAt: row.network_started_at === null ? undefined : readNumber(row, 'network_started_at'),
        finishedAt: row.finished_at === null ? undefined : readNumber(row, 'finished_at'),
        outcome, failureCode: row.failure_code === null ? undefined : readText(row, 'failure_code'),
        traceId: readText(row, 'trace_id')
      };
    });
  }

  getLastAttempts(intentIds: string[]): Map<string, number> {
    const map = new Map<string, number>();
    if (intentIds.length === 0) return map;
    const placeholders = intentIds.map(() => '?').join(',');
    const rows = this.db.prepare(`
      SELECT intent_id, MAX(started_at) as last_started
      FROM send_attempts
      WHERE intent_id IN (${placeholders})
      GROUP BY intent_id
    `).all(...intentIds).map(readRow);
    for (const row of rows) {
      map.set(readText(row, 'intent_id'), readNumber(row, 'last_started'));
    }
    return map;
  }

  getEvents(id: string): SendEvent[] {
    const rows = this.db.prepare('SELECT * FROM (SELECT *, rowid AS event_order FROM send_intent_events WHERE intent_id=? ORDER BY created_at DESC, rowid DESC LIMIT 100) ORDER BY created_at ASC, event_order ASC').all(id).map(readRow);
    return rows.map(row => ({
      id: readText(row, 'id'), intentId: readText(row, 'intent_id'),
      fromState: row.from_state === null ? undefined : readState(row.from_state),
      toState: readState(row.to_state), reason: readText(row, 'reason'), createdAt: readNumber(row, 'created_at')
    }));
  }

  closeForTesting(): void {
    this.db.close();
  }
}

/**
 * #211: round-robin over chats in order of each chat's oldest intent, one
 * intent per chat per round, keeping each chat's own order. Input must be
 * oldest first.
 */
export function fairSelect<T extends { chatId: string }>(intents: readonly T[], limit: number): T[] {
  const byChat = new Map<string, T[]>();
  for (const intent of intents) {
    const queue = byChat.get(intent.chatId);
    if (queue) queue.push(intent);
    else byChat.set(intent.chatId, [intent]);
  }
  const queues = [...byChat.values()];
  const picked: T[] = [];
  for (let round = 0; picked.length < limit; round++) {
    let progressed = false;
    for (const queue of queues) {
      const next = queue[round];
      if (next === undefined) continue;
      progressed = true;
      picked.push(next);
      if (picked.length >= limit) break;
    }
    if (!progressed) break;
  }
  return picked;
}
