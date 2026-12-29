/**
 * #923: standing agreements with one contact ("approves only on Fridays", "talk to Ana, not the
 * owner", "pays on the 15th"), written by the owner or the team as rules, typed by kind. Closing
 * keeps the row, so the history stays. Agreement text is the contact's data: it never enters logs,
 * and data-subject erasure (src/persistence/data-subject/inventory.ts) owns its lifetime.
 */
import type { Database } from 'bun:sqlite';
import { readSqliteNumber, readSqliteRow, readSqliteText, sqliteTransaction } from './sqlite-values';
import type { ChatSummary } from './types';

export const AGREEMENT_KINDS = ['meeting', 'approval', 'deadline', 'payment', 'contact', 'other'] as const;
export type AgreementKind = typeof AGREEMENT_KINDS[number];
export const MAX_AGREEMENT_CHARS = 280;
export const MAX_OPEN_AGREEMENTS_PER_CHAT = 20;
const MAX_AUTHOR_CHARS = 128;
const MAX_LIST = 200;

export interface ContactAgreement {
  readonly id: string;
  readonly chatId: string;
  readonly kind: AgreementKind;
  readonly body: string;
  readonly authorId: string;
  readonly status: 'open' | 'closed';
  readonly createdAt: number;
  readonly closedAt?: number;
  readonly closedBy?: string;
}

export type AgreementFailure =
  | 'chat_not_found' | 'invalid_kind' | 'invalid_body' | 'invalid_author' | 'too_many_open' | 'not_found' | 'already_closed';
export type AgreementResult = { ok: true; agreement: ContactAgreement } | { ok: false; reason: AgreementFailure };

export const isAgreementKind = (value: unknown): value is AgreementKind =>
  typeof value === 'string' && (AGREEMENT_KINDS as readonly string[]).includes(value);

export function createContactAgreementsTable(db: Database): void {
  db.run(`
    CREATE TABLE IF NOT EXISTS contact_agreements (
      id TEXT PRIMARY KEY,
      chat_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      body TEXT NOT NULL,
      author_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open',
      created_at INTEGER NOT NULL,
      closed_at INTEGER,
      closed_by TEXT
    );
  `);
  db.run('CREATE INDEX IF NOT EXISTS idx_contact_agreements_chat ON contact_agreements(chat_id, status, created_at DESC, id DESC);');
}

function decode(value: unknown): ContactAgreement {
  const row = readSqliteRow(value);
  const kind = readSqliteText(row, 'kind');
  const closedAt = row.closed_at;
  const closedBy = row.closed_by;
  return {
    id: readSqliteText(row, 'id'),
    chatId: readSqliteText(row, 'chat_id'),
    kind: isAgreementKind(kind) ? kind : 'other',
    body: readSqliteText(row, 'body'),
    authorId: readSqliteText(row, 'author_id'),
    status: readSqliteText(row, 'status') === 'closed' ? 'closed' : 'open',
    createdAt: readSqliteNumber(row, 'created_at'),
    ...(typeof closedAt === 'number' ? { closedAt } : {}),
    ...(typeof closedBy === 'string' ? { closedBy } : {}),
  };
}

const bounded = (raw: string, max: number): string | undefined => {
  const trimmed = raw.trim();
  return trimmed && trimmed.length <= max ? trimmed : undefined;
};

export class ContactAgreementsStore {
  constructor(
    private readonly db: Database,
    private readonly getChat: (chatId: string) => ChatSummary | undefined,
  ) {}

  /** Open agreements first, newest first within each status; closed ones only when asked. */
  list(chatId: string, options: { includeClosed?: boolean } = {}): ContactAgreement[] {
    const status = options.includeClosed ? '' : " AND status = 'open'";
    return this.db.query(
      `SELECT * FROM contact_agreements WHERE chat_id = ?${status}
       ORDER BY CASE status WHEN 'open' THEN 0 ELSE 1 END, created_at DESC, id DESC LIMIT ?`,
    ).all(chatId, MAX_LIST).map(decode);
  }

  add(input: { chatId: string; kind: unknown; body: string; authorId: string; now?: number }): AgreementResult {
    if (!isAgreementKind(input.kind)) return { ok: false, reason: 'invalid_kind' };
    const body = bounded(input.body, MAX_AGREEMENT_CHARS);
    if (!body) return { ok: false, reason: 'invalid_body' };
    const authorId = bounded(input.authorId, MAX_AUTHOR_CHARS);
    if (!authorId) return { ok: false, reason: 'invalid_author' };
    const kind = input.kind;
    const now = input.now ?? Date.now();
    return sqliteTransaction(this.db, 'immediate', (): AgreementResult => {
      if (!this.getChat(input.chatId)) return { ok: false, reason: 'chat_not_found' };
      const open = this.db.query("SELECT COUNT(*) AS n FROM contact_agreements WHERE chat_id = ? AND status = 'open'").get(input.chatId);
      if (readSqliteNumber(readSqliteRow(open), 'n') >= MAX_OPEN_AGREEMENTS_PER_CHAT) return { ok: false, reason: 'too_many_open' };
      const id = crypto.randomUUID();
      this.db.run(
        'INSERT INTO contact_agreements (id, chat_id, kind, body, author_id, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?);',
        [id, input.chatId, kind, body, authorId, 'open', now],
      );
      return { ok: true, agreement: { id, chatId: input.chatId, kind, body, authorId, status: 'open', createdAt: now } };
    });
  }

  /** Closing ends an agreement without deleting it, so its history stays. */
  close(input: { chatId: string; id: string; actorId: string; now?: number }): AgreementResult {
    const actorId = bounded(input.actorId, MAX_AUTHOR_CHARS);
    if (!actorId) return { ok: false, reason: 'invalid_author' };
    const now = input.now ?? Date.now();
    return sqliteTransaction(this.db, 'immediate', (): AgreementResult => {
      const row = this.db.query('SELECT * FROM contact_agreements WHERE chat_id = ? AND id = ?').get(input.chatId, input.id);
      if (row === null) return { ok: false, reason: 'not_found' };
      const existing = decode(row);
      if (existing.status === 'closed') return { ok: false, reason: 'already_closed' };
      this.db.run("UPDATE contact_agreements SET status = 'closed', closed_at = ?, closed_by = ? WHERE id = ?;", [now, actorId, input.id]);
      return { ok: true, agreement: { ...existing, status: 'closed', closedAt: now, closedBy: actorId } };
    });
  }
}
