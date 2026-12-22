import type { Database } from 'bun:sqlite';
import { isRecord, readSqliteNumber, readSqliteRow, readSqliteText, sqliteTransaction } from '../domain/sqlite-values';
import { describeErrorDetail, logEvent, type SafeLogValue } from '../observability/safe-log';
import type { DiagnosticsCore } from '../observability/diagnostics-core';
import {
  resolveRetentionPolicy,
  retentionCutoffs,
  type ResolvedRetentionPolicy,
  type RetentionCutoffs,
  type RetentionTableName,
} from './retention-policy';

/**
 * #452: batched retention sweeps for the operational ledgers.
 *
 * DeskcommCRM's sweep discipline, adapted to local SQLite: candidates are
 * paged by a (timestamp, id) cursor in batches of at most `batchSize`, each
 * batch commits in its own short transaction, and a per-run row budget bounds
 * the work so a years-old backlog drains over several runs instead of locking
 * the database once. Every table empties before it deletes. A failed batch
 * stops that table only: the report carries the partial counts and the error,
 * the sweep is marked failed, and the diagnostics scheduler worker degrades —
 * a failure is never reported as "0 deleted".
 *
 * Guards that keep live work untouchable:
 * - inbound jobs: only completed/failed rows; pending and claimed never match.
 * - send intents: only accepted/delivered/read/failed; queued, attempting and
 *   uncertain are in flight and never match. Team intents are never emptied.
 * - events and attempts: deleted only behind a terminal or absent parent.
 * - webhook archive: received/accepted rows are live replay work.
 * - idempotency receipts: deleted only once expired and aged past the window.
 * - erased send intents (payload `{"erased":true}`) are never rewritten.
 */

export type RetentionTableStatus = 'ok' | 'skipped' | 'failed' | 'budget_exhausted';

export interface RetentionTableResult {
  readonly table: RetentionTableName;
  readonly status: RetentionTableStatus;
  readonly emptied: number;
  readonly deleted: number;
  /** Child rows removed with a deleted parent (send attempts/events of deleted intents). */
  readonly cascaded: number;
  readonly skippedRows: number;
  readonly batches: number;
  readonly error?: string;
  readonly reason?: string;
}

export interface RetentionSweepReport {
  readonly ok: boolean;
  readonly disabled: boolean;
  readonly dryRun: boolean;
  readonly startedAt: number;
  readonly finishedAt: number;
  readonly durationMs: number;
  readonly budgetRows: number;
  readonly budgetUsed: number;
  readonly budgetExhausted: boolean;
  readonly freelistBytesBefore: number;
  readonly freelistBytesAfter: number;
  readonly dbBytes: number;
  readonly tables: readonly RetentionTableResult[];
}

export interface RetentionSweepOptions {
  readonly now?: number;
  readonly dryRun?: boolean;
  readonly diagnostics?: DiagnosticsCore;
  readonly onEvent?: (event: string, fields: Record<string, SafeLogValue>) => void;
}

export interface StorageTableSize {
  readonly name: string;
  readonly bytes: number;
  readonly rows: number;
}

export interface StorageSizes {
  readonly dbSizeBytes: number;
  readonly freelistBytes: number;
  readonly pageCount: number;
  readonly pageSize: number;
  readonly tables: readonly StorageTableSize[];
}

interface Cursor {
  readonly ts: number;
  readonly id: string;
}

interface CandidateRow {
  readonly id: string;
  readonly ts: number;
  readonly payload?: string;
}

interface EmptyOutcome {
  readonly emptied: number;
  readonly skippedRows: number;
}

interface DeleteOutcome {
  readonly deleted: number;
  readonly cascaded: number;
}

interface TableSweepDef {
  readonly table: RetentionTableName;
  readonly selectEmpty?: (db: Database, cutoffs: RetentionCutoffs, now: number, cursor: Cursor | null, limit: number) => CandidateRow[];
  readonly applyEmpty?: (db: Database, rows: readonly CandidateRow[], now: number, cutoffs: RetentionCutoffs) => EmptyOutcome;
  readonly countEmpty?: (db: Database, cutoffs: RetentionCutoffs, now: number) => number;
  readonly selectDelete: (db: Database, cutoffs: RetentionCutoffs, now: number, cursor: Cursor | null, limit: number) => CandidateRow[];
  readonly applyDelete: (db: Database, rows: readonly CandidateRow[], now: number, cutoffs: RetentionCutoffs) => DeleteOutcome;
  readonly countDelete: (db: Database, cutoffs: RetentionCutoffs, now: number) => number;
}

const TERMINAL_SEND_STATES = "('accepted', 'delivered', 'read', 'failed', 'superseded')";
const LIVE_SEND_STATES = "('queued', 'attempting', 'uncertain')";
const DELIVERY_ERROR_KEEP_CHARS = 512;
const RECEIPT_WRITER_TTL_MS = 86_400_000;

function tableExists(db: Database, table: string): boolean {
  // Bun's .get() returns null (not undefined) when no row matches.
  const row = db.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  return row !== null && row !== undefined;
}

function columnNames(db: Database, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all();
  return new Set(rows.map((row) => readSqliteText(readSqliteRow(row), 'name')));
}

function countWhere(db: Database, sql: string, params: readonly number[]): number {
  const row = db.prepare(sql).get(...params);
  return row === null || row === undefined ? 0 : readSqliteNumber(readSqliteRow(row), 'c');
}

/** Cursor predicate shared by every candidate select: strictly after (ts, id). */
function afterCursor(column: string, cursor: Cursor | null): { clause: string; params: Array<number | string> } {
  if (!cursor) return { clause: '', params: [] };
  return { clause: ` AND (${column} > ? OR (${column} = ? AND id > ?))`, params: [cursor.ts, cursor.ts, cursor.id] };
}

function candidateRows(rows: unknown[], payloadColumn?: string): CandidateRow[] {
  return rows.map((value) => {
    const row = readSqliteRow(value);
    return {
      id: readSqliteText(row, 'id'),
      ts: readSqliteNumber(row, 'ts'),
      ...(payloadColumn ? { payload: readSqliteText(row, payloadColumn) } : {}),
    };
  });
}

function idList(rows: readonly CandidateRow[]): string[] {
  return rows.map((row) => row.id);
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => '?').join(', ');
}

function parsePayload(payload: string | undefined): Record<string, unknown> | undefined {
  if (payload === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(payload);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

const inboundJobsSweep: TableSweepDef = {
  table: 'inbound_jobs',
  selectEmpty(db, cutoffs, _now, cursor, limit) {
    const after = afterCursor('updated_at', cursor);
    const rows = db.prepare(`
      SELECT id, updated_at AS ts, payload_json FROM inbound_jobs
      WHERE ((state = 'completed' AND updated_at < ?) OR (state = 'failed' AND updated_at < ?))
        AND instr(payload_json, '"mediaBuffer"') > 0
        AND instr(payload_json, '"retentionEmptiedAt"') = 0${after.clause}
      ORDER BY updated_at ASC, id ASC LIMIT ?
    `).all(cutoffs.emptyBefore ?? 0, cutoffs.emptyFailedBefore ?? cutoffs.emptyBefore ?? 0, ...after.params, limit);
    return candidateRows(rows, 'payload_json');
  },
  applyEmpty(db, rows, now) {
    let emptied = 0;
    let skippedRows = 0;
    const update = db.prepare("UPDATE inbound_jobs SET payload_json = ? WHERE id = ? AND state IN ('completed', 'failed')");
    for (const row of rows) {
      const payload = parsePayload(row.payload);
      if (!payload || payload.mediaBuffer === undefined) {
        skippedRows++;
        continue;
      }
      delete payload.mediaBuffer;
      payload.retentionEmptiedAt = now;
      const changed = update.run(JSON.stringify(payload), row.id);
      if (changed.changes === 1) emptied++;
      else skippedRows++;
    }
    return { emptied, skippedRows };
  },
  countEmpty(db, cutoffs, _now) {
    return countWhere(db, `
      SELECT COUNT(*) AS c FROM inbound_jobs
      WHERE ((state = 'completed' AND updated_at < ?) OR (state = 'failed' AND updated_at < ?))
        AND instr(payload_json, '"mediaBuffer"') > 0 AND instr(payload_json, '"retentionEmptiedAt"') = 0
    `, [cutoffs.emptyBefore ?? 0, cutoffs.emptyFailedBefore ?? cutoffs.emptyBefore ?? 0]);
  },
  selectDelete(db, cutoffs, _now, cursor, limit) {
    const after = afterCursor('updated_at', cursor);
    const rows = db.prepare(`
      SELECT id, updated_at AS ts FROM inbound_jobs
      WHERE state IN ('completed', 'failed') AND updated_at < ?${after.clause}
      ORDER BY updated_at ASC, id ASC LIMIT ?
    `).all(cutoffs.deleteBefore, ...after.params, limit);
    return candidateRows(rows);
  },
  applyDelete(db, rows, _now, cutoffs) {
    if (rows.length === 0) return { deleted: 0, cascaded: 0 };
    const changed = db.prepare(`
      DELETE FROM inbound_jobs WHERE id IN (${placeholders(rows.length)})
        AND state IN ('completed', 'failed') AND updated_at < ?
    `).run(...idList(rows), cutoffs.deleteBefore);
    return { deleted: changed.changes, cascaded: 0 };
  },
  countDelete(db, cutoffs, _now) {
    return countWhere(db, "SELECT COUNT(*) AS c FROM inbound_jobs WHERE state IN ('completed', 'failed') AND updated_at < ?", [cutoffs.deleteBefore]);
  },
};

function parentTerminalGuard(db: Database, parentTable: string, childKey: string, liveStates: string): string {
  if (!tableExists(db, parentTable)) return '';
  return ` AND NOT EXISTS (SELECT 1 FROM ${parentTable} p WHERE p.id = ${childKey} AND p.state IN ${liveStates})`;
}

const inboundJobEventsSweep: TableSweepDef = {
  table: 'inbound_job_events',
  selectDelete(db, cutoffs, _now, cursor, limit) {
    const after = afterCursor('created_at', cursor);
    const guard = parentTerminalGuard(db, 'inbound_jobs', 'inbound_job_events.job_id', "('pending', 'claimed')");
    const rows = db.prepare(`
      SELECT id, created_at AS ts FROM inbound_job_events
      WHERE created_at < ?${guard}${after.clause}
      ORDER BY created_at ASC, id ASC LIMIT ?
    `).all(cutoffs.deleteBefore, ...after.params, limit);
    return candidateRows(rows);
  },
  applyDelete(db, rows, _now, cutoffs) {
    if (rows.length === 0) return { deleted: 0, cascaded: 0 };
    const guard = parentTerminalGuard(db, 'inbound_jobs', 'inbound_job_events.job_id', "('pending', 'claimed')");
    const changed = db.prepare(`
      DELETE FROM inbound_job_events WHERE id IN (${placeholders(rows.length)}) AND created_at < ?${guard}
    `).run(...idList(rows), cutoffs.deleteBefore);
    return { deleted: changed.changes, cascaded: 0 };
  },
  countDelete(db, cutoffs, _now) {
    const guard = parentTerminalGuard(db, 'inbound_jobs', 'inbound_job_events.job_id', "('pending', 'claimed')");
    return countWhere(db, `SELECT COUNT(*) AS c FROM inbound_job_events WHERE created_at < ?${guard}`, [cutoffs.deleteBefore]);
  },
};

const sendIntentsSweep: TableSweepDef = {
  table: 'send_intents',
  selectEmpty(db, cutoffs, _now, cursor, limit) {
    const after = afterCursor('updated_at', cursor);
    const rows = db.prepare(`
      SELECT id, updated_at AS ts, payload_json FROM send_intents
      WHERE state IN ${TERMINAL_SEND_STATES} AND source_kind <> 'team' AND updated_at < ?
        AND instr(payload_json, '"retentionEmptiedAt"') = 0${after.clause}
      ORDER BY updated_at ASC, id ASC LIMIT ?
    `).all(cutoffs.emptyBefore ?? 0, ...after.params, limit);
    return candidateRows(rows, 'payload_json');
  },
  applyEmpty(db, rows, now) {
    let emptied = 0;
    let skippedRows = 0;
    const update = db.prepare(`
      UPDATE send_intents SET payload_json = ? WHERE id = ?
        AND state IN ${TERMINAL_SEND_STATES} AND source_kind <> 'team'
    `);
    for (const row of rows) {
      const payload = parsePayload(row.payload);
      // Erasure wins: the marker payload is never rewritten, let alone refilled.
      if (!payload || payload.erased === true || typeof payload.text !== 'string') {
        skippedRows++;
        continue;
      }
      const reclaimed = payload.text !== '' || payload.stickerBase64 !== undefined || payload.template !== undefined || payload.mediaUrl !== undefined || payload.media !== undefined || payload.interactive !== undefined || payload.status !== undefined || payload.poll !== undefined || payload.imageBase64 !== undefined || payload.location !== undefined || payload.contact !== undefined || payload.live !== undefined;
      payload.text = '';
      delete payload.stickerBase64;
      delete payload.template;
      delete payload.mediaUrl;
      delete payload.media;
      delete payload.interactive;
      delete payload.poll;
      delete payload.imageBase64;
      // #498: coordinates and contact-card details empty with the rest of the payload.
      delete payload.location;
      delete payload.contact;
      // #504: live-share coordinates are the owner's own trail — same treatment.
      delete payload.live;
      delete payload.transportAccountId;
      delete payload.status;
      payload.retentionEmptiedAt = now;
      const changed = update.run(JSON.stringify(payload), row.id);
      if (changed.changes === 1 && reclaimed) emptied++;
      else skippedRows++;
    }
    return { emptied, skippedRows };
  },
  countEmpty(db, cutoffs, _now) {
    return countWhere(db, `
      SELECT COUNT(*) AS c FROM send_intents
      WHERE state IN ${TERMINAL_SEND_STATES} AND source_kind <> 'team' AND updated_at < ?
        AND instr(payload_json, '"retentionEmptiedAt"') = 0
    `, [cutoffs.emptyBefore ?? 0]);
  },
  selectDelete(db, cutoffs, _now, cursor, limit) {
    const after = afterCursor('updated_at', cursor);
    const rows = db.prepare(`
      SELECT id, updated_at AS ts FROM send_intents
      WHERE state IN ${TERMINAL_SEND_STATES} AND updated_at < ?${after.clause}
      ORDER BY updated_at ASC, id ASC LIMIT ?
    `).all(cutoffs.deleteBefore, ...after.params, limit);
    return candidateRows(rows);
  },
  applyDelete(db, rows, _now, cutoffs) {
    if (rows.length === 0) return { deleted: 0, cascaded: 0 };
    const ids = idList(rows);
    const marks = placeholders(ids.length);
    let cascaded = 0;
    if (tableExists(db, 'send_attempts')) {
      cascaded += db.prepare(`DELETE FROM send_attempts WHERE intent_id IN (${marks})`).run(...ids).changes;
    }
    if (tableExists(db, 'send_intent_events')) {
      cascaded += db.prepare(`DELETE FROM send_intent_events WHERE intent_id IN (${marks})`).run(...ids).changes;
    }
    const changed = db.prepare(`
      DELETE FROM send_intents WHERE id IN (${marks}) AND state IN ${TERMINAL_SEND_STATES} AND updated_at < ?
    `).run(...ids, cutoffs.deleteBefore);
    return { deleted: changed.changes, cascaded };
  },
  countDelete(db, cutoffs, _now) {
    return countWhere(db, `SELECT COUNT(*) AS c FROM send_intents WHERE state IN ${TERMINAL_SEND_STATES} AND updated_at < ?`, [cutoffs.deleteBefore]);
  },
};

const sendAttemptsSweep: TableSweepDef = {
  table: 'send_attempts',
  selectDelete(db, cutoffs, _now, cursor, limit) {
    const after = afterCursor('started_at', cursor);
    const guard = parentTerminalGuard(db, 'send_intents', 'send_attempts.intent_id', LIVE_SEND_STATES);
    const rows = db.prepare(`
      SELECT id, started_at AS ts FROM send_attempts
      WHERE started_at < ?${guard}${after.clause}
      ORDER BY started_at ASC, id ASC LIMIT ?
    `).all(cutoffs.deleteBefore, ...after.params, limit);
    return candidateRows(rows);
  },
  applyDelete(db, rows, _now, cutoffs) {
    if (rows.length === 0) return { deleted: 0, cascaded: 0 };
    const guard = parentTerminalGuard(db, 'send_intents', 'send_attempts.intent_id', LIVE_SEND_STATES);
    const changed = db.prepare(`
      DELETE FROM send_attempts WHERE id IN (${placeholders(rows.length)}) AND started_at < ?${guard}
    `).run(...idList(rows), cutoffs.deleteBefore);
    return { deleted: changed.changes, cascaded: 0 };
  },
  countDelete(db, cutoffs, _now) {
    const guard = parentTerminalGuard(db, 'send_intents', 'send_attempts.intent_id', LIVE_SEND_STATES);
    return countWhere(db, `SELECT COUNT(*) AS c FROM send_attempts WHERE started_at < ?${guard}`, [cutoffs.deleteBefore]);
  },
};

const sendIntentEventsSweep: TableSweepDef = {
  table: 'send_intent_events',
  selectDelete(db, cutoffs, _now, cursor, limit) {
    const after = afterCursor('created_at', cursor);
    const guard = parentTerminalGuard(db, 'send_intents', 'send_intent_events.intent_id', LIVE_SEND_STATES);
    const rows = db.prepare(`
      SELECT id, created_at AS ts FROM send_intent_events
      WHERE created_at < ?${guard}${after.clause}
      ORDER BY created_at ASC, id ASC LIMIT ?
    `).all(cutoffs.deleteBefore, ...after.params, limit);
    return candidateRows(rows);
  },
  applyDelete(db, rows, _now, cutoffs) {
    if (rows.length === 0) return { deleted: 0, cascaded: 0 };
    const guard = parentTerminalGuard(db, 'send_intents', 'send_intent_events.intent_id', LIVE_SEND_STATES);
    const changed = db.prepare(`
      DELETE FROM send_intent_events WHERE id IN (${placeholders(rows.length)}) AND created_at < ?${guard}
    `).run(...idList(rows), cutoffs.deleteBefore);
    return { deleted: changed.changes, cascaded: 0 };
  },
  countDelete(db, cutoffs, _now) {
    const guard = parentTerminalGuard(db, 'send_intents', 'send_intent_events.intent_id', LIVE_SEND_STATES);
    return countWhere(db, `SELECT COUNT(*) AS c FROM send_intent_events WHERE created_at < ?${guard}`, [cutoffs.deleteBefore]);
  },
};

// #453 introduces a durable outbox. The legacy table has no state and
// records terminal attempts only; on the new schema, live retries are retained.
function crmDeliveryTerminalGuard(db: Database): string {
  return columnNames(db, 'crm_webhook_deliveries').has('state') ? " AND state IN ('delivered', 'dead')" : '';
}

const crmDeliveriesSweep: TableSweepDef = {
  table: 'crm_webhook_deliveries',
  selectEmpty(db, cutoffs, _now, cursor, limit) {
    const after = afterCursor('created_at', cursor);
    const rows = db.prepare(`
      SELECT id, created_at AS ts FROM crm_webhook_deliveries
      WHERE created_at < ? AND error IS NOT NULL AND length(error) > ?${crmDeliveryTerminalGuard(db)}${after.clause}
      ORDER BY created_at ASC, id ASC LIMIT ?
    `).all(cutoffs.emptyBefore ?? 0, DELIVERY_ERROR_KEEP_CHARS, ...after.params, limit);
    return candidateRows(rows);
  },
  applyEmpty(db, rows) {
    if (rows.length === 0) return { emptied: 0, skippedRows: 0 };
    const changed = db.prepare(`
      UPDATE crm_webhook_deliveries SET error = substr(error, 1, ?)
      WHERE id IN (${placeholders(rows.length)}) AND error IS NOT NULL AND length(error) > ?${crmDeliveryTerminalGuard(db)}
    `).run(DELIVERY_ERROR_KEEP_CHARS, ...idList(rows), DELIVERY_ERROR_KEEP_CHARS);
    return { emptied: changed.changes, skippedRows: rows.length - changed.changes };
  },
  countEmpty(db, cutoffs, _now) {
    return countWhere(db, `SELECT COUNT(*) AS c FROM crm_webhook_deliveries WHERE created_at < ? AND error IS NOT NULL AND length(error) > ?${crmDeliveryTerminalGuard(db)}`, [cutoffs.emptyBefore ?? 0, DELIVERY_ERROR_KEEP_CHARS]);
  },
  selectDelete(db, cutoffs, _now, cursor, limit) {
    const after = afterCursor('created_at', cursor);
    const rows = db.prepare(`
      SELECT id, created_at AS ts FROM crm_webhook_deliveries
      WHERE created_at < ?${crmDeliveryTerminalGuard(db)}${after.clause}
      ORDER BY created_at ASC, id ASC LIMIT ?
    `).all(cutoffs.deleteBefore, ...after.params, limit);
    return candidateRows(rows);
  },
  applyDelete(db, rows, _now, cutoffs) {
    if (rows.length === 0) return { deleted: 0, cascaded: 0 };
    const changed = db.prepare(`DELETE FROM crm_webhook_deliveries WHERE id IN (${placeholders(rows.length)}) AND created_at < ?${crmDeliveryTerminalGuard(db)}`)
      .run(...idList(rows), cutoffs.deleteBefore);
    return { deleted: changed.changes, cascaded: 0 };
  },
  countDelete(db, cutoffs, _now) {
    return countWhere(db, `SELECT COUNT(*) AS c FROM crm_webhook_deliveries WHERE created_at < ?${crmDeliveryTerminalGuard(db)}`, [cutoffs.deleteBefore]);
  },
};

const webhookArchiveSweep: TableSweepDef = {
  table: 'webhook_archive',
  selectEmpty(db, cutoffs, _now, cursor, limit) {
    const after = afterCursor('received_at', cursor);
    const rows = db.prepare(`
      SELECT id, received_at AS ts FROM webhook_archive
      WHERE raw_body <> '' AND (
        (status = 'processed' AND COALESCE(processed_at, received_at) < ?)
        OR (status IN ('dead', 'error') AND received_at < ?)
      )${after.clause}
      ORDER BY received_at ASC, id ASC LIMIT ?
    `).all(cutoffs.emptyBefore ?? 0, cutoffs.emptyFailedBefore ?? cutoffs.emptyBefore ?? 0, ...after.params, limit);
    return candidateRows(rows);
  },
  applyEmpty(db, rows) {
    if (rows.length === 0) return { emptied: 0, skippedRows: 0 };
    const changed = db.prepare(`
      UPDATE webhook_archive SET raw_body = '' WHERE id IN (${placeholders(rows.length)})
        AND raw_body <> '' AND status IN ('processed', 'dead', 'error')
    `).run(...idList(rows));
    return { emptied: changed.changes, skippedRows: rows.length - changed.changes };
  },
  countEmpty(db, cutoffs, _now) {
    return countWhere(db, `
      SELECT COUNT(*) AS c FROM webhook_archive
      WHERE raw_body <> '' AND (
        (status = 'processed' AND COALESCE(processed_at, received_at) < ?)
        OR (status IN ('dead', 'error') AND received_at < ?))
    `, [cutoffs.emptyBefore ?? 0, cutoffs.emptyFailedBefore ?? cutoffs.emptyBefore ?? 0]);
  },
  selectDelete(db, cutoffs, _now, cursor, limit) {
    const after = afterCursor('received_at', cursor);
    const rows = db.prepare(`
      SELECT id, received_at AS ts FROM webhook_archive
      WHERE status IN ('processed', 'dead', 'error') AND COALESCE(processed_at, received_at) < ?${after.clause}
      ORDER BY received_at ASC, id ASC LIMIT ?
    `).all(cutoffs.deleteBefore, ...after.params, limit);
    return candidateRows(rows);
  },
  applyDelete(db, rows, _now, cutoffs) {
    if (rows.length === 0) return { deleted: 0, cascaded: 0 };
    const predicate = `id IN (${placeholders(rows.length)})
        AND status IN ('processed', 'dead', 'error') AND COALESCE(processed_at, received_at) < ?`;
    const params = [...idList(rows), cutoffs.deleteBefore];
    const cascaded = tableExists(db, 'webhook_archive_contacts')
      ? db.prepare(`DELETE FROM webhook_archive_contacts WHERE archive_id IN (SELECT id FROM webhook_archive WHERE ${predicate})`).run(...params).changes
      : 0;
    const changed = db.prepare(`DELETE FROM webhook_archive WHERE ${predicate}`).run(...params);
    return { deleted: changed.changes, cascaded };
  },
  countDelete(db, cutoffs, _now) {
    return countWhere(db, "SELECT COUNT(*) AS c FROM webhook_archive WHERE status IN ('processed', 'dead', 'error') AND COALESCE(processed_at, received_at) < ?", [cutoffs.deleteBefore]);
  },
};

/**
 * Receipts (#454) carry the writer's own expires_at. Retention deletes a
 * receipt only once it is expired AND aged past the policy window, so the
 * floor can never shorten replay protection the writer promised. Tables
 * without a created_at column fall back to expiry plus the grace beyond the
 * writer's 24h TTL.
 */
function receiptDeletePredicate(db: Database, cutoffs: RetentionCutoffs, now: number): { clause: string; params: number[] } {
  if (columnNames(db, 'idempotency_receipts').has('created_at')) {
    return { clause: 'expires_at <= ? AND created_at < ?', params: [now, cutoffs.deleteBefore] };
  }
  const graceMs = Math.max(0, (now - cutoffs.deleteBefore) - RECEIPT_WRITER_TTL_MS);
  return { clause: 'expires_at < ?', params: [now - graceMs] };
}

const idempotencyReceiptsSweep: TableSweepDef = {
  table: 'idempotency_receipts',
  selectDelete(db, cutoffs, now, cursor, limit) {
    const after = cursor
      ? { clause: ' AND (expires_at > ? OR (expires_at = ? AND rowid > ?))', params: [cursor.ts, cursor.ts, Number(cursor.id)] as Array<number | string> }
      : { clause: '', params: [] as Array<number | string> };
    const predicate = receiptDeletePredicate(db, cutoffs, now);
    const rows = db.prepare(`
      SELECT CAST(rowid AS TEXT) AS id, expires_at AS ts FROM idempotency_receipts
      WHERE ${predicate.clause}${after.clause}
      ORDER BY expires_at ASC, rowid ASC LIMIT ?
    `).all(...predicate.params, ...after.params, limit);
    return candidateRows(rows);
  },
  applyDelete(db, rows, now, cutoffs) {
    if (rows.length === 0) return { deleted: 0, cascaded: 0 };
    const predicate = receiptDeletePredicate(db, cutoffs, now);
    const changed = db.prepare(`
      DELETE FROM idempotency_receipts WHERE rowid IN (${placeholders(rows.length)}) AND ${predicate.clause}
    `).run(...rows.map((row) => Number(row.id)), ...predicate.params);
    return { deleted: changed.changes, cascaded: 0 };
  },
  countDelete(db, cutoffs, now) {
    const predicate = receiptDeletePredicate(db, cutoffs, now);
    return countWhere(db, `SELECT COUNT(*) AS c FROM idempotency_receipts WHERE ${predicate.clause}`, predicate.params);
  },
};

const SWEEPS: Readonly<Record<RetentionTableName, TableSweepDef>> = {
  inbound_jobs: inboundJobsSweep,
  inbound_job_events: inboundJobEventsSweep,
  send_intents: sendIntentsSweep,
  send_attempts: sendAttemptsSweep,
  send_intent_events: sendIntentEventsSweep,
  crm_webhook_deliveries: crmDeliveriesSweep,
  webhook_archive: webhookArchiveSweep,
  idempotency_receipts: idempotencyReceiptsSweep,
};

/** Children before parents, so a deleted intent never orphans its attempts or events mid-run. */
const SWEEP_ORDER: readonly RetentionTableName[] = [
  'inbound_jobs',
  'inbound_job_events',
  'send_attempts',
  'send_intent_events',
  'send_intents',
  'crm_webhook_deliveries',
  'webhook_archive',
  'idempotency_receipts',
];

function pragmaNumber(db: Database, pragma: string, field: string): number {
  try {
    const row = db.prepare(`PRAGMA ${pragma}`).get();
    return row === null || row === undefined ? 0 : readSqliteNumber(readSqliteRow(row), field);
  } catch {
    return 0;
  }
}

function freelistBytes(db: Database): number {
  return pragmaNumber(db, 'freelist_count', 'freelist_count') * pragmaNumber(db, 'page_size', 'page_size');
}

interface StepTally {
  emptied: number;
  deleted: number;
  cascaded: number;
  skippedRows: number;
  batches: number;
  budgetHit: boolean;
}

/** Runs one step (empty or delete) in cursor-paged short transactions until done or out of budget. */
function runStep(
  db: Database,
  def: TableSweepDef,
  step: 'empty' | 'delete',
  cutoffs: RetentionCutoffs,
  policy: ResolvedRetentionPolicy,
  now: number,
  budget: { remaining: number },
  tally: StepTally,
): void {
  const select = step === 'empty' ? def.selectEmpty : def.selectDelete;
  const apply = step === 'empty' ? def.applyEmpty : def.applyDelete;
  if (!select || !apply) return;
  let cursor: Cursor | null = null;
  for (;;) {
    if (budget.remaining <= 0) {
      tally.budgetHit = true;
      return;
    }
    const limit = Math.min(policy.batchSize, budget.remaining);
    // Hold the write lock across candidate selection and mutation. Otherwise a
    // parent may become live before its child rows are removed by a cascade.
    const batch = sqliteTransaction(db, 'immediate', () => {
      const rows = select(db, cutoffs, now, cursor, limit);
      return rows.length ? { rows, outcome: apply(db, rows, now, cutoffs) } : null;
    });
    if (!batch) return;
    const { rows, outcome } = batch;
    const last = rows[rows.length - 1];
    if (last) cursor = { ts: last.ts, id: last.id };
    tally.batches++;
    budget.remaining -= rows.length;
    if ('emptied' in outcome) {
      const empty = outcome;
      tally.emptied += empty.emptied;
      tally.skippedRows += empty.skippedRows;
    } else {
      const deleted = outcome;
      tally.deleted += deleted.deleted;
      tally.cascaded += deleted.cascaded;
      tally.skippedRows += rows.length - deleted.deleted;
    }
    if (rows.length < limit) return;
    if (budget.remaining <= 0) {
      tally.budgetHit = true;
      return;
    }
  }
}

function sweepTable(
  db: Database,
  def: TableSweepDef,
  policy: ResolvedRetentionPolicy,
  now: number,
  dryRun: boolean,
  budget: { remaining: number },
): RetentionTableResult {
  const base = { table: def.table, emptied: 0, deleted: 0, cascaded: 0, skippedRows: 0, batches: 0 };
  if (!tableExists(db, def.table)) {
    return { ...base, status: 'skipped', reason: 'table_absent' };
  }
  const cutoffs = retentionCutoffs(policy.tables[def.table], now);
  if (dryRun) {
    try {
      return {
        ...base,
        status: 'ok',
        emptied: def.countEmpty ? def.countEmpty(db, cutoffs, now) : 0,
        deleted: def.countDelete(db, cutoffs, now),
      };
    } catch (error) {
      return { ...base, status: 'failed', error: describeErrorDetail(error) };
    }
  }
  if (budget.remaining <= 0) {
    return { ...base, status: 'skipped', reason: 'budget_exhausted' };
  }
  const tally: StepTally = { emptied: 0, deleted: 0, cascaded: 0, skippedRows: 0, batches: 0, budgetHit: false };
  try {
    runStep(db, def, 'empty', cutoffs, policy, now, budget, tally);
    if (!tally.budgetHit) runStep(db, def, 'delete', cutoffs, policy, now, budget, tally);
  } catch (error) {
    return {
      ...base,
      status: 'failed',
      emptied: tally.emptied,
      deleted: tally.deleted,
      cascaded: tally.cascaded,
      skippedRows: tally.skippedRows,
      batches: tally.batches,
      error: describeErrorDetail(error),
    };
  }
  return {
    ...base,
    status: tally.budgetHit ? 'budget_exhausted' : 'ok',
    emptied: tally.emptied,
    deleted: tally.deleted,
    cascaded: tally.cascaded,
    skippedRows: tally.skippedRows,
    batches: tally.batches,
  };
}

/**
 * Runs one retention sweep over every policy table. Synchronous (SQLite is
 * synchronous here); each batch is a short transaction, so the event loop is
 * only ever blocked for one batch at a time between awaits of the caller.
 */
export function runRetentionSweep(
  db: Database,
  policy: ResolvedRetentionPolicy,
  options: RetentionSweepOptions = {},
): RetentionSweepReport {
  const now = options.now ?? Date.now();
  const startedWall = Date.now();
  const dryRun = options.dryRun ?? false;
  const emit = (event: string, fields: Record<string, SafeLogValue>) => {
    logEvent(event.endsWith('_failed') ? 'error' : 'info', event, fields);
    options.onEvent?.(event, fields);
  };
  const freelistBefore = freelistBytes(db);

  if (!policy.enabled) {
    emit('retention_sweep_skipped', { reason: 'disabled' });
    return {
      ok: true, disabled: true, dryRun, startedAt: now, finishedAt: now, durationMs: 0,
      budgetRows: policy.runBudgetRows, budgetUsed: 0, budgetExhausted: false,
      freelistBytesBefore: freelistBefore, freelistBytesAfter: freelistBefore,
      dbBytes: pragmaNumber(db, 'page_count', 'page_count') * pragmaNumber(db, 'page_size', 'page_size'),
      tables: [],
    };
  }

  const budget = { remaining: policy.runBudgetRows };
  const tables: RetentionTableResult[] = [];
  for (const table of SWEEP_ORDER) {
    const result = sweepTable(db, SWEEPS[table], policy, now, dryRun, budget);
    tables.push(result);
    emit('retention_table_swept', {
      table: result.table, status: result.status, emptied: result.emptied,
      deleted: result.deleted, cascaded: result.cascaded, batches: result.batches, dryRun,
    });
  }

  const mutated = tables.some((t) => t.emptied + t.deleted + t.cascaded > 0);
  if (!dryRun && mutated) {
    try {
      db.run('PRAGMA wal_checkpoint(TRUNCATE);');
    } catch (error) {
      logEvent('warn', 'retention_checkpoint_failed', { error: describeErrorDetail(error) });
    }
  }

  const failed = tables.filter((t) => t.status === 'failed');
  const ok = failed.length === 0;
  const budgetExhausted = tables.some((t) => t.status === 'budget_exhausted' || t.reason === 'budget_exhausted');
  const finishedAt = Date.now();
  const report: RetentionSweepReport = {
    ok,
    disabled: false,
    dryRun,
    startedAt: now,
    finishedAt,
    durationMs: Math.max(0, finishedAt - startedWall),
    budgetRows: policy.runBudgetRows,
    budgetUsed: policy.runBudgetRows - budget.remaining,
    budgetExhausted,
    freelistBytesBefore: freelistBefore,
    freelistBytesAfter: freelistBytes(db),
    dbBytes: pragmaNumber(db, 'page_count', 'page_count') * pragmaNumber(db, 'page_size', 'page_size'),
    tables,
  };

  // A dry run observes; it must not flip worker health either way.
  if (options.diagnostics && !dryRun) {
    options.diagnostics.setWorker({ kind: 'scheduler', enabled: true, state: ok ? 'healthy' : 'degraded' });
  }
  emit(ok ? 'retention_sweep_completed' : 'retention_sweep_failed', {
    ok,
    dryRun,
    emptied: tables.reduce((sum, t) => sum + t.emptied, 0),
    deleted: tables.reduce((sum, t) => sum + t.deleted, 0),
    failedTables: failed.map((t) => t.table).join(',') || undefined,
    budgetExhausted,
    durationMs: report.durationMs,
  });
  return report;
}

/** Per-table sizes from dbstat (index bytes folded into their table), with row counts. */
export function collectStorageSizes(db: Database): StorageSizes {
  const pageSize = pragmaNumber(db, 'page_size', 'page_size');
  const pageCount = pragmaNumber(db, 'page_count', 'page_count');
  const tableNames = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all().map((row) => readSqliteText(readSqliteRow(row), 'name'));
  const indexOwner = new Map<string, string>();
  for (const row of db.prepare("SELECT name, tbl_name FROM sqlite_master WHERE type = 'index'").all()) {
    const record = readSqliteRow(row);
    indexOwner.set(readSqliteText(record, 'name'), readSqliteText(record, 'tbl_name'));
  }
  const bytesByTable = new Map<string, number>();
  try {
    for (const row of db.prepare('SELECT name, SUM(pgsize) AS s FROM dbstat GROUP BY name').all()) {
      const record = readSqliteRow(row);
      const name = readSqliteText(record, 'name');
      const owner = indexOwner.get(name) ?? name;
      bytesByTable.set(owner, (bytesByTable.get(owner) ?? 0) + readSqliteNumber(record, 's'));
    }
  } catch (error) {
    logEvent('warn', 'storage_dbstat_failed', { error: describeErrorDetail(error) });
  }
  const tables = tableNames.map((name) => {
    let rows = 0;
    try {
      rows = countWhere(db, `SELECT COUNT(*) AS c FROM "${name.replaceAll('"', '""')}"`, []);
    } catch {
      rows = 0;
    }
    return { name, bytes: bytesByTable.get(name) ?? 0, rows };
  }).toSorted((a, b) => b.bytes - a.bytes);
  return {
    dbSizeBytes: pageCount * pageSize,
    freelistBytes: freelistBytes(db),
    pageCount,
    pageSize,
    tables,
  };
}

export interface RetentionSchedulerOptions {
  readonly runSweep: (policy: ResolvedRetentionPolicy, options: RetentionSweepOptions) => RetentionSweepReport;
  readonly env?: () => Record<string, string | undefined>;
  readonly diagnostics?: DiagnosticsCore;
  readonly onSweep?: (report: RetentionSweepReport) => void;
  readonly onVacuum?: () => void;
  readonly bootDelayMs?: number;
}

/**
 * Owns the retention lifecycle: a deferred boot sweep, then one sweep per
 * policy interval. Timers are unref'd and cleared on stop(); the policy is
 * re-resolved per run so operator env changes apply without code changes.
 */
export class RetentionScheduler {
  private bootTimer: ReturnType<typeof setTimeout> | undefined;
  private intervalTimer: ReturnType<typeof setInterval> | undefined;
  private last: RetentionSweepReport | null = null;

  constructor(private readonly options: RetentionSchedulerOptions) {}

  policy(): ResolvedRetentionPolicy {
    return resolveRetentionPolicy(this.options.env ? this.options.env() : process.env);
  }

  lastReport(): RetentionSweepReport | null {
    return this.last;
  }

  runNow(runOptions: { dryRun?: boolean; vacuum?: boolean } = {}): RetentionSweepReport {
    const policy = this.policy();
    const report = this.options.runSweep(policy, {
      dryRun: runOptions.dryRun ?? false,
      diagnostics: this.options.diagnostics,
    });
    if (runOptions.vacuum && report.ok && !report.dryRun) this.options.onVacuum?.();
    this.last = report;
    this.options.onSweep?.(report);
    return report;
  }

  start(): void {
    const policy = this.policy();
    for (const warning of policy.warnings) {
      logEvent('warn', 'retention_policy_warning', { warning });
    }
    if (!policy.enabled) {
      logEvent('info', 'retention_scheduler_disabled', {});
      return;
    }
    const run = () => {
      try {
        this.runNow();
      } catch (error) {
        logEvent('error', 'retention_scheduler_failed', { error: describeErrorDetail(error) });
        this.options.diagnostics?.setWorker({ kind: 'scheduler', enabled: true, state: 'degraded' });
      }
    };
    this.bootTimer = setTimeout(run, this.options.bootDelayMs ?? 60_000);
    this.bootTimer.unref();
    this.intervalTimer = setInterval(run, policy.intervalMs);
    this.intervalTimer.unref();
  }

  stop(): void {
    if (this.bootTimer) clearTimeout(this.bootTimer);
    if (this.intervalTimer) clearInterval(this.intervalTimer);
    this.bootTimer = undefined;
    this.intervalTimer = undefined;
  }
}
