/**
 * Per-turn decision traces: the rule trace (#321) and claim-gate verdict (#320) each sent reply
 * renders, plus the claim-trace backfill run ledger. Moved out of db.ts (#270) with no behavior
 * change; SqliteStore keeps these methods as delegates. The tables are still created by db.ts.
 */
import type { Database } from 'bun:sqlite';
import { decodeClaimBackfillRun, decodeClaimGate, decodeRuleTrace, optionalText, sqliteRow, textColumn } from './db-decoders';
import { parseJson } from './sqlite-values';
import type { ClaimBackfillRunRecord, ClaimGateTrace, DecisionRuleTrace } from './types';

export class DecisionTraceStore {
  constructor(private readonly db: Database) {}

  /** Stores one turn's rule trace, keyed by the inbound message that produced it. */
  saveRuleTrace(record: { chatId: string; inboundMessageId: string; trace: DecisionRuleTrace; createdAt: number }) {
    this.db.prepare(`
      INSERT INTO rule_traces (inbound_message_id, chat_id, trace_json, created_at)
      VALUES ($inbound_message_id, $chat_id, $trace_json, $created_at)
      ON CONFLICT(inbound_message_id) DO UPDATE SET
        chat_id = excluded.chat_id,
        trace_json = excluded.trace_json,
        created_at = excluded.created_at;
    `).run({
      $inbound_message_id: record.inboundMessageId,
      $chat_id: record.chatId,
      $trace_json: JSON.stringify(record.trace),
      $created_at: record.createdAt
    });
    // Bounded per chat: the dashboard only ever reads recent turns.
    this.db.prepare(`
      DELETE FROM rule_traces WHERE chat_id = $chat_id AND inbound_message_id NOT IN (
        SELECT inbound_message_id FROM rule_traces WHERE chat_id = $chat_id ORDER BY created_at DESC LIMIT 1000
      );
    `).run({ $chat_id: record.chatId });
  }

  /** The traces for a chat's recent turns, keyed by inbound message id. */
  getRuleTraces(chatId: string, limit: number = 200): Map<string, DecisionRuleTrace> {
    const rows = this.db.query('SELECT inbound_message_id, trace_json FROM rule_traces WHERE chat_id = ? ORDER BY created_at DESC LIMIT ?;')
      .all(chatId, Math.max(1, Math.min(Math.floor(limit) || 200, 1000)));
    const traces = new Map<string, DecisionRuleTrace>();
    for (const row of rows) {
      const record = sqliteRow(row);
      const trace = decodeRuleTrace(parseJson(optionalText(record, 'trace_json')));
      if (trace) traces.set(textColumn(record, 'inbound_message_id'), trace);
    }
    return traces;
  }

  // --- Claim-gate traces (#320) ---

  /** Stores one turn's claim-gate verdict, keyed by the inbound message that produced it.
   * Blocked verdicts persist too: the held draft carries its own copy, and this record is what
   * the sent message renders if the owner approves that draft later. */
  saveClaimGateTrace(record: { chatId: string; inboundMessageId: string; trace: ClaimGateTrace; createdAt: number }) {
    this.db.prepare(`
      INSERT INTO claim_gate_traces (inbound_message_id, chat_id, trace_json, created_at)
      VALUES ($inbound_message_id, $chat_id, $trace_json, $created_at)
      ON CONFLICT(inbound_message_id) DO UPDATE SET
        chat_id = excluded.chat_id,
        trace_json = excluded.trace_json,
        created_at = excluded.created_at;
    `).run({
      $inbound_message_id: record.inboundMessageId,
      $chat_id: record.chatId,
      $trace_json: JSON.stringify(record.trace),
      $created_at: record.createdAt
    });
    // Bounded per chat, like rule traces: the dashboard only ever reads recent turns.
    this.db.prepare(`
      DELETE FROM claim_gate_traces WHERE chat_id = $chat_id AND inbound_message_id NOT IN (
        SELECT inbound_message_id FROM claim_gate_traces WHERE chat_id = $chat_id ORDER BY created_at DESC LIMIT 1000
      );
    `).run({ $chat_id: record.chatId });
  }

  /** The claim-gate verdicts for a chat's recent turns, keyed by inbound message id. */
  getClaimGateTraces(chatId: string, limit: number = 200): Map<string, ClaimGateTrace> {
    const rows = this.db.query('SELECT inbound_message_id, trace_json FROM claim_gate_traces WHERE chat_id = ? ORDER BY created_at DESC LIMIT ?;')
      .all(chatId, Math.max(1, Math.min(Math.floor(limit) || 200, 1000)));
    const traces = new Map<string, ClaimGateTrace>();
    for (const row of rows) {
      const record = sqliteRow(row);
      const trace = decodeClaimGate(parseJson(optionalText(record, 'trace_json')));
      if (trace) traces.set(textColumn(record, 'inbound_message_id'), trace);
    }
    return traces;
  }

  /** #320 backfill audit: appends one run record (counts only) and bounds the ledger. */
  recordClaimBackfillRun(record: ClaimBackfillRunRecord) {
    this.db.prepare(`
      INSERT INTO claim_backfill_runs (id, actor, dry_run, started_at, finished_at, batch_size, cursor, next_cursor, done, counts_json)
      VALUES ($id, $actor, $dry_run, $started_at, $finished_at, $batch_size, $cursor, $next_cursor, $done, $counts_json)
      ON CONFLICT(id) DO NOTHING;
    `).run({
      $id: record.id,
      $actor: record.actor,
      $dry_run: record.dryRun ? 1 : 0,
      $started_at: record.startedAt,
      $finished_at: record.finishedAt,
      $batch_size: record.batchSize,
      $cursor: record.cursor ?? null,
      $next_cursor: record.nextCursor ?? null,
      $done: record.done ? 1 : 0,
      $counts_json: JSON.stringify(record.counts),
    });
    this.db.prepare(`
      DELETE FROM claim_backfill_runs WHERE id NOT IN (
        SELECT id FROM claim_backfill_runs ORDER BY started_at DESC LIMIT 200
      );
    `).run();
  }

  /** The most recent backfill run, when one has ever run. */
  getLatestClaimBackfillRun(): ClaimBackfillRunRecord | undefined {
    return this.listClaimBackfillRuns(1)[0];
  }

  /** Recent backfill runs, newest first. Malformed rows read as absent. */
  listClaimBackfillRuns(limit: number = 20): ClaimBackfillRunRecord[] {
    const rows = this.db.query('SELECT * FROM claim_backfill_runs ORDER BY started_at DESC LIMIT ?;')
      .all(Math.max(1, Math.min(Math.floor(limit) || 20, 200)));
    const runs: ClaimBackfillRunRecord[] = [];
    for (const row of rows) {
      const run = decodeClaimBackfillRun(row);
      if (run) runs.push(run);
    }
    return runs;
  }
}
