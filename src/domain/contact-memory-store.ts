/**
 * Per-contact free-text memories, scoped by brand. Moved out of db.ts (#270) with no behavior
 * change; SqliteStore keeps these methods as delegates. The table is still created by db.ts.
 */
import type { Database } from 'bun:sqlite';
import { numberColumn, sqliteRow, textColumn } from './db-decoders';

export class ContactMemoryStore {
  constructor(private readonly db: Database) {}

  saveContactMemory(
    brandId: string,
    jid: string,
    content: string,
    createdAt: number = Date.now()
  ): { id: string; brand_id: string; jid: string; content: string; created_at: number } {
    const id = crypto.randomUUID();
    this.db.run(
      'INSERT INTO contact_memories (id, brand_id, jid, content, created_at) VALUES (?, ?, ?, ?, ?);',
      [id, brandId, jid, content, createdAt]
    );
    return { id, brand_id: brandId, jid, content, created_at: createdAt };
  }

  getContactMemories(
    brandId: string,
    jid: string,
    asOfTimestamp?: number
  ): Array<{ id: string; brand_id: string; jid: string; content: string; created_at: number }> {
    const hasCutoff = typeof asOfTimestamp === 'number' && Number.isFinite(asOfTimestamp);
    const rows = hasCutoff
      ? this.db.query(
          'SELECT * FROM contact_memories WHERE brand_id = ? AND jid = ? AND created_at <= ? ORDER BY created_at ASC;'
        ).all(brandId, jid, asOfTimestamp)
      : this.db.query(
          'SELECT * FROM contact_memories WHERE brand_id = ? AND jid = ? ORDER BY created_at ASC;'
        ).all(brandId, jid);

    return rows.map((value) => {
      const row = sqliteRow(value);
      return {
        id: textColumn(row, 'id'),
        brand_id: textColumn(row, 'brand_id'),
        jid: textColumn(row, 'jid'),
        content: textColumn(row, 'content'),
        created_at: numberColumn(row, 'created_at')
      };
    });
  }

  deleteContactMemory(brandId: string, jid: string, memoryId: string): boolean {
    const res = this.db.run(
      'DELETE FROM contact_memories WHERE id = ? AND brand_id = ? AND jid = ?;',
      [memoryId, brandId, jid]
    );
    return res.changes > 0;
  }

  clearContactMemories(brandId: string, jid: string): number {
    const res = this.db.run(
      'DELETE FROM contact_memories WHERE brand_id = ? AND jid = ?;',
      [brandId, jid]
    );
    return res.changes;
  }
}
