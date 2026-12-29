import { afterEach, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import {
  MAX_PORTABLE_EXPORT_BYTES, PORTABLE_TABLES, PortableExportError, buildPortableExport, decodePortableExport,
  encodePortableExport, stripToAllowlist,
} from '../src/persistence/portable-export';
import { dataFilePath } from '../src/persistence/sqlite/data-files';

const SECRET = ['planted', 'canary', '0123456789'].join('-');
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const freshDir = () => { const dir = mkdtempSync(join(tmpdir(), 'portable-export-')); dirs.push(dir); return dir; };

/** A data directory with the exported tables, a planted secret in every column and JSON key the export must leave out. */
function plantedDataDir(): string {
  const dir = freshDir();
  const main = new Database(dataFilePath('main', dir));
  main.run(`CREATE TABLE chats (id TEXT, name TEXT, phone_number TEXT, avatar_url TEXT, search_text TEXT)`);
  main.run(`INSERT INTO chats VALUES ('201000000929@s.whatsapp.net', 'Mona', '201000000929', '${SECRET}', '${SECRET}')`);
  main.run(`CREATE TABLE crm_custom_field_values (brand_id TEXT, chat_id TEXT, field_id TEXT, value_json TEXT, updated_at INTEGER)`);
  main.run(`INSERT INTO crm_custom_field_values VALUES ('default', 'c1', 'f1', ?, 1)`, [JSON.stringify({ apiKey: SECRET, nested: [{ token: SECRET }] })]);
  main.run(`INSERT INTO crm_custom_field_values VALUES ('default', 'c1', 'f2', ?, 1)`, [JSON.stringify(['Cairo', 'Giza'])]);
  main.run(`CREATE TABLE crm_api_keys (id TEXT, secret_hash TEXT)`);
  main.run(`INSERT INTO crm_api_keys VALUES ('k1', '${SECRET}')`);
  main.run(`CREATE TABLE crm_webhook_endpoints (id TEXT, secret TEXT)`);
  main.run(`INSERT INTO crm_webhook_endpoints VALUES ('w1', '${SECRET}')`);
  main.close();
  const zones = new Database(dataFilePath('salesPipeline', dir));
  zones.run(`CREATE TABLE sales_delivery_zones (id TEXT, brand_id TEXT, name TEXT, aliases_json TEXT, fee_minor INTEGER, currency TEXT, store_token TEXT)`);
  zones.run(`INSERT INTO sales_delivery_zones VALUES ('z1', 'default', 'Nasr City', ?, 3000, 'EGP', '${SECRET}')`, [JSON.stringify(['مدينة نصر', { secret: SECRET }])]);
  zones.run(`CREATE TABLE store_connections (id TEXT, access_token TEXT)`);
  zones.run(`INSERT INTO store_connections VALUES ('s1', '${SECRET}')`);
  zones.close();
  return dir;
}

describe('portable export (#929)', () => {
  it('keeps no secret at any depth: unlisted tables, unlisted columns and unlisted JSON keys stay out', () => {
    const exported = buildPortableExport({ dataDir: plantedDataDir(), installId: 'inst_1', now: 5 });
    expect(JSON.stringify(exported)).not.toContain(SECRET);
    expect(Object.keys(exported.tables)).not.toContain('crm_api_keys');
    expect(Object.keys(exported.tables)).not.toContain('store_connections');
    expect(exported.tables.chats).toEqual([{ id: '201000000929@s.whatsapp.net', name: 'Mona', phone_number: '201000000929' }]);
    expect(exported.tables.crm_custom_field_values?.map((row) => row.value_json)).toEqual(['{}', '["Cairo","Giza"]']);
    expect(exported.tables.sales_delivery_zones).toEqual([{ id: 'z1', brand_id: 'default', name: 'Nasr City', aliases_json: '["مدينة نصر",{}]', fee_minor: 3000, currency: 'EGP' }]);
    expect(exported.tables.messages).toEqual([]);
    expect(exported.tables.sales_catalog).toEqual([]);
  });

  it('never lists a secret-sounding column or reads the session', () => {
    for (const spec of PORTABLE_TABLES) {
      for (const column of spec.columns) expect(column).not.toMatch(/secret|token|key_|_key$|password|session|credential|hash/i);
    }
  });

  it('strips by allowlist, never by pattern', () => {
    expect(stripToAllowlist({ label: 'x', harmless: 'y', deep: { label: 'z', other: 1 } }, new Set(['label', 'deep']))).toEqual({ label: 'x', deep: { label: 'z' } });
  });

  it('round-trips through gzip and refuses a file that is too large, not gzip, or of another format', () => {
    const exported = buildPortableExport({ dataDir: plantedDataDir(), installId: 'inst_1', now: 5 });
    expect(decodePortableExport(encodePortableExport(exported))).toEqual(exported);
    expect(() => decodePortableExport(new Uint8Array(MAX_PORTABLE_EXPORT_BYTES + 1))).toThrow(PortableExportError);
    expect(() => decodePortableExport(new TextEncoder().encode('plain text'))).toThrow(PortableExportError);
    expect(() => decodePortableExport(gzipSync(JSON.stringify({ format: 'something-else', version: 1 })))).toThrow(PortableExportError);
    expect(() => decodePortableExport(gzipSync('{not json'))).toThrow(PortableExportError);
  });

  it('exports an empty data directory as empty tables', () => {
    const exported = buildPortableExport({ dataDir: freshDir(), installId: 'inst_2', now: 1 });
    expect(Object.values(exported.tables).every((rows) => rows.length === 0)).toBe(true);
    expect(Object.keys(exported.tables).toSorted()).toEqual(PORTABLE_TABLES.map((spec) => spec.table).toSorted());
  });
});
