import { afterEach, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { MemoryStore } from '../src/domain/memory-store';
import { AuditChain } from '../src/security/audit-chain';
import { dataFilePath } from '../src/persistence/sqlite/data-files';
import { registerDashboardAuth } from '../src/server/dashboard-auth';
import { registerPortableExportRoutes } from '../src/server/portable-export-routes';
import { PORTABLE_EXPORT_URL, portableExportApi } from '../ui/src/api/portable-export';

const OWNER_TOKEN = ['owner', 'token', 'fixture', '0123456789'].join('-');
const originalFetch = globalThis.fetch;
const cleanups: Array<() => void> = [];
afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const cleanup of cleanups.splice(0)) cleanup();
});
const requestUrl = (input: RequestInfo | URL): string => (typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);

describe('cockpit portable export client (#929)', () => {
  it('downloads, restores with the token, lists the snapshot and undoes it through the real routes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'portable-ui-'));
    new MemoryStore({ dbPath: dataFilePath('main', dir) }).close();
    const db = new Database(dataFilePath('main', dir));
    db.run("INSERT INTO chats (id, name) VALUES ('c1', 'Mona')");
    db.close();
    const chain = new AuditChain({ dbPath: ':memory:' });
    cleanups.push(() => chain.close(), () => rmSync(dir, { recursive: true, force: true }));
    const app = new Hono();
    registerDashboardAuth(app, OWNER_TOKEN);
    registerPortableExportRoutes(app, { dataDir: () => dir, audit: chain, ownerSecret: OWNER_TOKEN });
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const headers = new Headers(init?.headers);
      headers.set('authorization', `Bearer ${OWNER_TOKEN}`);
      return app.request(requestUrl(input), { ...init, headers });
    };

    const file = await (await fetch(PORTABLE_EXPORT_URL)).blob();
    const wrong = await portableExportApi.restore(file, 'wrong').then(() => 'restored', (error: unknown) => (error instanceof Error ? 'refused' : 'unknown'));
    expect(wrong).toBe('refused');
    const result = await portableExportApi.restore(file, OWNER_TOKEN);
    expect(result.rows.chats).toBe(1);
    expect(await portableExportApi.snapshots()).toEqual([result.snapshotId]);
    expect((await portableExportApi.undo(result.snapshotId, OWNER_TOKEN)).chats).toBe(1);
    expect(await portableExportApi.snapshots()).toEqual([]);
  });
});
