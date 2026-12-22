import { describe, expect, test } from 'bun:test';
import { PGlite } from '@electric-sql/pglite';
import { getAllMigrationStatements, migratePostgres, type PgClient } from '../src/persistence/postgres/migrate';
import { readSqlRows } from '../src/persistence/postgres/sql-values';

function pgClient(db: PGlite): PgClient {
  return {
    begin: (cb) => db.transaction((tx) => cb({ unsafe: async (s, p) => readSqlRows((await tx.query(s, p)).rows) })),
  };
}

describe('#578 PostgreSQL message search parity (011)', () => {
  test('migration 010 adds a normalized tsvector, GIN index and keyset indexes', async () => {
    const statements = getAllMigrationStatements();
    expect(statements.some((s) => s.includes('normalize_search_text'))).toBe(true);
    expect(statements.some((s) => s.includes('search_tsv') && s.includes('GENERATED ALWAYS'))).toBe(true);
    expect(statements.some((s) => s.includes('USING GIN') && s.includes('search_tsv'))).toBe(true);
    expect(statements.some((s) => s.includes('idx_wa_messages_time_id'))).toBe(true);

    const db = new PGlite();
    const result = await migratePostgres(pgClient(db));
    expect(result.version).toBe(38);
    const indexes = await db.query<{ indexname: string }>(
      "SELECT indexname FROM pg_indexes WHERE schemaname = 'wa_agent' AND tablename = 'messages'",
    );
    const names = indexes.rows.map((row) => row.indexname);
    expect(names).toContain('idx_wa_messages_search_tsv');
    expect(names).toContain('idx_wa_messages_time_id');
    expect(names).toContain('idx_wa_messages_sender_time');
  });

  test('Arabic-normalized search matches SQLite fixture pairs on the mirrored store', async () => {
    const db = new PGlite();
    await migratePostgres(pgClient(db));
    await db.query(
      `INSERT INTO wa_agent.chats (brand_id, id, name) VALUES ('default', '201@s.whatsapp.net', 'Ahmed'), ('default', '202@s.whatsapp.net', 'Sara')`,
    );
    const rows: Array<[string, string, string, string | null, number]> = [
      ['p-1', '201@s.whatsapp.net', 'إزيك عامل إيه', null, 1000],
      ['p-2', '202@s.whatsapp.net', 'روحت المدرسة بدري', null, 2000],
      ['p-3', '201@s.whatsapp.net', 'الكتاب على الترابيزة', null, 3000],
      ['p-4', '202@s.whatsapp.net', 'مُحَمَّد وصل', null, 4000],
      ['p-5', '201@s.whatsapp.net', 'السعر ٣٠٠ جنيه', null, 5000],
      ['p-6', '202@s.whatsapp.net', 'رسالة صوتية', 'هبعتلك الفاتورة', 6000],
    ];
    for (const [id, chatId, text, transcription, ts] of rows) {
      await db.query(
        `INSERT INTO wa_agent.messages (brand_id, id, chat_id, sender, text, transcription, timestamp, is_from_me)
         VALUES ('default', $1, $2, $2, $3, $4, $5, 0)`,
        [id, chatId, text, transcription, ts],
      );
    }
    const search = async (query: string): Promise<string[]> => {
      const found = await db.query<{ id: string }>(
        `SELECT id FROM wa_agent.messages
         WHERE brand_id = 'default'
           AND search_tsv @@ plainto_tsquery('simple', wa_agent.normalize_search_text($1))
         ORDER BY timestamp DESC, id DESC`,
        [query],
      );
      return found.rows.map((row) => row.id);
    };
    expect(await search('ازيك')).toEqual(['p-1']);
    expect(await search('المدرسه')).toEqual(['p-2']);
    expect(await search('علي')).toEqual(['p-3']);
    expect(await search('محمد')).toEqual(['p-4']);
    expect(await search('300')).toEqual(['p-5']);
    expect(await search('الفاتورة')).toEqual(['p-6']);
    // Keyset paging over (timestamp, id) matches the SQLite cursor order.
    const page = await db.query<{ id: string }>(
      `SELECT id FROM wa_agent.messages
       WHERE brand_id = 'default' AND (timestamp < 4000 OR (timestamp = 4000 AND id < 'p-4'))
       ORDER BY timestamp DESC, id DESC LIMIT 2`,
    );
    expect(page.rows.map((row) => row.id)).toEqual(['p-3', 'p-2']);
    // A transcription update re-derives the vector through the generated column.
    await db.query(`UPDATE wa_agent.messages SET transcription = 'ابعت الإيصال' WHERE brand_id = 'default' AND id = 'p-6'`);
    expect(await search('الايصال')).toEqual(['p-6']);
    expect(await search('الفاتورة')).toEqual([]);
  });
});
