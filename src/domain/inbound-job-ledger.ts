import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import type { ChatMessage, QuotedMessageInfo } from './types';
import { isInteractiveSelection } from './interactive-message';
import { isRecord, isStringArray, readChoice, sqliteTransaction, readSqliteRow, readSqliteText, readSqliteNumber, readNullableSqliteNumber, readNullableSqliteText } from './sqlite-values';
import { addColumnIfMissing, runMigrations } from '../persistence/sqlite/migrations';
import {
  classifyFailure,
  INBOUND_JOB_RETRY_LADDER_MS,
  MAX_INBOUND_JOB_ATTEMPTS,
  nextRetryDelayMs,
} from './failure-classification';

export type MetaReplyContext = 'standalone' | 'quoted' | 'unknown';

export interface MetaInboundProvenance {
  readonly provider: 'meta-cloud';
  readonly providerMessageId: string;
  readonly transportAccountId: string;
  readonly brandId: string;
  /** Shadow intake metadata, supplied only by the trusted server composition. */
  readonly shadow?: {
    readonly workspaceId: string;
    readonly transportAccountId: string;
    readonly replyContext: MetaReplyContext;
  };
}

export interface InboundMessageOptions {
  createJob: boolean;
  trackLifecycle?: boolean;
  /** Set by the verified Meta callback; never accept it from a message or API request. */
  provenance?: MetaInboundProvenance;
  /**
   * #580: set for history-sync / older-fetch deliveries. The message is
   * persisted through the side-effect-free historical ingest: no job, no
   * unread bump, no lifecycle transition, whatever createJob says.
   */
  historical?: 'history' | 'fetch';
  /** #580: chat name carried by the history sync (group subject / contact name). */
  nameHint?: string;
}

export type InboundJobState = 'pending' | 'claimed' | 'completed' | 'failed';

export interface InboundJob {
  id: string;
  chatId: string;
  messageId: string;
  payload: ChatMessage;
  /** Internal provider provenance, deliberately excluded from the chat payload. */
  provenance?: MetaInboundProvenance;
  state: InboundJobState;
  attemptCount: number;
  nextAttemptAt: number;
  leaseExpiresAt?: number;
  leaseOwner?: string;
  lastError?: string;
  createdAt: number;
  updatedAt: number;
}

export interface InboundJobEvent {
  id: string;
  jobId: string;
  fromState?: InboundJobState;
  toState: InboundJobState;
  reason: string;
  createdAt: number;
}

interface InboundJobRow {
  id: string;
  chat_id: string;
  message_id: string;
  payload_json: string;
  state: string;
  attempt_count: number;
  next_attempt_at: number;
  lease_expires_at: number | null;
  lease_owner: string | null;
  last_error: string | null;
  created_at: number;
  updated_at: number;
}

function readInboundJobRow(value: unknown): InboundJobRow {
  const row = readSqliteRow(value);
  return {
    id: readSqliteText(row, 'id'),
    chat_id: readSqliteText(row, 'chat_id'),
    message_id: readSqliteText(row, 'message_id'),
    payload_json: readSqliteText(row, 'payload_json'),
    state: readSqliteText(row, 'state'),
    attempt_count: readSqliteNumber(row, 'attempt_count'),
    next_attempt_at: readSqliteNumber(row, 'next_attempt_at'),
    lease_expires_at: readNullableSqliteNumber(row, 'lease_expires_at'),
    lease_owner: readNullableSqliteText(row, 'lease_owner'),
    last_error: readNullableSqliteText(row, 'last_error'),
    created_at: readSqliteNumber(row, 'created_at'),
    updated_at: readSqliteNumber(row, 'updated_at'),
  };
}

interface InboundEventRow {
  id: string;
  job_id: string;
  from_state: string | null;
  to_state: string;
  reason: string;
  created_at: number;
}

function readInboundEventRow(value: unknown): InboundEventRow {
  const row = readSqliteRow(value);
  return {
    id: readSqliteText(row, 'id'),
    job_id: readSqliteText(row, 'job_id'),
    from_state: readNullableSqliteText(row, 'from_state'),
    to_state: readSqliteText(row, 'to_state'),
    reason: readSqliteText(row, 'reason'),
    created_at: readSqliteNumber(row, 'created_at'),
  };
}

function decodeState(value: unknown): InboundJobState {
  return readChoice(value, ['pending', 'claimed', 'completed', 'failed'], 'inbound job state');
}

function isQuotedMessage(value: unknown): value is QuotedMessageInfo {
  return isRecord(value) && typeof value.id === 'string' && typeof value.sender === 'string'
    && typeof value.text === 'string' && (value.senderName === undefined || typeof value.senderName === 'string')
    && (value.type === undefined || typeof value.type === 'string');
}

function isByte(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 255;
}

function decodeMedia(value: unknown): Uint8Array | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw new Error('Invalid inbound job payload media');
  if (value.type === 'Buffer' && Array.isArray(value.data) && value.data.every(isByte)) {
    return Buffer.from(value.data);
  }
  // JSON.stringify represents Uint8Array as an object with contiguous numeric keys.
  const entries = Object.entries(value);
  return Uint8Array.from(entries.map(([key, byte], index) => {
    if (key !== String(index) || !isByte(byte)) throw new Error('Invalid inbound job payload media');
    return byte;
  }));
}

function decodePayload(value: unknown, row: InboundJobRow): ChatMessage {

  if (!isRecord(value) || value.id !== row.message_id || value.chatId !== row.chat_id
      || typeof value.sender !== 'string' || typeof value.text !== 'string'
      || typeof value.timestamp !== 'number' || !Number.isFinite(value.timestamp)
      || typeof value.isFromMe !== 'boolean') throw new Error('Invalid inbound job payload');

  const optionalText = (key: string): string | undefined => {
    const field = value[key];
    if (field === undefined || typeof field === 'string') return field;
    throw new Error(`Invalid inbound job payload ${key}`);
  };
  const { quotedMessage, reactions, lastAttemptAt, interactiveSelection } = value;
  if ((quotedMessage !== undefined && !isQuotedMessage(quotedMessage))
      || (reactions !== undefined && !isStringArray(reactions))
      || (interactiveSelection !== undefined && !isInteractiveSelection(interactiveSelection))
      || (lastAttemptAt !== undefined && (typeof lastAttemptAt !== 'number' || !Number.isFinite(lastAttemptAt)))) {
    throw new Error('Invalid inbound job payload fields');
  }
  return {
    id: row.message_id,
    chatId: row.chat_id,
    sender: value.sender,
    senderName: optionalText('senderName'),
    text: value.text,
    timestamp: value.timestamp,
    isFromMe: value.isFromMe,
    // Every type a stored message can have (the messages table's own list): a live location pin,
    // contact card, sticker or live-location start gets a reply job like any other message.
    type: readChoice(value.type, [
      'text', 'audio', 'image', 'video', 'document', 'sticker', 'other', 'call', 'poll', 'location', 'contact', 'live-location',
    ], 'inbound job payload type'),
    mediaUrl: optionalText('mediaUrl'),
    mediaBuffer: decodeMedia(value.mediaBuffer),
    transcription: optionalText('transcription'),
    replyToId: optionalText('replyToId'),
    quotedMessage,
    reactions,
    status: value.status === undefined ? undefined : readChoice(value.status, ['pending', 'sent', 'delivered', 'read'], 'inbound job payload status'),
    sendIntentId: optionalText('sendIntentId'),
    deliveryState: value.deliveryState === undefined ? undefined
      : readChoice(value.deliveryState, ['queued', 'attempting', 'uncertain', 'failed'], 'inbound job payload delivery state'),
    lastAttemptAt,
    nativeMessageId: optionalText('nativeMessageId'),
    ...(interactiveSelection !== undefined ? { interactiveSelection } : {}),
  };
}

function readMetaProvenance(value: unknown, message: ChatMessage): MetaInboundProvenance | undefined {
  if (!isRecord(value) || value.provider !== 'meta-cloud'
    || !boundedIdentifier(value.providerMessageId, 520) || value.providerMessageId !== message.id
    || !boundedIdentifier(value.transportAccountId, 256) || !boundedIdentifier(value.brandId, 256)
    || message.isFromMe || message.type !== 'text' || message.sender !== message.chatId) return undefined;
  const shadow = value.shadow;
  const base: MetaInboundProvenance = {
    provider: 'meta-cloud', providerMessageId: value.providerMessageId,
    transportAccountId: value.transportAccountId, brandId: value.brandId,
  };
  if (shadow === undefined) return base;
  if (!isRecord(shadow) || !boundedIdentifier(shadow.workspaceId, 64)
    || !boundedIdentifier(shadow.transportAccountId, 64)
    || (shadow.replyContext !== 'standalone' && shadow.replyContext !== 'quoted' && shadow.replyContext !== 'unknown')) {
    // An invalid tagged job must not be revived as ordinary Meta traffic.
    throw new Error('Invalid shadow intake provenance');
  }
  return { ...base, shadow: {
    workspaceId: shadow.workspaceId, transportAccountId: shadow.transportAccountId, replyContext: shadow.replyContext,
  } };
}

function boundedIdentifier(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength
    && value.trim() === value;
}

export interface FailAttemptOptions {
  maxAttempts: number;
  retryDelayMs: number;
}

/**
 * Durable record of inbound response work, one row per accepted inbound
 * message. The job row is written in the same SQLite transaction as the
 * message itself, so a process that dies after acknowledging a message can
 * never leave it visible-but-unworked: on restart the job is still pending
 * (or its expired claim is recovered) and the work is driven exactly once.
 */
export class InboundJobLedger {
  constructor(private db: Database) {
    runMigrations(this.db, 'memory.inbound_jobs', [
      { version: 1, name: 'baseline', up: () => this.init() },
      { version: 2, name: 'durable_ingress_order', up: () => this.db.exec(`
        ALTER TABLE inbound_jobs ADD COLUMN ingress_sequence INTEGER NOT NULL DEFAULT 0;
        UPDATE inbound_jobs SET ingress_sequence = rowid;
        CREATE INDEX idx_inbound_jobs_chat_ingress ON inbound_jobs(chat_id, ingress_sequence);
        CREATE TABLE inbound_job_clock (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), value INTEGER NOT NULL);
        INSERT INTO inbound_job_clock (singleton, value) SELECT 1, coalesce(max(ingress_sequence), 0) FROM inbound_jobs;
      `) },
      { version: 3, name: 'admission_read_marking', up: () =>
        addColumnIfMissing(this.db, 'inbound_jobs', 'read_marked_at', 'read_marked_at INTEGER') }
    ]);
  }

  private init() {
    this.db.run(`
      CREATE TABLE IF NOT EXISTS inbound_jobs (
        id TEXT PRIMARY KEY,
        chat_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        state TEXT NOT NULL,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER NOT NULL DEFAULT 0,
        lease_expires_at INTEGER,
        lease_owner TEXT,
        last_error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
    this.db.run('CREATE INDEX IF NOT EXISTS idx_inbound_jobs_due ON inbound_jobs(state, next_attempt_at)');
    this.db.run(`
      CREATE TABLE IF NOT EXISTS inbound_job_events (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL,
        from_state TEXT,
        to_state TEXT NOT NULL,
        reason TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
    this.db.run('CREATE INDEX IF NOT EXISTS idx_inbound_job_events_job ON inbound_job_events(job_id, created_at)');
  }

  private atomic<T>(work: () => T): T {
    return sqliteTransaction(this.db, 'immediate', work);
  }

  private event(jobId: string, from: InboundJobState | undefined, to: InboundJobState, reason: string, at: number) {
    this.db.prepare(`
      INSERT INTO inbound_job_events (id, job_id, from_state, to_state, reason, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(randomUUID(), jobId, from ?? null, to, reason, at);
  }

  private rowToJob(value: unknown): InboundJob {
    const row = readInboundJobRow(value);
    const raw: unknown = JSON.parse(row.payload_json);
    const payload = decodePayload(raw, row);
    const provenance = readMetaProvenance(isRecord(raw) ? raw.provenance : undefined, payload);
    return {
      id: row.id,
      chatId: row.chat_id,
      messageId: row.message_id,
      payload,
      ...(provenance ? { provenance } : {}),
      state: decodeState(row.state),
      attemptCount: row.attempt_count,
      nextAttemptAt: row.next_attempt_at,
      leaseExpiresAt: row.lease_expires_at ?? undefined,
      leaseOwner: row.lease_owner ?? undefined,
      lastError: row.last_error ?? undefined,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  latestIngress(chatId: string): number {
    return this.db.query<{ ingress_sequence: number }, [string]>(`
      SELECT ingress_sequence FROM inbound_jobs WHERE chat_id=? ORDER BY ingress_sequence DESC LIMIT 1
    `).get(chatId)?.ingress_sequence ?? 0;
  }

  answeredIngress(chatId: string, messageIds: readonly string[]): number {
    const query = this.db.query<{ ingress_sequence: number }, [string, string]>(
      'SELECT ingress_sequence FROM inbound_jobs WHERE chat_id=? AND id=?',
    );
    return messageIds.reduce((latest, id) => Math.max(latest,
      query.get(chatId, InboundJobLedger.jobIdFor(chatId, id))?.ingress_sequence ?? 0), 0);
  }

  /**
   * #331: admission-time read receipts. The mark is recorded on the job so a
   * recovery re-drive of the same message never marks it read twice; the
   * first instant wins.
   */
  markReadMarked(jobId: string, atMs: number): void {
    this.db.query('UPDATE inbound_jobs SET read_marked_at=? WHERE id=? AND read_marked_at IS NULL')
      .run(atMs, jobId);
  }

  readMarkedAt(jobId: string): number | undefined {
    const row = this.db.query<{ read_marked_at: number | null }, [string]>(
      'SELECT read_marked_at FROM inbound_jobs WHERE id=?'
    ).get(jobId);
    return row?.read_marked_at ?? undefined;
  }

  /** Stable job identity for an inbound event: one job per message, ever. */
  static jobIdFor(chatId: string, messageId: string): string {
    return `${chatId}:${messageId}`;
  }

  getJob(id: string): InboundJob | undefined {
    const row = this.db.prepare<unknown, [string]>('SELECT * FROM inbound_jobs WHERE id=?').get(id);
    return row ? this.rowToJob(row) : undefined;
  }

  /**
   * Idempotent create: an already-known message returns its existing job,
   * whatever state that job is in, so replays never reset or duplicate work.
   */
  createJob(message: ChatMessage, now = Date.now()): { job: InboundJob; created: boolean } {
    return this.atomic(() => this.createJobInTransaction(message, now));
  }

  /** Caller must already be inside a transaction (used by the atomic message+job path). */
  createJobInTransaction(
    message: ChatMessage, now = Date.now(), provenance?: MetaInboundProvenance
  ): { job: InboundJob; created: boolean } {
    const id = InboundJobLedger.jobIdFor(message.chatId, message.id);
    const existing = this.getJob(id);
    if (existing) return { job: existing, created: false };
    const clock = this.db.query<{ value: number }, []>(
      'UPDATE inbound_job_clock SET value=value+1 WHERE singleton=1 RETURNING value'
    ).get();
    if (!clock || !Number.isSafeInteger(clock.value)) throw new Error('Inbound admission sequence unavailable');
    this.db.prepare(`
      INSERT INTO inbound_jobs (
        id, chat_id, message_id, payload_json, state, next_attempt_at, created_at, updated_at, ingress_sequence
      ) VALUES (?, ?, ?, ?, 'pending', 0, ?, ?, ?)
    `).run(id, message.chatId, message.id,
      JSON.stringify({ ...message, provenance: readMetaProvenance(provenance, message) }), now, now, clock.value);
    this.event(id, undefined, 'pending', 'job_created', now);
    const createdJob = this.getJob(id);
    if (!createdJob) throw new Error(`Failed to load created inbound job ${id}`);
    return { job: createdJob, created: true };
  }

  claim(id: string, owner: string, now = Date.now(), leaseMs = 30_000): InboundJob | undefined {
    return this.atomic(() => {
      const job = this.getJob(id);
      if (!job || job.state !== 'pending' || job.nextAttemptAt > now) return undefined;
      const changed = this.db.prepare(`
        UPDATE inbound_jobs SET state='claimed', attempt_count=attempt_count+1,
        lease_expires_at=?, lease_owner=?, updated_at=? WHERE id=? AND state='pending'
      `).run(now + leaseMs, owner, now, id);
      if (changed.changes !== 1) return undefined;
      this.event(id, 'pending', 'claimed', 'claimed', now);
      return this.getJob(id);
    });
  }

  complete(id: string, now = Date.now()): InboundJob | undefined {
    return this.atomic(() => {
      const job = this.getJob(id);
      if (!job || (job.state !== 'claimed' && job.state !== 'pending')) return undefined;
      const changed = this.db.prepare(`
        UPDATE inbound_jobs SET state='completed', lease_expires_at=NULL, lease_owner=NULL, updated_at=?
        WHERE id=? AND state IN ('claimed','pending')
      `).run(now, id);
      if (changed.changes !== 1) return undefined;
      this.event(id, job.state, 'completed', 'work_done', now);
      return this.getJob(id);
    });
  }

  /**
   * Classified retry (issue #450): permanent failures (schema/validation/
   * identity) fail terminally at once; transient failures climb the
   * 30s/2m/10m/30m ladder to max 5 attempts instead of the old flat 3x5s,
   * so a two-minute outage no longer exhausts a customer's message.
   * Explicit options still cap attempts / override the delay (test seams).
   */
  failAttempt(id: string, error: string, now = Date.now(), options: Partial<FailAttemptOptions> = {}): InboundJob | undefined {
    return this.atomic(() => {
      const job = this.getJob(id);
      if (!job || job.state !== 'claimed') return undefined;
      const maxAttempts = options.maxAttempts ?? MAX_INBOUND_JOB_ATTEMPTS;
      const permanent = classifyFailure(error) === 'permanent';
      const willRetry = !permanent && job.attemptCount < maxAttempts;
      const delay = options.retryDelayMs ?? nextRetryDelayMs(INBOUND_JOB_RETRY_LADDER_MS, job.attemptCount) ?? 0;
      const nextState: InboundJobState = willRetry ? 'pending' : 'failed';
      const changed = this.db.prepare(`
        UPDATE inbound_jobs SET state=?, next_attempt_at=?, lease_expires_at=NULL, lease_owner=NULL,
        last_error=?, updated_at=? WHERE id=? AND state='claimed'
      `).run(nextState, willRetry ? now + delay : 0, error, now, id);
      if (changed.changes !== 1) return undefined;
      this.event(id, 'claimed', nextState,
        willRetry ? 'attempt_failed' : permanent ? 'permanent_failure' : 'attempts_exhausted', now);
      return this.getJob(id);
    });
  }

  /**
   * #495: replan after a sender edit invalidated the reply a finished job
   * produced. A completed or failed job re-enters pending carrying the
   * corrected payload, so a fresh turn answers the corrected text. A
   * pending or claimed job is never reopened under its owner — its turn
   * refreshes the focal text from the store instead — but its stored
   * payload is still refreshed for recovery replays.
   */
  reopenForReplan(id: string, payload: ChatMessage, now = Date.now()): { job: InboundJob; reopened: boolean } | undefined {
    return this.atomic(() => {
      const job = this.getJob(id);
      if (!job) return undefined;
      const payloadJson = JSON.stringify({ ...payload, provenance: job.provenance });
      if (job.state === 'pending' || job.state === 'claimed') {
        this.db.prepare('UPDATE inbound_jobs SET payload_json=?, updated_at=? WHERE id=?').run(payloadJson, now, id);
        const refreshed = this.getJob(id);
        return refreshed ? { job: refreshed, reopened: false } : undefined;
      }
      const changed = this.db.prepare(`
        UPDATE inbound_jobs SET state='pending', payload_json=?, attempt_count=0, next_attempt_at=0,
        lease_expires_at=NULL, lease_owner=NULL, last_error=NULL, updated_at=?
        WHERE id=? AND state IN ('completed','failed')
      `).run(payloadJson, now, id);
      if (changed.changes !== 1) return undefined;
      this.event(id, job.state, 'pending', 'replan_requested', now);
      const reopened = this.getJob(id);
      return reopened ? { job: reopened, reopened: true } : undefined;
    });
  }

  /** Operator requeue: a failed job re-enters pending with a fresh attempt budget. */
  requeue(id: string, now = Date.now()): InboundJob | undefined {
    return this.atomic(() => {
      const job = this.getJob(id);
      if (!job || job.state !== 'failed') return undefined;
      const changed = this.db.prepare(`
        UPDATE inbound_jobs SET state='pending', attempt_count=0, next_attempt_at=?,
        lease_expires_at=NULL, lease_owner=NULL, last_error=NULL, updated_at=?
        WHERE id=? AND state='failed'
      `).run(now, now, id);
      if (changed.changes !== 1) return undefined;
      this.event(id, 'failed', 'pending', 'requeued', now);
      return this.getJob(id);
    });
  }

  /** Terminally failed jobs awaiting operator action (dead-letter alert input). */
  failedCount(): number {
    const row = this.db.prepare<unknown, []>(
      `SELECT COUNT(*) AS c FROM inbound_jobs WHERE state='failed'`
    ).get();
    return readSqliteNumber(readSqliteRow(row), 'c');
  }

  listByState(state: InboundJobState, limit = 50): InboundJob[] {
    const bounded = Math.max(1, Math.min(200, Math.floor(limit) || 50));
    const rows = this.db.prepare<unknown, [string, number]>(`
      SELECT * FROM inbound_jobs WHERE state=? ORDER BY updated_at DESC LIMIT ?
    `).all(state, bounded);
    return rows.map((r) => this.rowToJob(r));
  }

  /** Returns expired claims to pending; the owner process is presumed dead. */
  recoverExpiredLeases(now = Date.now(), limit = 1_000): number {
    return this.atomic(() => {
      const rows = this.db.prepare<unknown, [number, number]>(`
        SELECT id FROM inbound_jobs WHERE state='claimed' AND lease_expires_at <= ? LIMIT ?
      `).all(now, limit);
      for (const value of rows) {
        const id = readSqliteText(readSqliteRow(value), 'id');
        const changed = this.db.prepare(`
          UPDATE inbound_jobs SET state='pending', lease_expires_at=NULL, lease_owner=NULL, updated_at=?
          WHERE id=? AND state='claimed'
        `).run(now, id);
        if (changed.changes === 1) this.event(id, 'claimed', 'pending', 'lease_expired', now);
      }
      return rows.length;
    });
  }

  /**
   * #451: read-only backlog summary for readiness. A pending job's age runs
   * from its creation; a claimed job is being worked, so it is counted but
   * does not age the backlog (its lease expiry returns it to pending).
   */
  getPendingSummary(now = Date.now()): { pendingCount: number; claimedCount: number; oldestPendingAgeMs: number } {
    const row = readSqliteRow(this.db.prepare(`
      SELECT
        COALESCE(SUM(CASE WHEN state = 'pending' THEN 1 ELSE 0 END), 0) AS pending_count,
        COALESCE(SUM(CASE WHEN state = 'claimed' THEN 1 ELSE 0 END), 0) AS claimed_count,
        MIN(CASE WHEN state = 'pending' THEN created_at END) AS oldest_pending_at
      FROM inbound_jobs
    `).get());
    const oldest = readNullableSqliteNumber(row, 'oldest_pending_at');
    return {
      pendingCount: readSqliteNumber(row, 'pending_count'),
      claimedCount: readSqliteNumber(row, 'claimed_count'),
      oldestPendingAgeMs: oldest === null ? 0 : Math.max(0, now - oldest),
    };
  }

  due(now = Date.now(), limit = 100): InboundJob[] {
    const rows = this.db.prepare<unknown, [number, number]>(`
      SELECT * FROM inbound_jobs WHERE state='pending' AND next_attempt_at <= ?
      ORDER BY created_at ASC LIMIT ?
    `).all(now, limit);
    return rows.map((r) => this.rowToJob(r));
  }

  getEvents(id: string): InboundJobEvent[] {
    const rows = this.db.prepare<unknown, [string]>('SELECT * FROM (SELECT *, rowid AS event_order FROM inbound_job_events WHERE job_id=? ORDER BY created_at DESC, rowid DESC LIMIT 100) ORDER BY created_at ASC, event_order ASC').all(id);
    return rows.map(value => {
      const row = readInboundEventRow(value);
      return {
        id: row.id, jobId: row.job_id, fromState: row.from_state === null ? undefined : decodeState(row.from_state),
        toState: decodeState(row.to_state), reason: row.reason, createdAt: row.created_at
      };
    });
  }
}
