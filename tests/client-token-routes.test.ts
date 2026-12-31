import { afterEach, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { Hono } from 'hono';
import { AuditChain } from '../src/security/audit-chain';
import { ClientTokenStore } from '../src/security/client-token-store';
import { registerDashboardAuth } from '../src/server/dashboard-auth';
import { registerClientTokenRoutes } from '../src/server/client-token-routes';

const OWNER_TOKEN = ['owner', 'token', 'fixture', '1112', '0123456789'].join('-');
const owner = { authorization: `Bearer ${OWNER_TOKEN}`, 'content-type': 'application/json' };
const closers: Array<() => void> = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
});

function server() {
  const db = new Database(':memory:');
  const chain = new AuditChain({ dbPath: ':memory:' });
  closers.push(() => chain.close(), () => db.close());
  const tokens = new ClientTokenStore(db);
  const app = new Hono();
  registerDashboardAuth(app, OWNER_TOKEN);
  registerClientTokenRoutes(app, { tokens: () => tokens, audit: chain });
  return { app, chain, tokens };
}

async function json(res: Response): Promise<Record<string, unknown>> {
  const body: unknown = await res.json();
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new Error('expected an object');
  return { ...body };
}

describe('client token routes (#1112)', () => {
  it('only the owner reaches them', async () => {
    const { app } = server();
    expect((await app.request('/api/client-tokens')).status).toBeGreaterThanOrEqual(401);
    expect((await app.request('/api/client-tokens', { method: 'POST', body: '{}' })).status).toBeGreaterThanOrEqual(401);
    expect((await app.request('/api/client-tokens/ct_x/revoke', { method: 'POST' })).status).toBeGreaterThanOrEqual(401);
  });

  it('creates a token whose secret is shown once, lists it without the secret, and audits it', async () => {
    const { app, chain, tokens } = server();
    const res = await app.request('/api/client-tokens', {
      method: 'POST', headers: owner, body: JSON.stringify({ label: 'Second phone', scopes: ['read', 'drafts'] }),
    });
    expect(res.status).toBe(201);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const created = await json(res);
    const secret = String(created.secret);
    expect(tokens.verify(secret)?.label).toBe('Second phone');
    const listed = await (await app.request('/api/client-tokens', { headers: owner })).text();
    expect(listed).toContain('Second phone');
    expect(listed).not.toContain(secret);
    expect(listed).not.toContain('scrypt$');
    const rows = chain.list();
    expect(rows.map((row) => row.action)).toEqual(['client_token.create']);
    expect(JSON.stringify(rows)).not.toContain(secret);
  });

  it('refuses a bad label, unknown scopes or a past expiry', async () => {
    const { app, chain } = server();
    for (const body of [{ label: '', scopes: ['read'] }, { label: 'A', scopes: ['owner'] }, { label: 'A', scopes: ['read'], expiresAt: 1 },
      { label: 'A', scopes: ['read'], expiresAt: 'tomorrow' }]) {
      const res = await app.request('/api/client-tokens', { method: 'POST', headers: owner, body: JSON.stringify(body) });
      expect(res.status).toBe(400);
    }
    expect((await app.request('/api/client-tokens', { method: 'POST', headers: owner, body: 'not json' })).status).toBe(400);
    expect(chain.list()).toEqual([]);
  });

  it('revokes a token for good, audits it once, and answers 404 for an unknown id', async () => {
    const { app, chain, tokens } = server();
    const { record, plaintext } = tokens.create({ label: 'CLI', scopes: ['read'] });
    const first = await app.request(`/api/client-tokens/${record.id}/revoke`, { method: 'POST', headers: owner });
    expect(first.status).toBe(200);
    expect(tokens.verify(plaintext)).toBeNull();
    const again = await app.request(`/api/client-tokens/${record.id}/revoke`, { method: 'POST', headers: owner });
    expect(again.status).toBe(200);
    expect(chain.list().map((row) => row.action)).toEqual(['client_token.revoke']);
    expect((await app.request('/api/client-tokens/ct_missing/revoke', { method: 'POST', headers: owner })).status).toBe(404);
  });
});
