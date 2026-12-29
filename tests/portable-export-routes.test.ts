import { afterEach, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { MemoryStore } from '../src/domain/memory-store';
import { AuditChain } from '../src/security/audit-chain';
import { listRestoreSnapshots } from '../src/persistence/portable-restore';
import { dataFilePath } from '../src/persistence/sqlite/data-files';
import { registerDashboardAuth } from '../src/server/dashboard-auth';
import { registerPortableExportRoutes } from '../src/server/portable-export-routes';

const OWNER_TOKEN = ['owner', 'token', 'fixture', '0123456789'].join('-');
const owner = { authorization: `Bearer ${OWNER_TOKEN}` };
const dirs: string[] = [];
const chains: AuditChain[] = [];
afterEach(() => {
  for (const chain of chains.splice(0)) chain.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function server(ownerSecret: string | undefined = OWNER_TOKEN) {
  const dir = mkdtempSync(join(tmpdir(), 'portable-routes-'));
  dirs.push(dir);
  new MemoryStore({ dbPath: dataFilePath('main', dir) }).close();
  const db = new Database(dataFilePath('main', dir));
  db.run("INSERT INTO chats (id, name, phone_number) VALUES ('201000000929@s.whatsapp.net', 'Mona', '201000000929')");
  db.close();
  const chain = new AuditChain({ dbPath: ':memory:' });
  chains.push(chain);
  const app = new Hono();
  registerDashboardAuth(app, OWNER_TOKEN);
  registerPortableExportRoutes(app, { dataDir: () => dir, audit: chain, ownerSecret });
  return { app, chain, dir };
}
const rename = (dir: string, name: string) => {
  const db = new Database(dataFilePath('main', dir));
  db.run('UPDATE chats SET name = ?', [name]);
  db.close();
};
const nameOf = (dir: string) => {
  const db = new Database(dataFilePath('main', dir), { readonly: true });
  try { return db.query<{ name: string }, []>('SELECT name FROM chats').get()?.name; } finally { db.close(); }
};

describe('portable export routes (#929)', () => {
  it('downloads a dated file with no phone in its name, and audits it', async () => {
    const { app, chain } = server();
    expect((await app.request('/api/owner/portable/export')).status).toBeGreaterThanOrEqual(401);
    const res = await app.request('/api/owner/portable/export', { headers: owner });
    expect(res.status).toBe(200);
    const disposition = res.headers.get('content-disposition') ?? '';
    expect(disposition).toMatch(/whatsapp-agent-export-\d{4}-\d{2}-\d{2}\.json\.gz/);
    expect(disposition).not.toContain('201000000929');
    expect(chain.list().map((row) => row.action)).toEqual(['portable.export']);
  });

  it('restores only with the token typed again, can be undone, and audits both', async () => {
    const { app, chain, dir } = server();
    const file = await (await app.request('/api/owner/portable/export', { headers: owner })).arrayBuffer();
    rename(dir, 'Changed');
    expect((await app.request('/api/owner/portable/restore', { method: 'POST', headers: owner, body: file })).status).toBe(401);
    const restored = await app.request('/api/owner/portable/restore', { method: 'POST', headers: { ...owner, 'x-owner-confirm': OWNER_TOKEN }, body: file });
    expect(restored.status).toBe(200);
    expect(nameOf(dir)).toBe('Mona');
    expect((await app.request('/api/owner/portable/restore-snapshots', { headers: owner })).status).toBe(200);
    const snapshots = listRestoreSnapshots(dir);
    expect(snapshots).toHaveLength(1);
    const undo = await app.request(`/api/owner/portable/restore-snapshots/${snapshots[0] ?? ''}/undo`, { method: 'POST', headers: { ...owner, 'x-owner-confirm': OWNER_TOKEN } });
    expect(undo.status).toBe(200);
    expect(nameOf(dir)).toBe('Changed');
    expect(chain.list().map((row) => row.action)).toEqual(['portable.restore.undo', 'portable.restore', 'portable.export']);
  });

  it('refuses another install, garbage, a missing token setting, and locks after five wrong tokens', async () => {
    const source = server();
    const other = server();
    const file = await (await source.app.request('/api/owner/portable/export', { headers: owner })).arrayBuffer();
    const confirm = { ...owner, 'x-owner-confirm': OWNER_TOKEN };
    expect((await other.app.request('/api/owner/portable/restore', { method: 'POST', headers: confirm, body: file })).status).toBe(400);
    expect((await other.app.request('/api/owner/portable/restore', { method: 'POST', headers: confirm, body: 'not gzip' })).status).toBe(400);
    expect((await server('').app.request('/api/owner/portable/restore', { method: 'POST', headers: owner, body: file })).status).toBe(409);
    for (let i = 0; i < 5; i += 1) {
      expect((await other.app.request('/api/owner/portable/restore', { method: 'POST', headers: { ...owner, 'x-owner-confirm': 'wrong' }, body: file })).status).toBe(401);
    }
    expect((await other.app.request('/api/owner/portable/restore', { method: 'POST', headers: confirm, body: file })).status).toBe(429);
  });
});
