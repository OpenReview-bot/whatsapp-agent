import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { isRecord } from '../../../domain/sqlite-values';

/**
 * #307: what the CEO is pushing on right now, in their own words. The digest has to rank work, and
 * until this existed it had nothing to rank by except recency, so a stuck task on this week's launch
 * could sit behind a routine one. The list is short on purpose: a handful of items, each optionally
 * with an end date, after which it stops ranking but stays readable in the panel.
 *
 * This ranks work, never people. A task carries at most one priority.
 */
export const CEO_PRIORITIES_SCHEMA = `
  CREATE TABLE IF NOT EXISTS ceo_priorities (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    rank INTEGER NOT NULL,
    ends_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS idx_ceo_priorities_rank ON ceo_priorities(rank);
`;

/** The list stays short enough to read in one look at the digest. */
export const MAX_PRIORITIES = 7;
export const MAX_PRIORITY_TITLE = 200;

export interface CeoPriority {
  id: string;
  title: string;
  /** 1 is the most important. Ranks are contiguous, assigned from the order the owner gave. */
  rank: number;
  /** After this time the priority stops ranking. Null means it stays until the owner changes it. */
  endsAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export class CeoPriorityStore {
  constructor(private readonly db: Database) {}

  /** Every priority the owner has, most important first. */
  list(): CeoPriority[] {
    return this.db
      .query<Record<string, unknown>, []>('SELECT * FROM ceo_priorities ORDER BY rank')
      .all()
      .flatMap((row) => {
        const priority = mapRow(row);
        return priority ? [priority] : [];
      });
  }

  /** The priorities that still rank work at `now`. An ended priority keeps its row, not its weight. */
  live(now = Date.now()): CeoPriority[] {
    return this.list().filter((priority) => priority.endsAt === null || priority.endsAt >= now);
  }

  get(id: string): CeoPriority | undefined {
    const row = this.db.query<Record<string, unknown>, [string]>('SELECT * FROM ceo_priorities WHERE id = ?').get(id);
    return row ? mapRow(row) : undefined;
  }

  /**
   * Replaces the whole list with the order the owner gave: the first item ranks first. An item that
   * already exists keeps its id, so tasks that point at it keep pointing at it; anything left out is
   * removed. The caller clears the task links that pointed at a removed priority.
   */
  replace(inputs: readonly { id?: string; title: string; endsAt?: number | null }[], now = Date.now()): CeoPriority[] {
    if (inputs.length > MAX_PRIORITIES) throw new Error(`at most ${MAX_PRIORITIES} priorities`);
    const titles = inputs.map((input) => (typeof input.title === 'string' ? input.title.trim() : ''));
    for (const title of titles) {
      if (title.length === 0) throw new Error('a priority needs a title');
      if (title.length > MAX_PRIORITY_TITLE) throw new Error(`a priority title is at most ${MAX_PRIORITY_TITLE} characters`);
    }
    if (new Set(titles).size !== titles.length) throw new Error('two priorities share a title');
    const endsAt = inputs.map((input) => {
      if (input.endsAt === undefined || input.endsAt === null) return null;
      if (typeof input.endsAt !== 'number' || !Number.isFinite(input.endsAt)) throw new Error('a priority end must be a time');
      return Math.round(input.endsAt);
    });

    const apply = this.db.transaction(() => {
      // Ranks are unique, so a reorder cannot move a row into a rank another row still holds:
      // park every existing rank out of the way first, then assign the new order.
      this.db.query('UPDATE ceo_priorities SET rank = -rank').run();
      const kept = new Set<string>();
      for (const [index, input] of inputs.entries()) {
        const title = titles[index] ?? '';
        const end = endsAt[index] ?? null;
        const existing = typeof input.id === 'string' ? this.get(input.id) : undefined;
        if (existing) {
          kept.add(existing.id);
          this.db.query('UPDATE ceo_priorities SET title = ?, rank = ?, ends_at = ?, updated_at = ? WHERE id = ?')
            .run(title, index + 1, end, now, existing.id);
          continue;
        }
        const id = randomUUID();
        kept.add(id);
        this.db.query('INSERT INTO ceo_priorities (id, title, rank, ends_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
          .run(id, title, index + 1, end, now, now);
      }
      for (const priority of this.list()) {
        if (!kept.has(priority.id)) this.db.query('DELETE FROM ceo_priorities WHERE id = ?').run(priority.id);
      }
    });
    apply();
    return this.list();
  }
}

function mapRow(row: Record<string, unknown>): CeoPriority | undefined {
  if (!isRecord(row) || typeof row.id !== 'string' || typeof row.title !== 'string' || typeof row.rank !== 'number') return undefined;
  return {
    id: row.id,
    title: row.title,
    rank: row.rank,
    endsAt: typeof row.ends_at === 'number' ? row.ends_at : null,
    createdAt: typeof row.created_at === 'number' ? row.created_at : 0,
    updatedAt: typeof row.updated_at === 'number' ? row.updated_at : 0,
  };
}
