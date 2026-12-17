import { createHash, randomUUID } from 'node:crypto';
import type { Database } from 'bun:sqlite';
import { runMigrations } from '../persistence/sqlite/migrations';
import {
  readNullableSqliteNumber,
  readNullableSqliteText,
  readSqliteNumber,
  readSqliteRow,
  readSqliteText,
} from './sqlite-values';
import {
  ARCHIVE_INGESTION_WINDOW_MS,
  ARCHIVE_RETRY_LADDER_MS,
  MAX_ARCHIVE_ATTEMPTS,
  classifyFailure,
  nextRetryDelayMs,
  type FailureClass,
} from './failure-classification';

/**
 * Durable raw inbound archive (DeskcommCRM `arquivo-de-webhook` +
 * `entrada-aceita` discipline): the provider body is persisted BEFORE
 * processing, acceptance is marked before the 200, and unfinished accepted
 * rows are re-driven by a replay sweep through the same processing function.
 * Rows: received -> accepted -> processed | error (permanent) | dead
 * (ladder/window exhausted). Identical redeliveries dedupe on a content
 * hash so a restart never double-dispatches.
 */

export const MAX_ARCHIVE_RAW_BYTES = 1_048_576;

/** Default bounded retention; full ledger-retention policy is issue #452. */
export const ARCHIVE_PROCESSED_RETENTION_MS = 7 * 86_400_000;
export const ARCHIVE_DEAD_RETENTION_MS = 30 * 86_400_000;

export type WebhookArchiveStatus = 'received' | 'accepted' | 'processed' | 'error' | 'dead';

export function isWebhookArchiveStatus(value: string): value is WebhookArchiveStatus {
  return value === 'received' || value === 'accepted' || value === 'processed' || value === 'error' || value === 'dead';
}
export type WebhookArchiveProvider = 'meta-cloud' | 'baileys';

export interface WebhookArchiveRow {
  id: string;
  provider: WebhookArchiveProvider;
  receivedAt: number;
  signatureValid: boolean | null;
  status: WebhookArchiveStatus;
  attempts: number;
  replayCount: number;
  droppedCount: number;
  lastError: string | null;
  reasonCode: string | null;
  rawBody: string;
  truncated: boolean;
  headers: Record<string, string>;
  /** Baileys history-sync drops replay as history, never as live turns. */
  historical: boolean;
  nextAttemptAt: number;
  processedAt: number | null;
  updatedAt: number;
}

export interface WebhookArchiveSummary {
  received: number;
  accepted: number;
  processed: number;
  error: number;
  dead: number;
  totalReplayed: number;
  totalDropped: number;
  oldestDeadAgeMs: number;
  alertActive: boolean;
}

export interface WebhookArchiveRecordInput {
  provider: WebhookArchiveProvider;
  rawBody: string;
  headers: Record<string, string>;
  receivedAt: number;
  /** Explicit dedupe key (e.g. `baileys:<messageId>`); defaults to a content hash. */
  dedupeKey?: string;
  signatureValid?: boolean | null;
  historical?: boolean;
  /** True when the provider stream exceeded the capture budget. */
  truncated?: boolean;
}

const CREDENTIAL_HEADERS = new Set([
  'authorization',
  'cookie',
  'x-api-key',
  'api-key',
  'x-auth-token',
  'proxy-authorization',
  'x-amz-security-token',
]);

const KEPT_HEADERS = new Set([
  'x-hub-signature-256',
  'content-type',
  'content-length',
  'user-agent',
  'x-request-id',
  'x-b3-traceid',
]);

/**
 * Keep only forensic headers: the Meta signature (for re-verification),
 * content metadata and trace ids. Credential headers never reach disk.
 */
export function sanitizeWebhookHeaders(headers: Headers | Record<string, string>): Record<string, string> {
  const clean: Record<string, string> = {};
  const entries: Array<[string, string]> = headers instanceof Headers
    ? [...headers.entries()]
    : Object.entries(headers);
  for (const [name, value] of entries) {
    const key = name.toLowerCase();
    if (CREDENTIAL_HEADERS.has(key)) continue;
    if (!KEPT_HEADERS.has(key)) continue;
    clean[key] = value.slice(0, 512);
  }
  return clean;
}

function dedupeKeyFor(input: WebhookArchiveRecordInput): string {
  if (input.dedupeKey) return input.dedupeKey;
  return `${input.provider}:${createHash('sha256').update(input.rawBody).digest('hex')}`;
}

export class WebhookArchiveStore {
  constructor(private readonly db: Database) {
    runMigrations(this.db, 'memory.webhook_archive', [
      { version: 1, name: 'baseline', up: () => this.init() },
      { version: 2, name: 'contact_links', up: () => this.initContactLinks() },
    ]);
  }

  private initContactLinks() {
    // Contact linkage for data-subject export/erasure (#249): which chats a
    // raw body mentions, so a contact's archived words export and erase
    // with the rest of their data.
    this.db.run(`
      CREATE TABLE IF NOT EXISTS webhook_archive_contacts (
        archive_id TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        PRIMARY KEY (archive_id, chat_id)
      );
    `);
    this.db.run(`CREATE INDEX IF NOT EXISTS idx_webhook_archive_contacts_chat ON webhook_archive_contacts(chat_id);`);
  }

  /** Link an archive row to the chats its body mentions (idempotent). */
  linkContacts(id: string, chatIds: readonly string[]): void {
    const insert = this.db.prepare(
      'INSERT OR IGNORE INTO webhook_archive_contacts (archive_id, chat_id) VALUES (?, ?)'
    );
    for (const chatId of new Set(chatIds)) {
      if (typeof chatId === 'string' && chatId) insert.run(id, chatId);
    }
  }

  private init() {
    this.db.run(`
      CREATE TABLE IF NOT EXISTS webhook_archive (
        id TEXT PRIMARY KEY,
        dedupe_key TEXT NOT NULL UNIQUE,
        provider TEXT NOT NULL,
        received_at INTEGER NOT NULL,
        signature_valid INTEGER,
        status TEXT NOT NULL DEFAULT 'received',
        attempts INTEGER NOT NULL DEFAULT 0,
        replay_count INTEGER NOT NULL DEFAULT 0,
        dropped_count INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        reason_code TEXT,
        raw_body TEXT NOT NULL,
        truncated INTEGER NOT NULL DEFAULT 0,
        headers_json TEXT NOT NULL DEFAULT '{}',
        historical INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER NOT NULL DEFAULT 0,
        processed_at INTEGER,
        updated_at INTEGER NOT NULL
      );
    `);
    this.db.run(`CREATE INDEX IF NOT EXISTS idx_webhook_archive_due ON webhook_archive(status, next_attempt_at);`);
    this.db.run(`CREATE INDEX IF NOT EXISTS idx_webhook_archive_received ON webhook_archive(received_at);`);
  }

  record(input: WebhookArchiveRecordInput): { row: WebhookArchiveRow; created: boolean } {
    const dedupeKey = dedupeKeyFor(input);
    const existing = this.getByDedupeKey(dedupeKey);
    if (existing) return { row: existing, created: false };
    const rawBytes = Buffer.from(input.rawBody, 'utf8');
    const truncated = input.truncated === true || rawBytes.byteLength > MAX_ARCHIVE_RAW_BYTES;
    const rawBody = rawBytes.byteLength > MAX_ARCHIVE_RAW_BYTES
      ? new TextDecoder('utf-8', { ignoreBOM: true }).decode(rawBytes.subarray(0, MAX_ARCHIVE_RAW_BYTES), { stream: true })
      : input.rawBody;
    const id = randomUUID();
    this.db.prepare(`
      INSERT INTO webhook_archive (
        id, dedupe_key, provider, received_at, signature_valid, status,
        raw_body, truncated, headers_json, historical, next_attempt_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 'received', ?, ?, ?, ?, ?, ?)
    `).run(
      id, dedupeKey, input.provider, input.receivedAt,
      input.signatureValid === undefined || input.signatureValid === null
        ? null
        : input.signatureValid ? 1 : 0,
      rawBody, truncated ? 1 : 0,
      JSON.stringify(sanitizeWebhookHeaders(input.headers)),
      input.historical ? 1 : 0,
      input.receivedAt, input.receivedAt,
    );
    const created = this.get(id);
    if (!created) throw new Error('webhook archive row vanished after insert: ' + id);
    return { row: created, created: true };
  }

  get(id: string): WebhookArchiveRow | undefined {
    const row = this.db.prepare('SELECT * FROM webhook_archive WHERE id = ?').get(id);
    return row === null || row === undefined ? undefined : this.rowToArchive(readSqliteRow(row));
  }

  getByDedupeKey(dedupeKey: string): WebhookArchiveRow | undefined {
    const row = this.db.prepare('SELECT * FROM webhook_archive WHERE dedupe_key = ?').get(dedupeKey);
    return row === null || row === undefined ? undefined : this.rowToArchive(readSqliteRow(row));
  }

  list(limit = 50, status?: WebhookArchiveStatus): WebhookArchiveRow[] {
    const bounded = Math.max(1, Math.min(500, Math.floor(limit) || 50));
    const rows = status
      ? this.db.prepare('SELECT * FROM webhook_archive WHERE status = ? ORDER BY received_at DESC LIMIT ?').all(status, bounded)
      : this.db.prepare('SELECT * FROM webhook_archive ORDER BY received_at DESC LIMIT ?').all(bounded);
    return rows.map(row => this.rowToArchive(readSqliteRow(row)));
  }

  /** Acceptance is durable before the provider is ACKed (accept-before-ack). */
  markAccepted(id: string, signatureValid: boolean | null, now: number): WebhookArchiveRow | undefined {
    this.db.prepare(`
      UPDATE webhook_archive SET status = 'accepted', signature_valid = ?, updated_at = ?
      WHERE id = ? AND status IN ('received', 'accepted')
    `).run(signatureValid === null ? null : signatureValid ? 1 : 0, now, id);
    return this.get(id);
  }

  markProcessed(id: string, now: number, options: { droppedCount?: number; reasonCode?: string } = {}): WebhookArchiveRow | undefined {
    const dropped = options.droppedCount ?? 0;
    if (dropped > 0) {
      // Parser drops are outcomes, not silent losses: the row stays
      // manually replayable after a parser fix.
      this.db.prepare(`
        UPDATE webhook_archive SET status = 'error', processed_at = ?, dropped_count = ?,
          reason_code = ?, updated_at = ? WHERE id = ?
      `).run(now, dropped, options.reasonCode ?? 'parser_drop', now, id);
    } else {
      this.db.prepare(`
        UPDATE webhook_archive SET status = 'processed', processed_at = ?, dropped_count = 0,
          reason_code = NULL, last_error = NULL, updated_at = ? WHERE id = ?
      `).run(now, now, id);
    }
    return this.get(id);
  }

  /** Terminal permanent failure (signature, schema, identity): forensic row, no auto-replay. */
  markError(id: string, reasonCode: string, now: number, signatureValid?: boolean | null): WebhookArchiveRow | undefined {
    this.db.prepare(`
      UPDATE webhook_archive SET status = 'error', reason_code = ?, last_error = ?,
        signature_valid = COALESCE(?, signature_valid), updated_at = ? WHERE id = ?
    `).run(reasonCode, reasonCode, signatureValid === undefined || signatureValid === null ? null : signatureValid ? 1 : 0, now, id);
    return this.get(id);
  }

  /**
   * One processing attempt failed. Permanent -> error. Transient -> next
   * ladder rung, or dead when attempts/window are exhausted.
   */
  markAttemptFailed(
    id: string,
    errorMessage: string,
    failureClass: FailureClass,
    now: number,
    reasonCode?: string,
  ): WebhookArchiveRow | undefined {
    const row = this.get(id);
    if (!row) return undefined;
    const attempts = row.attempts + 1;
    const safeError = errorMessage.slice(0, 500);
    if (failureClass === 'permanent') {
      this.db.prepare(`
        UPDATE webhook_archive SET status = 'error', attempts = ?, last_error = ?,
          reason_code = ?, updated_at = ? WHERE id = ?
      `).run(attempts, safeError, reasonCode ?? 'permanent_failure', now, id);
      return this.get(id);
    }
    if (now - row.receivedAt > ARCHIVE_INGESTION_WINDOW_MS) {
      this.db.prepare(`
        UPDATE webhook_archive SET status = 'dead', attempts = ?, last_error = ?,
          reason_code = 'ingestion_window_expired', updated_at = ? WHERE id = ?
      `).run(attempts, safeError, now, id);
      return this.get(id);
    }
    const delay = attempts >= MAX_ARCHIVE_ATTEMPTS
      ? undefined
      : nextRetryDelayMs(ARCHIVE_RETRY_LADDER_MS, attempts);
    if (delay === undefined) {
      this.db.prepare(`
        UPDATE webhook_archive SET status = 'dead', attempts = ?, last_error = ?,
          reason_code = 'attempts_exhausted', updated_at = ? WHERE id = ?
      `).run(attempts, safeError, now, id);
      return this.get(id);
    }
    this.db.prepare(`
      UPDATE webhook_archive SET status = 'accepted', attempts = ?, last_error = ?,
        reason_code = ?, next_attempt_at = ?, updated_at = ? WHERE id = ?
    `).run(attempts, safeError, reasonCode ?? 'transient_failure', now + delay, now, id);
    return this.get(id);
  }

  /** Count one replay drive (manual or sweep) against the row. */
  noteReplay(id: string, now: number): void {
    this.db.prepare('UPDATE webhook_archive SET replay_count = replay_count + 1, updated_at = ? WHERE id = ?')
      .run(now, id);
  }

  /** Rows the sweep may drive now: accepted and due, plus stale received rows (crash before accept). */
  claimDue(now: number, limit = 20): WebhookArchiveRow[] {
    const bounded = Math.max(1, Math.min(200, Math.floor(limit) || 20));
    const rows = this.db.prepare(`
      SELECT * FROM webhook_archive
      WHERE truncated = 0 AND raw_body <> '' AND ((status = 'accepted' AND next_attempt_at <= ?)
         OR (status = 'received' AND received_at <= ?))
      ORDER BY received_at ASC LIMIT ?
    `).all(now, now, bounded);
    return rows.map(row => this.rowToArchive(readSqliteRow(row)));
  }

  /** Operator requeue: dead/error rows re-enter the ladder with a fresh attempt budget. */
  requeue(id: string, now: number): WebhookArchiveRow | undefined {
    const updated = this.db.prepare(`
      UPDATE webhook_archive SET status = 'accepted', attempts = 0, next_attempt_at = ?,
        reason_code = NULL, last_error = NULL, updated_at = ?
      WHERE id = ? AND truncated = 0 AND raw_body <> '' AND status IN ('dead', 'error', 'accepted')
    `).run(now, now, id);
    return updated.changes === 1 ? this.get(id) : undefined;
  }

  summary(now: number): WebhookArchiveSummary {
    const counts = this.db.prepare(`
      SELECT status, COUNT(*) AS c FROM webhook_archive GROUP BY status
    `).all();
    const byStatus: Record<WebhookArchiveStatus, number> = {
      received: 0, accepted: 0, processed: 0, error: 0, dead: 0,
    };
    for (const raw of counts) {
      const row = readSqliteRow(raw);
      const status = readSqliteText(row, 'status');
      if (isWebhookArchiveStatus(status)) byStatus[status] = readSqliteNumber(row, 'c');
    }
    const totals = readSqliteRow(this.db.prepare(`
      SELECT COALESCE(SUM(replay_count), 0) AS replayed, COALESCE(SUM(dropped_count), 0) AS dropped
      FROM webhook_archive
    `).get());
    const oldestDead = readSqliteRow(this.db.prepare(`
      SELECT MIN(received_at) AS oldest FROM webhook_archive WHERE status = 'dead'
    `).get());
    const oldest = readNullableSqliteNumber(oldestDead, 'oldest');
    return {
      ...byStatus,
      totalReplayed: readSqliteNumber(totals, 'replayed'),
      totalDropped: readSqliteNumber(totals, 'dropped'),
      oldestDeadAgeMs: oldest === null ? 0 : Math.max(0, now - oldest),
      alertActive: byStatus.dead > 0,
    };
  }

  /** Bounded retention: processed rows age out fast; dead/error forensics live longer. */
  prune(now: number): number {
    const processed = this.db.prepare(
      'DELETE FROM webhook_archive WHERE status = ? AND COALESCE(processed_at, received_at) < ?',
    ).run('processed', now - ARCHIVE_PROCESSED_RETENTION_MS);
    const forensic = this.db.prepare(
      'DELETE FROM webhook_archive WHERE status IN (?, ?) AND received_at < ?',
    ).run('dead', 'error', now - ARCHIVE_DEAD_RETENTION_MS);
    this.db.run('DELETE FROM webhook_archive_contacts WHERE archive_id NOT IN (SELECT id FROM webhook_archive)');
    return processed.changes + forensic.changes;
  }

  private rowToArchive(row: Record<string, unknown>): WebhookArchiveRow {
    const headers: Record<string, string> = {};
    try {
      const parsed: unknown = JSON.parse(readSqliteText(row, 'headers_json'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [name, value] of Object.entries(parsed)) {
          if (typeof value === 'string') headers[name] = value;
        }
      }
    } catch { /* stored headers are sanitized on write; tolerate legacy rows */ }
    const signatureValid = readNullableSqliteNumber(row, 'signature_valid');
    const provider = readSqliteText(row, 'provider');
    const status = readSqliteText(row, 'status');
    return {
      id: readSqliteText(row, 'id'),
      provider: provider === 'baileys' ? 'baileys' : 'meta-cloud',
      receivedAt: readSqliteNumber(row, 'received_at'),
      signatureValid: signatureValid === null ? null : signatureValid === 1,
      status: isWebhookArchiveStatus(status) ? status : 'error',
      attempts: readSqliteNumber(row, 'attempts'),
      replayCount: readSqliteNumber(row, 'replay_count'),
      droppedCount: readSqliteNumber(row, 'dropped_count'),
      lastError: readNullableSqliteText(row, 'last_error'),
      reasonCode: readNullableSqliteText(row, 'reason_code'),
      rawBody: readSqliteText(row, 'raw_body'),
      truncated: readSqliteNumber(row, 'truncated') === 1,
      headers,
      historical: readSqliteNumber(row, 'historical') === 1,
      nextAttemptAt: readSqliteNumber(row, 'next_attempt_at'),
      processedAt: readNullableSqliteNumber(row, 'processed_at'),
      updatedAt: readSqliteNumber(row, 'updated_at'),
    };
  }
}

export type ArchiveReplayOutcome = 'processed' | 'error' | 'dead' | 'skipped';

export type ArchiveProcessor = (row: WebhookArchiveRow) => Promise<ArchiveReplayOutcome>;

export interface WebhookReplayServiceOptions {
  store: WebhookArchiveStore;
  processors: Partial<Record<WebhookArchiveProvider, ArchiveProcessor>>;
  /** Fires once per alert episode: 'raised' at first dead row, 'resolved' when dead returns to zero. */
  onAlert?: (kind: 'raised' | 'resolved', summary: WebhookArchiveSummary) => void;
  /** Extra dead-letter input (terminally failed inbound jobs) sharing the same deduped alert. */
  extraDeadCount?: () => number;
  now?: () => number;
}

/**
 * Replay sweep: re-drives due archive rows through their provider processor
 * (the same parse+dispatch path as live traffic), dead-letters exhausted
 * rows via the store ladder and raises one deduped
 * operator alert per dead-letter episode.
 */
export class WebhookReplayService {
  private alertRaised = false;
  private readonly replaying = new Set<string>();

  constructor(private readonly options: WebhookReplayServiceOptions) {}

  async sweep(now = this.options.now?.() ?? Date.now(), limit = 20): Promise<{
    attempted: number;
    processed: number;
    dead: number;
    pruned: number;
  }> {
    const { store } = this.options;
    const due = store.claimDue(now, limit);
    let attempted = 0;
    let processed = 0;
    let dead = 0;
    for (const row of due) {
      const current = store.get(row.id);
      if (!current || (current.status !== 'accepted' && current.status !== 'received')
        || current.nextAttemptAt > now || this.replaying.has(row.id)) continue;
      const outcome = await this.drive(current, now);
      if (outcome === 'skipped') continue;
      attempted++;
      if (outcome === 'processed') processed++;
      if (outcome === 'dead') dead++;
    }
    // Central RetentionScheduler owns deletion and respects the configured policy.
    // Keep the response field for compatibility; a replay sweep never deletes records.
    this.updateAlert(now);
    return { attempted, processed, dead, pruned: 0 };
  }

  /** Manual replay of one row (operator surface); bypasses the due-time gate. */
  async replayOne(id: string, now = this.options.now?.() ?? Date.now()): Promise<ArchiveReplayOutcome> {
    const row = this.options.store.get(id);
    if (!row) return 'skipped';
    const outcome = await this.drive(row, now);
    this.updateAlert(now);
    return outcome;
  }

  /** One runtime owns replay of an archive id; inbound ledger ids remain the durable dedupe. */
  private async drive(row: WebhookArchiveRow, now: number): Promise<ArchiveReplayOutcome> {
    const { store } = this.options;
    if (row.status === 'processed' || row.truncated || !row.rawBody || this.replaying.has(row.id)) return 'skipped';
    const processor = this.options.processors[row.provider];
    if (!processor) return 'skipped';
    this.replaying.add(row.id);
    try {
      const outcome = await processor(row);
      if (outcome === 'processed') {
        const current = store.get(row.id);
        if (current && (current.status === 'accepted' || current.status === 'received')) {
          store.markProcessed(row.id, now);
        }
      }
      return outcome;
    } catch (error) {
      const updated = store.markAttemptFailed(
        row.id, error instanceof Error ? error.message : 'replay_failed', classifyFailure(error), now,
      );
      return updated?.status === 'dead' ? 'dead' : 'error';
    } finally {
      this.replaying.delete(row.id);
    }
  }

  /** Re-evaluate the deduped dead-letter alert (archive dead + failed inbound jobs). */
  refreshAlert(now = this.options.now?.() ?? Date.now()): void {
    this.updateAlert(now);
  }

  private updateAlert(now: number): void {
    const summary = this.options.store.summary(now);
    const deadTotal = summary.dead + (this.options.extraDeadCount?.() ?? 0);
    if (deadTotal > 0 && !this.alertRaised) {
      this.alertRaised = true;
      this.options.onAlert?.('raised', summary);
    } else if (deadTotal === 0 && this.alertRaised) {
      this.alertRaised = false;
      this.options.onAlert?.('resolved', summary);
    }
  }
}
