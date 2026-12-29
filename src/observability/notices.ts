import { randomUUID } from 'node:crypto';
import type { Database } from 'bun:sqlite';
import { runMigrations } from '../persistence/sqlite/migrations';
import {
  readNullableSqliteNumber,
  readSqliteNumber,
  readSqliteRow,
  readSqliteText,
  sqliteTransaction,
} from '../domain/sqlite-values';

/**
 * #925: deduped per-person operator notification center (avisos), adapted
 * from matheusmongarde/zapflow (MIT) server/avisos.mjs @ 4a27468 — the
 * born-once unique-key idea, rebuilt for this stack.
 *
 * One substrate for operator alerts that today scatter across broadcast /
 * proactive internals and the single-purpose WebhookAlert dedup: a notice
 * is born exactly once per unique key (same condition + date never
 * re-notifies; a changed condition carries a new key and is a new
 * notice), routed to a responsible person plus subscribers, with read
 * state per person. #899 (SLA ladder) and #920 (daily owner report) are
 * producers/consumers of this surface, not replacements for it.
 *
 * Privacy is enforced at write time, fail closed: titles and bodies that
 * carry a phone-like digit sequence are refused, so a notice can never
 * hold raw customer text or a phone number. Producers pass counts, kinds
 * and ages — metadata only. Staff WhatsApp delivery is deliberately not
 * here; if it is ever added it must pass SendLedger like every send.
 */

export type NoticeSeverity = 'info' | 'warning' | 'critical';

export function isNoticeSeverity(value: unknown): value is NoticeSeverity {
  return value === 'info' || value === 'warning' || value === 'critical';
}
export type NoticeRole = 'responsible' | 'subscriber';

export const OWNER_PERSON_ID = 'owner';
export const NOTICE_DEFAULT_TTL_MS = 30 * 86_400_000;
/** Resolved/expired notices stay queryable this long before sweep prunes them. */
export const NOTICE_PRUNE_AFTER_MS = 30 * 86_400_000;
export const NOTICE_SWEEP_INTERVAL_MS = 5 * 60_000;

const MAX_KEY_CHARS = 200;
const MAX_KIND_CHARS = 64;
const MAX_TITLE_CHARS = 160;
const MAX_BODY_CHARS = 1000;
const MAX_RECIPIENTS = 50;
const MAX_LIST_LIMIT = 200;
const PERSON_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const KIND_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export interface NoticeRecipient {
  personId: string;
  role: NoticeRole;
  readAt: number | null;
}

export interface OperatorNotice {
  id: string;
  key: string;
  kind: string;
  severity: NoticeSeverity;
  title: string;
  body: string;
  createdAt: number;
  expiresAt: number;
  resolvedAt: number | null;
  recipients: NoticeRecipient[];
}

/** One person's inbox row: the notice plus that person's own read state. */
export interface PersonNotice extends OperatorNotice {
  role: NoticeRole;
  readAt: number | null;
}

export interface RaiseNoticeInput {
  /** Unique dedup key, conventionally noticeKey(kind, condition, dateBucket). */
  key: string;
  kind: string;
  severity?: NoticeSeverity;
  title: string;
  body?: string;
  /** Defaults to the owner when neither responsible nor subscribers name anyone. */
  responsible?: string;
  subscribers?: readonly string[];
  expiresAt?: number;
  now?: number;
}

export interface RaiseNoticeResult {
  notice: OperatorNotice;
  /** False when the key already existed — born-once, nothing re-notified. */
  created: boolean;
}

export interface NoticeSummary {
  active: number;
  resolved: number;
  bySeverity: Record<NoticeSeverity, number>;
}

/**
 * The conventional dedup key: same kind + condition + date bucket is the
 * same notice forever; any change in condition (or a new date) is a new
 * one. Segments are slug-checked so keys stay log- and URL-safe.
 */
export function noticeKey(kind: string, condition: string, dateBucket: string): string {
  for (const [field, value] of [['kind', kind], ['condition', condition], ['dateBucket', dateBucket]] as const) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value) || value.length > 80) {
      throw new Error(`notice ${field} must be a slug of at most 80 characters`);
    }
  }
  return `${kind}:${condition}:${dateBucket}`;
}

/**
 * Linear scan for a phone-like sequence: a run of digits and phone
 * separators holding at least 9 digits. Dates (2026-12-27, 8 digits) and
 * grouped amounts (1,000) stay legal; +20 100 123 4567 does not.
 */
export function containsPhoneLikeSequence(text: string): boolean {
  let digits = 0;
  for (const char of text) {
    if (char >= '0' && char <= '9') {
      digits += 1;
      if (digits >= 9) return true;
    } else if (char !== '+' && char !== '(' && char !== ')' && char !== '-' && char !== '.' && char !== ' ') {
      digits = 0;
    }
  }
  return false;
}

function assertPersonId(personId: string): string {
  if (!PERSON_ID_PATTERN.test(personId)) {
    throw new Error(`person id must be a slug of at most 64 characters: ${personId.slice(0, 32)}`);
  }
  return personId;
}

function assertNoticeText(field: string, value: string, maxChars: number): string {
  const trimmed = value.trim();
  if (!trimmed) throw new Error(`notice ${field} is required`);
  if (trimmed.length > maxChars) throw new Error(`notice ${field} exceeds ${maxChars} characters`);
  if (containsPhoneLikeSequence(trimmed)) {
    throw new Error(`notice ${field} must not contain a phone number or raw customer text`);
  }
  return trimmed;
}

interface ValidatedRaise {
  key: string;
  kind: string;
  severity: NoticeSeverity;
  title: string;
  body: string;
  recipients: Array<{ personId: string; role: NoticeRole }>;
  expiresAt: number;
  now: number;
}

function validateRaise(input: RaiseNoticeInput): ValidatedRaise {
  const now = input.now ?? Date.now();
  const key = input.key?.trim() ?? '';
  if (!key || key.length > MAX_KEY_CHARS || /\s/.test(key)) {
    throw new Error(`notice key must be a non-empty slug of at most ${MAX_KEY_CHARS} characters`);
  }
  const kind = input.kind?.trim() ?? '';
  if (!KIND_PATTERN.test(kind) || kind.length > MAX_KIND_CHARS) {
    throw new Error('notice kind must be a lowercase slug');
  }
  const severity = input.severity ?? 'info';
  if (severity !== 'info' && severity !== 'warning' && severity !== 'critical') {
    throw new Error('notice severity must be info, warning or critical');
  }
  const title = assertNoticeText('title', input.title ?? '', MAX_TITLE_CHARS);
  const body = input.body ? assertNoticeText('body', input.body, MAX_BODY_CHARS) : '';
  const recipients: Array<{ personId: string; role: NoticeRole }> = [];
  const seen = new Set<string>();
  const add = (personId: string | undefined, role: NoticeRole) => {
    if (personId === undefined) return;
    assertPersonId(personId);
    if (seen.has(personId)) return;
    seen.add(personId);
    recipients.push({ personId, role });
  };
  add(input.responsible, 'responsible');
  for (const subscriber of input.subscribers ?? []) add(subscriber, 'subscriber');
  if (recipients.length === 0) recipients.push({ personId: OWNER_PERSON_ID, role: 'responsible' });
  if (recipients.length > MAX_RECIPIENTS) {
    throw new Error(`notice recipients exceed the cap of ${MAX_RECIPIENTS}`);
  }
  const expiresAt = input.expiresAt ?? now + NOTICE_DEFAULT_TTL_MS;
  if (!Number.isFinite(expiresAt) || expiresAt <= now) {
    throw new Error('notice expiresAt must be in the future');
  }
  return { key, kind, severity, title, body, recipients, expiresAt, now };
}

export class NoticeStore {
  private lastSweepAt: number | undefined;

  constructor(private readonly db: Database) {
    runMigrations(db, 'operator-notices', [
      {
        version: 1,
        name: 'baseline',
        up: (database) => {
          database.run(`
            CREATE TABLE IF NOT EXISTS operator_notices (
              id TEXT PRIMARY KEY,
              dedup_key TEXT NOT NULL UNIQUE,
              kind TEXT NOT NULL,
              severity TEXT NOT NULL CHECK (severity IN ('info', 'warning', 'critical')),
              title TEXT NOT NULL,
              body TEXT NOT NULL DEFAULT '',
              created_at INTEGER NOT NULL,
              expires_at INTEGER NOT NULL,
              resolved_at INTEGER
            );
            CREATE INDEX IF NOT EXISTS idx_operator_notices_active
              ON operator_notices(resolved_at, expires_at, created_at DESC);
            CREATE TABLE IF NOT EXISTS operator_notice_recipients (
              notice_id TEXT NOT NULL REFERENCES operator_notices(id) ON DELETE CASCADE,
              person_id TEXT NOT NULL,
              role TEXT NOT NULL CHECK (role IN ('responsible', 'subscriber')),
              read_at INTEGER,
              PRIMARY KEY (notice_id, person_id)
            );
            CREATE INDEX IF NOT EXISTS idx_operator_notice_recipients_person
              ON operator_notice_recipients(person_id, read_at);
          `);
        },
      },
    ]);
  }

  /**
   * Born-once raise: the first writer for a key creates the notice and
   * its routing; later raises of the same key return the existing notice
   * untouched (read state and resolution survive) except that naming a
   * new recipient widens routing to that person.
   */
  raise(input: RaiseNoticeInput): RaiseNoticeResult {
    const valid = validateRaise(input);
    return sqliteTransaction(this.db, 'immediate', () => {
      const existing = this.byKey(valid.key);
      if (existing) {
        for (const recipient of valid.recipients) {
          this.db.query(
            `INSERT OR IGNORE INTO operator_notice_recipients(notice_id, person_id, role)
             VALUES (?, ?, ?)`,
          ).run(existing.id, recipient.personId, recipient.role);
        }
        return { notice: this.byKey(valid.key) ?? existing, created: false };
      }
      const id = randomUUID();
      this.db.query(
        `INSERT INTO operator_notices(id, dedup_key, kind, severity, title, body, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(id, valid.key, valid.kind, valid.severity, valid.title, valid.body, valid.now, valid.expiresAt);
      for (const recipient of valid.recipients) {
        this.db.query(
          `INSERT INTO operator_notice_recipients(notice_id, person_id, role) VALUES (?, ?, ?)`,
        ).run(id, recipient.personId, recipient.role);
      }
      const notice = this.byKey(valid.key);
      if (!notice) throw new Error('notice insert did not persist');
      return { notice, created: true };
    });
  }

  /** Active (unresolved, unexpired) inbox for one person, newest first. */
  listForPerson(
    personId: string,
    options: { limit?: number; unreadOnly?: boolean; now?: number } = {},
  ): PersonNotice[] {
    assertPersonId(personId);
    const now = options.now ?? Date.now();
    const limit = Math.min(Math.max(options.limit ?? 50, 1), MAX_LIST_LIMIT);
    const rows = this.db.query(
      `SELECT n.*, r.role AS my_role, r.read_at AS my_read_at
       FROM operator_notices n
       JOIN operator_notice_recipients r ON r.notice_id = n.id AND r.person_id = ?
       WHERE n.resolved_at IS NULL AND n.expires_at > ?
       ${options.unreadOnly ? 'AND r.read_at IS NULL' : ''}
       ORDER BY n.created_at DESC, n.id DESC LIMIT ?`,
    ).all(personId, now, limit);
    return rows.map((row) => {
      const record = readSqliteRow(row);
      const notice = this.noticeFromRow(record);
      const personNotice: PersonNotice = {
        id: notice.id, key: notice.key, kind: notice.kind, severity: notice.severity,
        title: notice.title, body: notice.body, createdAt: notice.createdAt,
        expiresAt: notice.expiresAt, resolvedAt: notice.resolvedAt,
        recipients: notice.recipients,
        role: readSqliteText(record, 'my_role') === 'responsible' ? 'responsible' : 'subscriber',
        readAt: readNullableSqliteNumber(record, 'my_read_at'),
      };
      return personNotice;
    });
  }

  unreadCount(personId: string, now = Date.now()): number {
    assertPersonId(personId);
    const row = this.db.query(
      `SELECT COUNT(*) AS c FROM operator_notices n
       JOIN operator_notice_recipients r ON r.notice_id = n.id AND r.person_id = ?
       WHERE n.resolved_at IS NULL AND n.expires_at > ? AND r.read_at IS NULL`,
    ).get(personId, now);
    return row ? readSqliteNumber(readSqliteRow(row), 'c') : 0;
  }

  /** Marks one notice read for one person only; false when not routed to them. */
  markRead(personId: string, noticeId: string, now = Date.now()): boolean {
    assertPersonId(personId);
    const routed = this.db.query(
      'SELECT read_at FROM operator_notice_recipients WHERE notice_id = ? AND person_id = ?',
    ).get(noticeId, personId);
    if (!routed) return false;
    this.db.query(
      `UPDATE operator_notice_recipients SET read_at = ?
       WHERE notice_id = ? AND person_id = ? AND read_at IS NULL`,
    ).run(now, noticeId, personId);
    return true;
  }

  markAllRead(personId: string, now = Date.now()): number {
    assertPersonId(personId);
    const result = this.db.query(
      `UPDATE operator_notice_recipients SET read_at = ?
       WHERE person_id = ? AND read_at IS NULL
         AND notice_id IN (SELECT id FROM operator_notices WHERE resolved_at IS NULL AND expires_at > ?)`,
    ).run(now, personId, now);
    return result.changes;
  }

  /** Resolves by dedup key (the producer's handle); false when already resolved/absent. */
  resolveByKey(key: string, now = Date.now()): boolean {
    const result = this.db.query(
      'UPDATE operator_notices SET resolved_at = ? WHERE dedup_key = ? AND resolved_at IS NULL',
    ).run(now, key);
    return result.changes > 0;
  }

  summary(now = Date.now()): NoticeSummary {
    const rows = this.db.query(
      `SELECT severity, COUNT(*) AS c FROM operator_notices
       WHERE resolved_at IS NULL AND expires_at > ? GROUP BY severity`,
    ).all(now);
    const bySeverity: Record<NoticeSeverity, number> = { info: 0, warning: 0, critical: 0 };
    for (const row of rows) {
      const record = readSqliteRow(row);
      const severity = readSqliteText(record, 'severity');
      if (severity === 'info' || severity === 'warning' || severity === 'critical') {
        bySeverity[severity] = readSqliteNumber(record, 'c');
      }
    }
    const resolvedRow = this.db.query(
      'SELECT COUNT(*) AS c FROM operator_notices WHERE resolved_at IS NOT NULL',
    ).get();
    return {
      active: bySeverity.info + bySeverity.warning + bySeverity.critical,
      resolved: resolvedRow ? readSqliteNumber(readSqliteRow(resolvedRow), 'c') : 0,
      bySeverity,
    };
  }

  /**
   * Lifecycle sweep: prunes notices resolved or expired longer than the
   * prune window ago (recipients cascade). Active notices never prune.
   */
  sweep(now = Date.now()): { pruned: number } {
    this.lastSweepAt = now;
    const cutoff = now - NOTICE_PRUNE_AFTER_MS;
    const result = this.db.query(
      `DELETE FROM operator_notices
       WHERE (resolved_at IS NOT NULL AND resolved_at < ?)
          OR (resolved_at IS NULL AND expires_at < ?)`,
    ).run(cutoff, cutoff);
    return { pruned: result.changes };
  }

  /** Throttled sweep for timer callers; null when the interval has not elapsed. */
  sweepIfDue(now = Date.now()): { pruned: number } | null {
    if (this.lastSweepAt !== undefined && now - this.lastSweepAt < NOTICE_SWEEP_INTERVAL_MS) {
      return null;
    }
    return this.sweep(now);
  }

  private byKey(key: string): OperatorNotice | undefined {
    const row = this.db.query('SELECT * FROM operator_notices WHERE dedup_key = ?').get(key);
    return row ? this.noticeFromRow(readSqliteRow(row)) : undefined;
  }

  private noticeFromRow(record: Record<string, unknown>): OperatorNotice {
    const id = readSqliteText(record, 'id');
    const recipientRows = this.db.query(
      `SELECT person_id, role, read_at FROM operator_notice_recipients
       WHERE notice_id = ? ORDER BY CASE role WHEN 'responsible' THEN 0 ELSE 1 END, person_id`,
    ).all(id);
    const severity = readSqliteText(record, 'severity');
    return {
      id,
      key: readSqliteText(record, 'dedup_key'),
      kind: readSqliteText(record, 'kind'),
      severity: severity === 'warning' || severity === 'critical' ? severity : 'info',
      title: readSqliteText(record, 'title'),
      body: readSqliteText(record, 'body'),
      createdAt: readSqliteNumber(record, 'created_at'),
      expiresAt: readSqliteNumber(record, 'expires_at'),
      resolvedAt: readNullableSqliteNumber(record, 'resolved_at'),
      recipients: recipientRows.map((row) => {
        const recipient = readSqliteRow(row);
        return {
          personId: readSqliteText(recipient, 'person_id'),
          role: readSqliteText(recipient, 'role') === 'responsible' ? 'responsible' : 'subscriber',
          readAt: readNullableSqliteNumber(recipient, 'read_at'),
        };
      }),
    };
  }
}

/** Structural shape of a CRM webhook alert, so this module stays decoupled from crm/. */
export interface WebhookAlertNoticeInput {
  id: string;
  endpointId: string;
  kind: string;
  createdAt: number;
}

function webhookNoticeKey(alert: WebhookAlertNoticeInput): string {
  return noticeKey('webhook-alert', `${alert.endpointId}-${alert.kind}`, alert.id);
}

/**
 * First producer on the substrate: a CRM webhook alert becomes a
 * metadata-only owner notice (kind only — the alert message can carry a
 * receiver URL and never rides into the inbox). Born-once per alert id.
 */
export function raiseWebhookNotice(
  store: NoticeStore,
  alert: WebhookAlertNoticeInput,
): RaiseNoticeResult {
  return store.raise({
    key: webhookNoticeKey(alert),
    kind: 'webhook-alert',
    severity: 'warning',
    title: 'Webhook endpoint alert',
    body: `Alert kind: ${alert.kind}. Open CRM webhooks for endpoint detail.`,
    responsible: OWNER_PERSON_ID,
    now: alert.createdAt,
  });
}

export function resolveWebhookNotice(
  store: NoticeStore,
  alert: WebhookAlertNoticeInput,
  now = Date.now(),
): boolean {
  return store.resolveByKey(webhookNoticeKey(alert), now);
}
