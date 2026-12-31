import { afterEach, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { Hono } from 'hono';
import { ClientTokenStore } from '../src/security/client-token-store';
import { isAppOwnerSession, registerDashboardAuth } from '../src/server/dashboard-auth';

const OWNER_TOKEN = ['owner', 'token', 'fixture', 'enforce', '0123456789'].join('-');
const closers: Array<() => void> = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
});

function server(accountId?: string) {
  const db = new Database(':memory:');
  closers.push(() => db.close());
  const clock = { now: 1_000_000 };
  const tokens = new ClientTokenStore(db, () => clock.now);
  const app = new Hono();
  registerDashboardAuth(app, OWNER_TOKEN, undefined, accountId, { clientTokens: () => tokens });
  app.get('/api/chats', (c) => c.json({ ok: true, owner: isAppOwnerSession(app, c) }));
  app.post('/api/drafts/:id/approve', (c) => c.json({ approved: c.req.param('id') }));
  app.get('/api/owner/limits', (c) => c.json({ ok: true }));
  return { app, tokens, clock };
}

const bearer = (value: string) => ({ authorization: `Bearer ${value}` });
const secure = (path: string) => `https://agent.example${path}`;

describe('client tokens on the dashboard (#1112)', () => {
  it('a read token lists chats over HTTPS, is not the owner, and cannot approve a draft', async () => {
    const { app, tokens } = server();
    const { plaintext } = tokens.create({ label: 'Phone', scopes: ['read'] });
    const list = await app.request(secure('/api/chats'), { headers: bearer(plaintext) });
    expect(list.status).toBe(200);
    expect(await list.json()).toEqual({ ok: true, owner: false });
    const approve = await app.request(secure('/api/drafts/d1/approve'), { method: 'POST', headers: bearer(plaintext) });
    expect(approve.status).toBe(403);
    expect(await approve.json()).toEqual({ error: "Missing required scope 'drafts'", code: 'scope_missing' });
  });

  it('a drafts token approves, and no client token reaches an owner-only route', async () => {
    const { app, tokens } = server();
    const { plaintext } = tokens.create({ label: 'Reviewer', scopes: ['drafts', 'admin'] });
    expect((await app.request(secure('/api/drafts/d1/approve'), { method: 'POST', headers: bearer(plaintext) })).status).toBe(200);
    expect((await app.request(secure('/api/owner/limits'), { headers: bearer(plaintext) })).status).toBe(403);
  });

  it('a wrong, revoked, expired or other-account token gets the same answer as a wrong owner token', async () => {
    const { app, tokens, clock } = server('acct_a');
    const revoked = tokens.create({ label: 'Old', scopes: ['read'] });
    tokens.revoke(revoked.record.id);
    const expiring = tokens.create({ label: 'Temp', scopes: ['read'], expiresAt: clock.now + 10 });
    const elsewhere = tokens.create({ label: 'Other', scopes: ['read'], accountId: 'acct_b' });
    const bound = tokens.create({ label: 'Mine', scopes: ['read'], accountId: 'acct_a' });
    clock.now += 10;
    const wrongOwner = await app.request(secure('/api/chats'), { headers: bearer('not-the-owner-token') });
    const expected = { status: wrongOwner.status, body: await wrongOwner.json() };
    expect(expected.status).toBe(401);
    for (const value of [revoked.plaintext, expiring.plaintext, elsewhere.plaintext, `${bound.plaintext.slice(0, -2)}xx`]) {
      const res = await app.request(secure('/api/chats'), { headers: bearer(value) });
      expect({ status: res.status, body: await res.json() }).toEqual(expected);
    }
    expect((await app.request(secure('/api/chats'), { headers: bearer(bound.plaintext) })).status).toBe(200);
  });

  it('a client token is refused over plain HTTP from another machine, even with a forwarded-proto header', async () => {
    const { app, tokens } = server();
    const { plaintext } = tokens.create({ label: 'Phone', scopes: ['read'] });
    for (const headers of [bearer(plaintext), { ...bearer(plaintext), 'x-forwarded-proto': 'https' }]) {
      const res = await app.request('http://agent.example/api/chats', { headers });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'insecure_transport' });
    }
  });

  it('plain HTTP is accepted from this machine', async () => {
    const { app, tokens } = server();
    const { plaintext } = tokens.create({ label: 'CLI', scopes: ['read'] });
    const loopback = { server: { requestIP: () => ({ address: '127.0.0.1', family: 'IPv4', port: 5000 }) } };
    const res = await app.request('http://localhost/api/chats', { headers: bearer(plaintext) }, loopback);
    expect(res.status).toBe(200);
  });

  it('the owner token keeps working unchanged', async () => {
    const { app } = server();
    const res = await app.request('http://agent.example/api/owner/limits', { headers: bearer(OWNER_TOKEN) });
    expect(res.status).toBe(200);
  });
});
