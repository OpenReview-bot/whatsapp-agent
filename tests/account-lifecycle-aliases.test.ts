import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { AccountRegistry, type NewAccount } from '../src/accounts/account-registry';
import { PAIRING_LEASE_MS, processPairingHolder, releasePairingLease, takePairingLease } from '../src/accounts/pairing-gate';
import { registerAccountRoutes } from '../src/accounts/routes';
import { MemoryStore } from '../src/domain/memory-store';
import { accountTools } from '../src/mcp/tools/accounts';
import type { McpToolContext } from '../src/mcp/tool-registry';

/** #218 (AC-23): rename retains the stable id; concurrent pair denied; ambiguity prompts selection. */

const JID = '201000000001@s.whatsapp.net';
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function setup(db = new Database(':memory:')) {
  const root = mkdtempSync(join(tmpdir(), 'wa-acct-218-'));
  roots.push(root);
  const registry = new AccountRegistry(db);
  const account = (name: string, extra: Partial<NewAccount> = {}): NewAccount => ({
    label: name, transport: 'baileys', brandId: 'default', dataDir: join(root, name), sessionDir: join(root, name, 'session'), ...extra,
  });
  const make = (name: string, extra: Partial<NewAccount> = {}) => {
    const result = registry.create(account(name, extra), 'owner', 1_000);
    if (!result.ok) throw new Error(result.refusal);
    return result.value;
  };
  return { root, registry, account, make };
}

describe('account aliases and default selection (#218)', () => {
  it('rename changes only the alias: the id, data and session stay (AC-23)', () => {
    const { registry, make } = setup();
    const sales = make('sales', { alias: 'sales' });
    const store = new MemoryStore({ dataDir: sales.dataDir });
    store.addMessage({ id: 'm1', chatId: JID, sender: JID, text: 'before rename', timestamp: 1, isFromMe: false, type: 'text' });
    store.close();
    const renamed = registry.rename(sales.id, 'sales-egypt', 'owner', 2_000);
    expect(renamed).toMatchObject({ ok: true, value: { id: sales.id, alias: 'sales-egypt', dataDir: sales.dataDir, sessionDir: sales.sessionDir } });
    const reopened = new MemoryStore({ dataDir: sales.dataDir });
    expect(reopened.getMessages(JID).map(message => message.text)).toEqual(['before rename']);
    reopened.close();
    expect(registry.resolveSelector('SALES-EGYPT')).toMatchObject({ ok: true, account: { id: sales.id } });
  });

  it('an alias nobody holds now never resolves to another account', () => {
    const { registry, make } = setup();
    const sales = make('sales', { alias: 'sales' });
    registry.rename(sales.id, 'retail', 'owner', 2_000);
    expect(registry.resolveSelector('sales')).toMatchObject({ ok: false, outcome: 'account_selection_required', reason: 'alias_retired' });
    expect(registry.resolveSelector('nobody')).toMatchObject({ ok: false, reason: 'unknown_selector' });
  });

  it('another account can never claim a retired alias; its former holder can take it back', () => {
    const { registry, account, make } = setup();
    const sales = make('sales', { alias: 'sales' });
    const support = make('support', { alias: 'support' });
    registry.rename(sales.id, 'retail', 'owner', 2_000);
    expect(registry.rename(support.id, 'SALES', 'owner', 3_000)).toEqual({ ok: false, refusal: 'alias_taken' });
    expect(registry.create(account('copy', { alias: 'sales' }), 'owner', 3_000)).toEqual({ ok: false, refusal: 'alias_taken' });
    expect(registry.resolveSelector('sales')).toMatchObject({ ok: false, reason: 'alias_retired' });
    expect(registry.rename(sales.id, 'Sales', 'owner', 4_000)).toMatchObject({ ok: true, value: { id: sales.id, alias: 'Sales' } });
    expect(registry.resolveSelector('sales')).toMatchObject({ ok: true, account: { id: sales.id } });
  });

  it('deleting the default account clears the default, its lease and retires its alias in one step', () => {
    const { registry, make } = setup();
    const sales = make('sales', { alias: 'sales' });
    make('support', { alias: 'support' });
    registry.beginPairing(sales.id, 'process-a', 1_500, 60_000);
    registry.suspend(sales.id, 'owner', 'closing', 2_000);
    registry.requestDelete(sales.id, 'owner', 3_000);
    expect(registry.confirmDeleted(sales.id, 'owner', 4_000).ok).toBe(true);
    expect(registry.defaultAccountId()).toBeUndefined();
    expect(registry.resolveSelector('sales')).toMatchObject({ ok: false, reason: 'alias_retired' });
    expect(registry.endPairing(sales.id, 'process-a')).toBe(false);
  });

  it('aliases are unique ignoring case among live accounts', () => {
    const { registry, account, make } = setup();
    make('sales', { alias: 'Sales' });
    expect(registry.create(account('copy', { alias: 'sales' }), 'owner', 2_000)).toEqual({ ok: false, refusal: 'alias_taken' });
    const support = make('support', { alias: 'support' });
    expect(registry.rename(support.id, 'SALES', 'owner', 3_000)).toEqual({ ok: false, refusal: 'alias_taken' });
    expect(registry.rename(support.id, 'bad alias!', 'owner', 3_000)).toEqual({ ok: false, refusal: 'invalid_input' });
  });

  it('the first account is the explicit default; later ones never take it on their own', () => {
    const { registry, make } = setup();
    const sales = make('sales');
    const support = make('support');
    expect(registry.defaultAccountId()).toBe(sales.id);
    expect(registry.resolveSelector()).toMatchObject({ ok: true, account: { id: sales.id } });
    expect(registry.setDefault(support.id, 'owner', 2_000).ok).toBe(true);
    expect(registry.resolveSelector()).toMatchObject({ ok: true, account: { id: support.id } });
  });

  it('with no default, a request without a selector gets the candidates instead of a guess (AC-23)', () => {
    const { registry, make } = setup();
    const sales = make('sales', { alias: 'sales' });
    const support = make('support', { alias: 'support' });
    registry.suspend(sales.id, 'owner', 'closing', 2_000);
    registry.requestDelete(sales.id, 'owner', 3_000);
    registry.confirmDeleted(sales.id, 'owner', 4_000);
    make('retail', { alias: 'retail' });
    const selection = registry.resolveSelector();
    expect(selection).toMatchObject({ ok: false, outcome: 'account_selection_required', reason: 'no_default' });
    if (selection.ok) throw new Error('expected a selection prompt');
    expect(selection.candidates.map(candidate => candidate.alias ?? '').toSorted((a, b) => a.localeCompare(b))).toEqual(['retail', 'support']);
    expect(selection.candidates.every(candidate => !candidate.isDefault)).toBe(true);
    expect(registry.resolveSelector('support')).toMatchObject({ ok: true, account: { id: support.id } });
  });

  it('only an active account can become the default', () => {
    const { registry, make } = setup();
    make('sales');
    const support = make('support');
    registry.suspend(support.id, 'owner', 'paused', 2_000);
    expect(registry.setDefault(support.id, 'owner', 3_000)).toEqual({ ok: false, refusal: 'not_active' });
  });
});

describe('per-account pairing lease (#218)', () => {
  it('refuses a second pair for the same account while another account pairs (AC-23)', () => {
    const { registry, make } = setup();
    const sales = make('sales');
    const support = make('support');
    registry.grantPairing(sales.id, 'owner', 500, 3_600_000);
    registry.grantPairing(support.id, 'owner', 500, 3_600_000);
    expect(registry.beginPairing(sales.id, 'process-a', 1_000, 60_000)).toMatchObject({ ok: true });
    expect(registry.beginPairing(sales.id, 'process-b', 2_000, 60_000)).toEqual({ ok: false, refusal: 'pairing_in_progress' });
    expect(registry.beginPairing(support.id, 'process-b', 2_000, 60_000)).toMatchObject({ ok: true });
    expect(registry.beginPairing(sales.id, 'process-a', 3_000, 60_000)).toMatchObject({ ok: true });
    expect(registry.beginPairing(sales.id, 'process-b', 62_000, 60_000)).toEqual({ ok: false, refusal: 'pairing_in_progress' });
    registry.grantPairing(sales.id, 'owner', 63_000, 3_600_000);
    expect(registry.beginPairing(sales.id, 'process-b', 64_000, 60_000)).toMatchObject({ ok: true });
  });

  it('frees the lease when its holder ends pairing, and refuses a suspended account', () => {
    const { registry, make } = setup();
    const sales = make('sales');
    registry.grantPairing(sales.id, 'owner', 500, 3_600_000);
    registry.beginPairing(sales.id, 'process-a', 1_000, 60_000);
    expect(registry.endPairing(sales.id, 'process-b')).toBe(false);
    expect(registry.endPairing(sales.id, 'process-a')).toBe(true);
    expect(registry.beginPairing(sales.id, 'process-b', 2_000, 60_000)).toEqual({ ok: false, refusal: 'pairing_not_approved' });
    registry.grantPairing(sales.id, 'owner', 2_000, 3_600_000);
    expect(registry.beginPairing(sales.id, 'process-b', 2_000, 60_000).ok).toBe(true);
    registry.suspend(sales.id, 'owner', 'paused', 3_000);
    expect(registry.beginPairing(sales.id, 'process-b', 4_000, 60_000)).toEqual({ ok: false, refusal: 'not_active' });
  });

  it('a live pairing needs the owner\'s unexpired grant, and one grant starts one pairing (#220 AC-25)', () => {
    const { registry, make } = setup();
    const sales = make('sales');
    expect(registry.beginPairing(sales.id, 'process-a', 1_000, 60_000)).toEqual({ ok: false, refusal: 'pairing_not_approved' });
    expect(registry.grantPairing(sales.id, 'owner', 1_000, 10_000)).toEqual({ ok: false, refusal: 'invalid_input' });
    expect(registry.grantPairing(sales.id, 'owner', 1_000, 60_000)).toMatchObject({ ok: true, value: { expiresAt: 61_000 } });
    expect(registry.beginPairing(sales.id, 'process-a', 62_000, 60_000)).toEqual({ ok: false, refusal: 'pairing_not_approved' });
    registry.grantPairing(sales.id, 'owner', 63_000, 60_000);
    expect(registry.beginPairing(sales.id, 'process-a', 64_000, 60_000).ok).toBe(true);
    registry.endPairing(sales.id, 'process-a');
    expect(registry.beginPairing(sales.id, 'process-a', 65_000, 60_000)).toEqual({ ok: false, refusal: 'pairing_not_approved' });
    expect(registry.auditTrail(sales.id).filter(entry => entry.action === 'pairing_approved')).toHaveLength(2);
    registry.suspend(sales.id, 'owner', 'paused', 66_000);
    expect(registry.grantPairing(sales.id, 'owner', 67_000, 60_000)).toEqual({ ok: false, refusal: 'not_active' });
  });

  it('the connect paths pass through untouched when unbound and are gated when bound', () => {
    const { registry, make } = setup();
    const sales = make('sales');
    expect(takePairingLease(undefined, undefined)).toEqual({ ok: true });
    expect(takePairingLease(registry, undefined)).toEqual({ ok: true });
    expect(takePairingLease(registry, sales.id, 1_000)).toEqual({ ok: false, error: 'PAIRING_NOT_APPROVED' });
    registry.grantPairing(sales.id, 'owner', 1_000, 3_600_000);
    expect(takePairingLease(registry, sales.id, 1_000)).toEqual({ ok: true });
    registry.grantPairing(sales.id, 'owner', 2_000 + PAIRING_LEASE_MS, 3_600_000);
    registry.beginPairing(sales.id, 'someone-else', 2_000 + PAIRING_LEASE_MS, 60_000);
    expect(takePairingLease(registry, sales.id, 3_000 + PAIRING_LEASE_MS)).toEqual({ ok: false, error: 'PAIRING_IN_PROGRESS' });
    registry.endPairing(sales.id, 'someone-else');
    registry.grantPairing(sales.id, 'owner', 4_000 + PAIRING_LEASE_MS, 3_600_000);
    expect(takePairingLease(registry, sales.id, 4_000 + PAIRING_LEASE_MS)).toEqual({ ok: true });
    releasePairingLease(registry, sales.id);
    registry.grantPairing(sales.id, 'owner', 5_000 + PAIRING_LEASE_MS, 3_600_000);
    expect(registry.beginPairing(sales.id, 'someone-else', 5_000 + PAIRING_LEASE_MS, 60_000).ok).toBe(true);
    expect(processPairingHolder()).toBe(processPairingHolder());
  });
});

const json = (body: unknown) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
async function read(response: Response): Promise<Record<string, unknown>> {
  const value: unknown = await response.json();
  if (!isRecord(value)) throw new Error('expected a JSON object');
  return value;
}
const toolContext = (value: Partial<McpToolContext>): McpToolContext => Object.assign(Object.create(null), value);

describe('routes and MCP for aliases, default and selection (#218)', () => {

  it('renames, sets the default and resolves, with a 409 and candidates when ambiguous', async () => {
    const { registry, make } = setup();
    const sales = make('sales', { alias: 'sales' });
    const support = make('support', { alias: 'support' });
    const hono = new Hono();
    registerAccountRoutes(hono, { registry: () => registry, now: () => 9_000 }, () => true);
    expect((await hono.request(`/api/accounts/${sales.id}/rename`, json({}))).status).toBe(400);
    expect((await read(await hono.request(`/api/accounts/${sales.id}/rename`, json({ alias: 'retail' })))).account).toMatchObject({ id: sales.id, alias: 'retail' });
    expect(await read(await hono.request(`/api/accounts/${support.id}/rename`, json({ alias: 'RETAIL' })))).toEqual({ error: 'ALIAS_TAKEN' });
    expect((await hono.request(`/api/accounts/${support.id}/default`, { method: 'POST' })).status).toBe(200);
    expect((await read(await hono.request('/api/accounts'))).defaultAccountId).toBe(support.id);
    expect((await read(await hono.request('/api/accounts/resolve?selector=retail'))).account).toMatchObject({ id: sales.id });
    const retired = await hono.request('/api/accounts/resolve?selector=sales');
    expect(retired.status).toBe(409);
    const body = await read(retired);
    expect(body.error).toBe('ACCOUNT_SELECTION_REQUIRED');
    expect(body.reason).toBe('alias_retired');
    expect(Array.isArray(body.candidates) ? body.candidates.length : 0).toBe(2);
    expect((await hono.request('/api/accounts/resolve?other=1')).status).toBe(400);
    const oversized = await hono.request(`/api/accounts/${sales.id}/rename`, json({ alias: 'x'.repeat(5_000) }));
    expect(oversized.status).toBe(413);
    expect(await read(oversized)).toEqual({ error: 'BODY_TOO_LARGE', limitBytes: 4096 });
  });

  it('whatsapp_resolve_account answers like the route and reports enabled false without a registry', async () => {
    const tool = accountTools.find(entry => entry.name === 'whatsapp_resolve_account');
    if (!tool) throw new Error('tool missing');
    expect(tool.readOnly).toBe(true);
    expect(await tool.handler({}, toolContext({}))).toEqual({ enabled: false });
    const { registry, make } = setup();
    const sales = make('sales', { alias: 'sales' });
    expect(await tool.handler({}, toolContext({ accountRegistry: registry }))).toMatchObject({ enabled: true, ok: true, account: { id: sales.id } });
    expect(await tool.handler({ selector: 'ghost' }, toolContext({ accountRegistry: registry }))).toMatchObject({ enabled: true, ok: false, outcome: 'account_selection_required', reason: 'unknown_selector' });
  });
});

describe('registry schema v2 migration (#218)', () => {
  it('keeps every audit row in order and makes a single existing account the explicit default', () => {
    const db = new Database(':memory:');
    db.run('CREATE TABLE IF NOT EXISTS schema_migrations (store TEXT NOT NULL, version INTEGER NOT NULL, name TEXT NOT NULL, applied_at INTEGER NOT NULL, PRIMARY KEY (store, version))');
    // Build the v1 shape exactly as #217 shipped it.
    db.run(`CREATE TABLE account_instances (id TEXT PRIMARY KEY CHECK (id LIKE 'acct_%'), label TEXT NOT NULL, transport TEXT NOT NULL CHECK (transport IN ('baileys', 'meta-cloud')),
      brand_id TEXT NOT NULL, number_attribute TEXT, data_dir TEXT NOT NULL, session_dir TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('active', 'suspended', 'pending_delete', 'deleted')), status_reason TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`);
    db.run(`CREATE TABLE account_audit (id TEXT PRIMARY KEY, account_id TEXT NOT NULL,
      action TEXT NOT NULL CHECK (action IN ('created', 'suspended', 'resumed', 'delete_requested', 'deleted')), actor TEXT NOT NULL, detail TEXT, at INTEGER NOT NULL)`);
    const id = 'acct_11111111-1111-4111-8111-111111111111';
    db.run(`INSERT INTO account_instances VALUES (?, 'Sales', 'baileys', 'default', NULL, '/srv/a', '/srv/a/session', 'active', NULL, 1, 1)`, [id]);
    db.run(`INSERT INTO account_audit VALUES ('z', ?, 'created', 'owner', NULL, 1)`, [id]);
    db.run(`INSERT INTO account_audit VALUES ('a', ?, 'suspended', 'owner', 'x', 1)`, [id]);
    db.run(`INSERT INTO account_audit VALUES ('m', ?, 'resumed', 'owner', NULL, 1)`, [id]);
    const migrationColumns = db.query<{ name: string }, []>('PRAGMA table_info(schema_migrations)').all().map(column => column.name);
    if (!migrationColumns.includes('store')) throw new Error('unexpected migration table shape');
    db.run(`INSERT INTO schema_migrations (store, version, name, applied_at) VALUES ('accounts.registry', 1, 'baseline', 1)`);
    const registry = new AccountRegistry(db);
    expect(registry.auditTrail(id).map(entry => entry.action)).toEqual(['created', 'suspended', 'resumed']);
    expect(registry.defaultAccountId()).toBe(id);
    expect(registry.get(id)?.alias).toBeNull();
    expect(registry.rename(id, 'sales', 'owner', 2).ok).toBe(true);
    expect(() => db.run('DELETE FROM account_audit')).toThrow(/append-only/);
  });
});
