import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { sqliteTransaction } from '../domain/sqlite-values';
import { isRecord } from '../mcp/records';
import { hashChatId } from '../observability/safe-log';
import { openDatabase } from '../persistence/sqlite/datastore';
import { dataFilePath } from '../persistence/sqlite/data-files';
import { migrateOwnedDatabase } from '../persistence/sqlite/migrations';

/**
 * #930: an insert-only audit where every row carries the hash of the row before it, so editing or
 * deleting a past row breaks the chain at that row and verification names where. Rows hold ids
 * and redacted before/after diffs, never message text or phone numbers.
 */
export type AuditKind = 'change' | 'read';

export interface AuditEntry {
  /** Who acted: 'owner', 'operator:<id>', 'system:<job>', 'mcp:<client>'. */
  actor: string;
  /** What happened, as a short code: 'settings.update', 'contact.export'. */
  action: string;
  /** The kind of thing it happened to: 'settings', 'contact', 'audit'. */
  entity: string;
  entityId: string;
}

export interface AuditRow extends AuditEntry {
  seq: number;
  at: number;
  kind: AuditKind;
  diff: Record<string, { before: unknown; after: unknown }> | null;
  prevHash: string;
  hash: string;
}

export interface AuditVerification {
  length: number;
  ok: boolean;
  /** The first row whose content or link no longer matches; absent when the chain is whole. */
  firstBreak?: { seq: number; reason: 'hash_mismatch' | 'link_mismatch' | 'gap' };
}

export const GENESIS_HASH = '0'.repeat(64);
export const REDACTED = '[redacted]';
const MAX_DIFF_FIELDS = 100;
const MAX_TEXT = 200;

// A field whose value could carry customer words, contact details or a credential.
const SENSITIVE_FIELD = /(phone|text|message|body|content|caption|transcript|email|address|name|note|password|secret|token|key|credential|cookie|session|prompt)/i;
// A value that looks like a phone number or a WhatsApp id, whatever its field is called.
const PHONE_LIKE = /(?:\+?\d[\d\s-]{6,}\d)|(?:@(?:s\.whatsapp\.net|lid|g\.us)\b)/;

type RawRow = {
  seq: number; at: number; actor: string; action: string; entity: string; entity_id: string;
  kind: string; diff_json: string | null; prev_hash: string; hash: string;
};

/** Ids that name a person are kept only as a hash, so the chain can join on them without holding them. */
export function auditEntityId(entityId: string): string {
  const id = entityId.trim().slice(0, MAX_TEXT);
  return PHONE_LIKE.test(id) ? `h:${hashChatId(id)}` : id;
}

function redactValue(field: string, value: unknown): unknown {
  if (value === undefined || value === null) return null;
  if (SENSITIVE_FIELD.test(field)) return REDACTED;
  if (typeof value === 'string') return PHONE_LIKE.test(value) ? REDACTED : value.slice(0, MAX_TEXT);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  // Nested values are summarized, never copied, so nothing below the top level can leak.
  return Array.isArray(value) ? `[list of ${value.length}]` : '[object]';
}

/** The fields that changed between two snapshots, each value redacted by its name and shape. */
export function redactedDiff(before: unknown, after: unknown): Record<string, { before: unknown; after: unknown }> {
  const left = isRecord(before) ? before : {};
  const right = isRecord(after) ? after : {};
  const diff: Record<string, { before: unknown; after: unknown }> = {};
  const fields = [...new Set([...Object.keys(left), ...Object.keys(right)])].toSorted();
  for (const field of fields) {
    if (Object.keys(diff).length >= MAX_DIFF_FIELDS) break;
    if (JSON.stringify(left[field]) === JSON.stringify(right[field])) continue;
    diff[field] = { before: redactValue(field, left[field]), after: redactValue(field, right[field]) };
  }
  return diff;
}

function rowHash(prevHash: string, row: Omit<AuditRow, 'hash' | 'prevHash'>): string {
  const canonical = JSON.stringify([row.seq, row.at, row.actor, row.action, row.entity, row.entityId, row.kind, row.diff]);
  return createHash('sha256').update(prevHash).update('\n').update(canonical).digest('hex');
}

function mapRow(row: RawRow): AuditRow {
  return {
    seq: row.seq, at: row.at, actor: row.actor, action: row.action, entity: row.entity, entityId: row.entity_id,
    kind: row.kind === 'read' ? 'read' : 'change',
    diff: row.diff_json === null ? null : JSON.parse(row.diff_json),
    prevHash: row.prev_hash, hash: row.hash,
  };
}

export class AuditChain {
  private readonly db: Database;
  private readonly now: () => number;

  constructor({ dbPath = dataFilePath('auditChain'), now = () => Date.now() }: { dbPath?: string; now?: () => number } = {}) {
    if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
    this.db = openDatabase(dbPath);
    this.now = now;
    migrateOwnedDatabase(this.db, 'security.audit_chain', [{ version: 1, name: 'baseline', up: (db) => {
      db.run(`CREATE TABLE IF NOT EXISTS audit_chain (
        seq INTEGER PRIMARY KEY, at INTEGER NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL,
        entity TEXT NOT NULL, entity_id TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('change','read')),
        diff_json TEXT, prev_hash TEXT NOT NULL, hash TEXT NOT NULL UNIQUE)`);
      // Insert-only through this connection; a file edited from outside still fails verify.
      db.run(`CREATE TRIGGER IF NOT EXISTS audit_chain_no_update BEFORE UPDATE ON audit_chain
        BEGIN SELECT RAISE(ABORT, 'audit_chain is append-only'); END`);
      db.run(`CREATE TRIGGER IF NOT EXISTS audit_chain_no_delete BEFORE DELETE ON audit_chain
        BEGIN SELECT RAISE(ABORT, 'audit_chain is append-only'); END`);
    } }]);
  }

  /** An entity change, with only the fields that changed, redacted. */
  recordChange(entry: AuditEntry, before: unknown, after: unknown): AuditRow {
    return this.append(entry, 'change', redactedDiff(before, after));
  }

  /** A sensitive read: a customer file, a conversation, an export, the audit itself. */
  recordRead(entry: AuditEntry): AuditRow {
    return this.append(entry, 'read', null);
  }

  private append(entry: AuditEntry, kind: AuditKind, diff: AuditRow['diff']): AuditRow {
    const actor = entry.actor.trim().slice(0, MAX_TEXT);
    const action = entry.action.trim().slice(0, MAX_TEXT);
    const entity = entry.entity.trim().slice(0, MAX_TEXT);
    if (!actor || !action || !entity || !entry.entityId.trim()) throw new Error('An audit row needs an actor, action, entity and id');
    return sqliteTransaction(this.db, 'immediate', () => {
      const last = this.db.query<{ seq: number; hash: string }, []>('SELECT seq, hash FROM audit_chain ORDER BY seq DESC LIMIT 1').get();
      const base = { seq: (last?.seq ?? 0) + 1, at: this.now(), actor, action, entity, entityId: auditEntityId(entry.entityId), kind, diff };
      const prevHash = last?.hash ?? GENESIS_HASH;
      const hash = rowHash(prevHash, base);
      this.db.query(`INSERT INTO audit_chain (seq, at, actor, action, entity, entity_id, kind, diff_json, prev_hash, hash)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        base.seq, base.at, actor, action, entity, base.entityId, kind, diff === null ? null : JSON.stringify(diff), prevHash, hash);
      return { ...base, prevHash, hash };
    });
  }

  /** Rows newest first, for the audit view; reading them is itself a sensitive read when audited by the caller. */
  list(limit = 100): AuditRow[] {
    const bounded = Math.max(1, Math.min(limit, 1000));
    return this.db.query<RawRow, [number]>('SELECT * FROM audit_chain ORDER BY seq DESC LIMIT ?').all(bounded).map(mapRow);
  }

  /** Walks the chain from the first row and stops at the first row that no longer fits. */
  verify(): AuditVerification {
    let expectedPrev = GENESIS_HASH;
    let expectedSeq = 1;
    let length = 0;
    for (const raw of this.db.query<RawRow, []>('SELECT * FROM audit_chain ORDER BY seq ASC').iterate()) {
      const row = mapRow(raw);
      if (row.seq !== expectedSeq) return { length, ok: false, firstBreak: { seq: expectedSeq, reason: 'gap' } };
      if (row.prevHash !== expectedPrev) return { length, ok: false, firstBreak: { seq: row.seq, reason: 'link_mismatch' } };
      const { hash: _hash, prevHash: _prev, ...content } = row;
      if (rowHash(row.prevHash, content) !== row.hash) return { length, ok: false, firstBreak: { seq: row.seq, reason: 'hash_mismatch' } };
      expectedPrev = row.hash;
      expectedSeq += 1;
      length += 1;
    }
    return { length, ok: true };
  }

  close(): void {
    this.db.close();
  }
}
