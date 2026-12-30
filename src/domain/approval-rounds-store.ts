import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { openDatabase } from '../persistence/sqlite/datastore';
import { migrateOwnedDatabase } from '../persistence/sqlite/migrations';
import { applyRoundEvent, type Deliverable, type DeliverableStatus, type RoundEvent, type RoundOutcome } from './approval-rounds';
import { sqliteTransaction } from './sqlite-values';

/**
 * #931: deliverables and their approval rounds, beside the proactive store under their own migration
 * stream. Each row names the client's chat and goes with the contact on erasure. Every change goes
 * through applyRoundEvent inside one transaction, so two answers cannot both move a round.
 */
export const MAX_OPEN_DELIVERABLES_PER_CHAT = 10;
const MAX_TITLE = 120;
const MAX_INCLUDED_ROUNDS = 20;

type Row = {
  id: string; brand_id: string; chat_id: string; title: string; included_rounds: number; status: string; round: number;
  change_rounds: number; awaiting_since: number | null; client_wait_ms: number; satisfaction: number | null; updated_at: number;
};

const STATUSES: readonly DeliverableStatus[] = ['draft', 'awaiting_client', 'changes_requested', 'approved', 'cancelled'];
const statusOf = (value: string): DeliverableStatus => STATUSES.find((status) => status === value) ?? 'draft';

const mapRow = (row: Row): Deliverable => ({
  id: row.id, chatId: row.chat_id, title: row.title, includedRounds: row.included_rounds, status: statusOf(row.status),
  round: row.round, changeRounds: row.change_rounds, clientWaitMs: row.client_wait_ms, updatedAt: row.updated_at,
  ...(row.awaiting_since !== null ? { awaitingSince: row.awaiting_since } : {}),
  ...(row.satisfaction !== null ? { satisfaction: row.satisfaction } : {}),
});

export class InvalidDeliverableError extends Error {}

export class ApprovalRoundsStore {
  private readonly db: Database;

  constructor({ dbPath }: { dbPath: string }) {
    if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
    this.db = openDatabase(dbPath);
    migrateOwnedDatabase(this.db, 'crm.approval_rounds', [{ version: 1, name: 'baseline', up: (db) => {
      db.run(`CREATE TABLE IF NOT EXISTS crm_deliverables (
        id TEXT PRIMARY KEY, brand_id TEXT NOT NULL, chat_id TEXT NOT NULL, title TEXT NOT NULL, included_rounds INTEGER NOT NULL,
        status TEXT NOT NULL, round INTEGER NOT NULL DEFAULT 0, change_rounds INTEGER NOT NULL DEFAULT 0, awaiting_since INTEGER,
        client_wait_ms INTEGER NOT NULL DEFAULT 0, satisfaction INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`);
      db.run('CREATE INDEX IF NOT EXISTS idx_crm_deliverables_chat ON crm_deliverables(brand_id, chat_id, status)');
    } }, { version: 2, name: 'change_notes', up: (db) => {
      // What the client asked to change, kept with the round it was asked in.
      db.run(`CREATE TABLE IF NOT EXISTS crm_deliverable_changes (
        deliverable_id TEXT NOT NULL, brand_id TEXT NOT NULL, chat_id TEXT NOT NULL, change_round INTEGER NOT NULL,
        note TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (deliverable_id, change_round))`);
    } }]);
  }

  create(brandId: string, input: { chatId: string; title: string; includedRounds: number }, now = Date.now()): Deliverable {
    const title = input.title.trim();
    if (!title || title.length > MAX_TITLE) throw new InvalidDeliverableError(`title must be 1 to ${MAX_TITLE} characters`);
    if (!Number.isInteger(input.includedRounds) || input.includedRounds < 0 || input.includedRounds > MAX_INCLUDED_ROUNDS) {
      throw new InvalidDeliverableError(`includedRounds must be a whole number from 0 to ${MAX_INCLUDED_ROUNDS}`);
    }
    return sqliteTransaction(this.db, 'immediate', () => {
      const open = this.db.query<{ n: number }, [string, string]>(
        "SELECT COUNT(*) AS n FROM crm_deliverables WHERE brand_id=? AND chat_id=? AND status NOT IN ('approved','cancelled')",
      ).get(brandId, input.chatId)?.n ?? 0;
      if (open >= MAX_OPEN_DELIVERABLES_PER_CHAT) throw new InvalidDeliverableError(`a contact can have at most ${MAX_OPEN_DELIVERABLES_PER_CHAT} open deliverables`);
      const id = `dl_${randomUUID()}`;
      this.db.query(`INSERT INTO crm_deliverables (id, brand_id, chat_id, title, included_rounds, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 'draft', ?, ?)`).run(id, brandId, input.chatId, title, input.includedRounds, now, now);
      const created = this.get(brandId, id);
      if (!created) throw new Error('Deliverable was not persisted');
      return created;
    });
  }

  get(brandId: string, id: string): Deliverable | null {
    const row = this.db.query<Row, [string, string]>('SELECT * FROM crm_deliverables WHERE brand_id=? AND id=?').get(brandId, id);
    return row ? mapRow(row) : null;
  }

  listForChat(brandId: string, chatId: string): Deliverable[] {
    // Open deliverables come first, so closed ones piling up never push an open one past the limit.
    return this.db.query<Row, [string, string]>(`SELECT * FROM crm_deliverables WHERE brand_id=? AND chat_id=?
      ORDER BY CASE WHEN status IN ('approved','cancelled') THEN 1 ELSE 0 END, created_at DESC LIMIT 100`)
      .all(brandId, chatId).map(mapRow);
  }

  /** What the client asked to change in each round, oldest first. */
  changesFor(brandId: string, id: string): Array<{ changeRound: number; note: string; at: number }> {
    return this.db.query<{ change_round: number; note: string; created_at: number }, [string, string]>(
      'SELECT change_round, note, created_at FROM crm_deliverable_changes WHERE brand_id=? AND deliverable_id=? ORDER BY change_round',
    ).all(brandId, id).map((row) => ({ changeRound: row.change_round, note: row.note, at: row.created_at }));
  }

  /** The chat's one deliverable waiting on the client, when exactly one is; a reply is read against it. */
  awaitingForChat(brandId: string, chatId: string): Deliverable | null {
    const rows = this.db.query<Row, [string, string]>("SELECT * FROM crm_deliverables WHERE brand_id=? AND chat_id=? AND status='awaiting_client' LIMIT 2")
      .all(brandId, chatId);
    const [only] = rows;
    return rows.length === 1 && only ? mapRow(only) : null;
  }

  /**
   * The chat's approved deliverables that have no satisfaction score yet, newest first. All of them: a
   * rating question still out on an older one must count, or a second question could go out beside it.
   */
  unratedForChat(brandId: string, chatId: string): Deliverable[] {
    return this.db.query<Row, [string, string]>(`SELECT * FROM crm_deliverables WHERE brand_id=? AND chat_id=? AND status='approved'
      AND satisfaction IS NULL ORDER BY updated_at DESC`).all(brandId, chatId).map(mapRow);
  }

  /** Applies one event and saves the result, in one transaction. */
  apply(brandId: string, id: string, event: RoundEvent): RoundOutcome | null {
    return sqliteTransaction(this.db, 'immediate', () => {
      const current = this.get(brandId, id);
      if (!current) return null;
      const outcome = applyRoundEvent(current, event);
      if (!outcome.ok) return outcome;
      const next = outcome.deliverable;
      this.db.query(`UPDATE crm_deliverables SET status=?, round=?, change_rounds=?, awaiting_since=?, client_wait_ms=?, satisfaction=?, updated_at=?
        WHERE brand_id=? AND id=?`).run(next.status, next.round, next.changeRounds, next.awaitingSince ?? null, next.clientWaitMs,
        next.satisfaction ?? null, next.updatedAt, brandId, id);
      if (event.type === 'answer' && event.answer.kind === 'changes') {
        this.db.query(`INSERT INTO crm_deliverable_changes (deliverable_id, brand_id, chat_id, change_round, note, created_at)
          VALUES (?, ?, ?, ?, ?, ?)`).run(id, brandId, next.chatId, next.changeRounds, event.answer.note, event.now);
      }
      return outcome;
    });
  }

  close(): void {
    this.db.close();
  }
}
