/**
 * #961: durable owner-review flags for the group anti-forward guard.
 *
 * One row per flagged message, deduped on (chat_id, message_id) so a
 * redelivery can never create a second notice. Metadata only: provenance,
 * mode, and signal classes — never the message text. The row is the audit
 * record; resolving keeps the first verdict. This is the held item the
 * #925 notice center composes with when it lands (dedupe key chat+message).
 */
import type { Database } from 'bun:sqlite';
import { readSqliteNumber, readSqliteRow, readSqliteText, sqliteTransaction } from './sqlite-values';
import type {
  AntiForwardMode,
  AntiForwardReason,
  ForwardedNewsletterProvenance,
  SalesSignal,
} from './group-anti-forward';
import { SALES_SIGNALS } from './group-anti-forward';

export const ANTI_FORWARD_RESOLUTIONS = ['dismissed', 'exempted_sender', 'exempted_channel'] as const;
export type AntiForwardResolution = typeof ANTI_FORWARD_RESOLUTIONS[number];

export interface AntiForwardFlag {
  readonly id: string;
  readonly chatId: string;
  readonly messageId: string;
  readonly sender: string;
  readonly mode: AntiForwardMode;
  readonly reason: Extract<AntiForwardReason, 'forwarded_newsletter' | 'sales_signals'>;
  readonly signals: SalesSignal[];
  readonly newsletterJid?: string;
  readonly newsletterName?: string;
  readonly serverMessageId?: number;
  readonly status: 'open' | 'resolved';
  readonly resolution?: AntiForwardResolution;
  readonly resolvedBy?: string;
  readonly resolvedAt?: number;
  readonly createdAt: number;
}

export const DEFAULT_FLAGS_LIMIT = 50;
export const MAX_FLAGS_LIMIT = 200;

export function createGroupAntiForwardTable(db: Database): void {
  db.run(`
    CREATE TABLE IF NOT EXISTS group_anti_forward_flags (
      id TEXT PRIMARY KEY,
      chat_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      sender TEXT NOT NULL,
      mode TEXT NOT NULL,
      reason TEXT NOT NULL,
      signals_json TEXT NOT NULL DEFAULT '[]',
      newsletter_jid TEXT,
      newsletter_name TEXT,
      server_message_id INTEGER,
      status TEXT NOT NULL DEFAULT 'open',
      resolution TEXT,
      resolved_by TEXT,
      resolved_at INTEGER,
      created_at INTEGER NOT NULL,
      UNIQUE(chat_id, message_id)
    );
  `);
  db.run(
    'CREATE INDEX IF NOT EXISTS idx_group_anti_forward_flags_status ON group_anti_forward_flags(status, created_at DESC, id DESC);',
  );
  db.run(
    'CREATE INDEX IF NOT EXISTS idx_group_anti_forward_flags_chat ON group_anti_forward_flags(chat_id, created_at DESC);',
  );
}

// The store writes signals_json itself, so a row that does not hold a JSON
// array of known signals is damage: fail loudly instead of showing no signals.
function decodeSignals(raw: string): SalesSignal[] {
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) throw new Error('Invalid anti-forward signals_json: expected an array');
  return parsed.map((entry): SalesSignal => {
    const signal = SALES_SIGNALS.find((known) => known === entry);
    if (signal === undefined) throw new Error('Invalid anti-forward signal in signals_json');
    return signal;
  });
}

function optionalText(row: Record<string, unknown>, key: string): string | undefined {
  const value = row[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function optionalNumber(row: Record<string, unknown>, key: string): number | undefined {
  const value = row[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function decodeFlag(value: unknown): AntiForwardFlag {
  const row = readSqliteRow(value);
  const mode = readSqliteText(row, 'mode');
  const reason = readSqliteText(row, 'reason');
  const status = readSqliteText(row, 'status');
  const resolution = optionalText(row, 'resolution');
  return {
    id: readSqliteText(row, 'id'),
    chatId: readSqliteText(row, 'chat_id'),
    messageId: readSqliteText(row, 'message_id'),
    sender: readSqliteText(row, 'sender'),
    mode: mode === 'sales-guard' ? 'sales-guard' : 'flag',
    reason: reason === 'sales_signals' ? 'sales_signals' : 'forwarded_newsletter',
    signals: decodeSignals(readSqliteText(row, 'signals_json')),
    ...(optionalText(row, 'newsletter_jid') ? { newsletterJid: optionalText(row, 'newsletter_jid') } : {}),
    ...(optionalText(row, 'newsletter_name') ? { newsletterName: optionalText(row, 'newsletter_name') } : {}),
    ...(optionalNumber(row, 'server_message_id') !== undefined
      ? { serverMessageId: optionalNumber(row, 'server_message_id') } : {}),
    status: status === 'resolved' ? 'resolved' : 'open',
    ...(ANTI_FORWARD_RESOLUTIONS.find((entry) => entry === resolution)
      ? { resolution: ANTI_FORWARD_RESOLUTIONS.find((entry) => entry === resolution) } : {}),
    ...(optionalText(row, 'resolved_by') ? { resolvedBy: optionalText(row, 'resolved_by') } : {}),
    ...(optionalNumber(row, 'resolved_at') !== undefined
      ? { resolvedAt: optionalNumber(row, 'resolved_at') } : {}),
    createdAt: readSqliteNumber(row, 'created_at'),
  };
}

const COLUMNS = `id, chat_id, message_id, sender, mode, reason, signals_json,
  newsletter_jid, newsletter_name, server_message_id, status, resolution,
  resolved_by, resolved_at, created_at`;

export class GroupAntiForwardStore {
  constructor(private readonly db: Database) {}

  /** Insert-or-return-existing: a replayed delivery never duplicates the notice. */
  createFlag(input: {
    chatId: string;
    messageId: string;
    sender: string;
    mode: AntiForwardMode;
    reason: AntiForwardFlag['reason'];
    signals: readonly SalesSignal[];
    provenance: ForwardedNewsletterProvenance;
    now?: number;
  }): { flag: AntiForwardFlag; created: boolean } {
    const now = input.now ?? Date.now();
    return sqliteTransaction(this.db, 'immediate', () => {
      const id = crypto.randomUUID();
      const inserted = this.db.run(
        `INSERT OR IGNORE INTO group_anti_forward_flags
           (id, chat_id, message_id, sender, mode, reason, signals_json,
            newsletter_jid, newsletter_name, server_message_id, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?);`,
        [
          id, input.chatId, input.messageId, input.sender, input.mode, input.reason,
          JSON.stringify(input.signals),
          input.provenance.newsletterJid ?? null,
          input.provenance.newsletterName ?? null,
          input.provenance.serverMessageId ?? null,
          now,
        ],
      );
      const row = this.db.query(
        `SELECT ${COLUMNS} FROM group_anti_forward_flags WHERE chat_id = ? AND message_id = ?;`,
      ).get(input.chatId, input.messageId);
      if (row === null) throw new Error('anti-forward flag insert did not persist');
      return { flag: decodeFlag(row), created: inserted.changes > 0 };
    });
  }

  listFlags(options: { status?: 'open' | 'resolved'; chatId?: string; limit?: number } = {}): AntiForwardFlag[] {
    const rawLimit = options.limit ?? DEFAULT_FLAGS_LIMIT;
    const limit = Number.isFinite(rawLimit)
      ? Math.max(1, Math.min(MAX_FLAGS_LIMIT, Math.floor(rawLimit)))
      : DEFAULT_FLAGS_LIMIT;
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (options.status) { clauses.push('status = ?'); params.push(options.status); }
    if (options.chatId) { clauses.push('chat_id = ?'); params.push(options.chatId); }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db.query(
      `SELECT ${COLUMNS} FROM group_anti_forward_flags ${where}
       ORDER BY created_at DESC, id DESC LIMIT ?;`,
    ).all(...params, limit);
    return rows.map(decodeFlag);
  }

  getFlag(id: string): AntiForwardFlag | undefined {
    const row = this.db.query(
      `SELECT ${COLUMNS} FROM group_anti_forward_flags WHERE id = ?;`,
    ).get(id);
    return row === null ? undefined : decodeFlag(row);
  }

  countOpen(): number {
    const row = this.db.query(
      "SELECT COUNT(*) AS n FROM group_anti_forward_flags WHERE status = 'open';",
    ).get();
    return row === null ? 0 : readSqliteNumber(readSqliteRow(row), 'n');
  }

  /** Resolve once; a second resolve returns the first verdict unchanged. */
  resolveFlag(
    id: string,
    input: { resolution: AntiForwardResolution; resolvedBy: string; now?: number },
  ): AntiForwardFlag | undefined {
    const now = input.now ?? Date.now();
    return sqliteTransaction(this.db, 'immediate', () => {
      const existing = this.getFlag(id);
      if (!existing) return undefined;
      if (existing.status === 'resolved') return existing;
      this.db.run(
        `UPDATE group_anti_forward_flags
         SET status = 'resolved', resolution = ?, resolved_by = ?, resolved_at = ?
         WHERE id = ? AND status = 'open';`,
        [input.resolution, input.resolvedBy.slice(0, 128), now, id],
      );
      return this.getFlag(id);
    });
  }
}
