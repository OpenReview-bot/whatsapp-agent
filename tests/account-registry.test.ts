import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountRegistry, canonicalDir, dirsOverlap, isAccountId, type NewAccount } from '../src/accounts/account-registry';
import { MemoryStore } from '../src/domain/memory-store';

/** #217 (AC-22): two accounts with an identical JID keep independent data and lifecycle. */

const JID = '201000000001@s.whatsapp.net';
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'wa-accounts-'));
  roots.push(root);
  const registry = new AccountRegistry(new Database(':memory:'), join(root, 'registry'));
  const account = (name: string, extra: Partial<NewAccount> = {}): NewAccount => ({
    label: name, transport: 'baileys', brandId: 'default', numberAttribute: JID,
    dataDir: join(root, name, 'data'), sessionDir: join(root, name, 'data', 'session'), ...extra,
  });
  return { root, registry, account };
}

function created(result: ReturnType<AccountRegistry['create']>) {
  if (!result.ok) throw new Error(`create refused: ${result.refusal}`);
  return result.value;
}

describe('account registry (#217)', () => {
  it('mints opaque ids; the JID is an attribute two accounts can share', () => {
    const { registry, account } = setup();
    const a = created(registry.create(account('sales'), 'owner', 1_000));
    const b = created(registry.create(account('support'), 'owner', 2_000));
    expect(isAccountId(a.id) && isAccountId(b.id)).toBe(true);
    expect(a.id).not.toBe(b.id);
    expect(a.id).not.toContain('201000000001');
    expect(registry.findByNumber(JID).map(record => record.id)).toEqual([a.id, b.id]);
  });

  it('two accounts with an identical JID keep independent data in their own directories (AC-22)', () => {
    const { registry, account } = setup();
    const a = created(registry.create(account('sales'), 'owner', 1_000));
    const b = created(registry.create(account('support'), 'owner', 2_000));
    const storeA = new MemoryStore({ dataDir: a.dataDir });
    const storeB = new MemoryStore({ dataDir: b.dataDir });
    storeA.addMessage({ id: 'm1', chatId: JID, sender: JID, text: 'Price for account A only', timestamp: 10, isFromMe: false, type: 'text' });
    expect(storeA.getMessages(JID).map(message => message.text)).toEqual(['Price for account A only']);
    expect(storeB.getMessages(JID)).toEqual([]);
    storeB.addMessage({ id: 'm1', chatId: JID, sender: JID, text: 'Account B', timestamp: 11, isFromMe: false, type: 'text' });
    expect(storeA.getMessages(JID).map(message => message.text)).toEqual(['Price for account A only']);
    expect(storeB.getMessages(JID).map(message => message.text)).toEqual(['Account B']);
    storeA.close();
    storeB.close();
  });

  it('lifecycle is per account: suspending or deleting one leaves the other attachable (AC-22)', () => {
    const { registry, account } = setup();
    const a = created(registry.create(account('sales'), 'owner', 1_000));
    const b = created(registry.create(account('support'), 'owner', 2_000));
    expect(registry.suspend(a.id, 'owner', 'Number banned, investigating', 3_000)).toMatchObject({ ok: true, value: { status: 'suspended' } });
    expect(registry.resolveForAttach(a.id)).toEqual({ allowed: false, reason: 'suspended' });
    expect(registry.resolveForAttach(b.id)).toMatchObject({ allowed: true, account: { id: b.id } });
    expect(registry.requestDelete(a.id, 'owner', 4_000)).toMatchObject({ ok: true, value: { status: 'pending_delete' } });
    expect(registry.resolveForAttach(a.id)).toEqual({ allowed: false, reason: 'pending_delete' });
    expect(registry.confirmDeleted(a.id, 'owner', 5_000)).toMatchObject({ ok: true, value: { status: 'deleted' } });
    expect(registry.resolveForAttach(a.id)).toEqual({ allowed: false, reason: 'deleted' });
    expect(registry.resolveForAttach(b.id).allowed).toBe(true);
    expect(registry.list().map(record => record.id)).toEqual([b.id]);
    expect(registry.list(true).map(record => record.id)).toContain(a.id);
  });

  it('fails closed for unknown or malformed ids', () => {
    const { registry } = setup();
    expect(registry.resolveForAttach('acct_00000000-0000-4000-8000-000000000000')).toEqual({ allowed: false, reason: 'unknown_account' });
    expect(registry.resolveForAttach('../default')).toEqual({ allowed: false, reason: 'unknown_account' });
    expect(registry.resolveForAttach(undefined)).toEqual({ allowed: false, reason: 'unknown_account' });
  });

  it('delete is two-phase and only from a suspended account; a tombstone cannot come back', () => {
    const { registry, account } = setup();
    const a = created(registry.create(account('sales'), 'owner', 1_000));
    expect(registry.requestDelete(a.id, 'owner', 2_000)).toEqual({ ok: false, refusal: 'not_suspended' });
    expect(registry.confirmDeleted(a.id, 'owner', 2_000)).toEqual({ ok: false, refusal: 'not_pending_delete' });
    registry.suspend(a.id, 'owner', 'closing', 3_000);
    expect(registry.resume(a.id, 'owner', 4_000)).toMatchObject({ ok: true, value: { status: 'active', statusReason: null } });
    registry.suspend(a.id, 'owner', 'closing', 5_000);
    registry.requestDelete(a.id, 'owner', 6_000);
    registry.confirmDeleted(a.id, 'owner', 7_000);
    expect(registry.resume(a.id, 'owner', 8_000)).toEqual({ ok: false, refusal: 'deleted' });
    expect(registry.auditTrail(a.id).map(entry => entry.action)).toEqual(['created', 'default_set', 'suspended', 'resumed', 'suspended', 'delete_requested', 'deleted']);
  });

  it('never lets two live accounts share or nest a directory; a deleted account releases its own', () => {
    const { root, registry, account } = setup();
    const a = created(registry.create(account('sales'), 'owner', 1_000));
    expect(registry.create(account('copy', { dataDir: a.dataDir, sessionDir: join(root, 'copy', 'session') }), 'owner', 2_000)).toEqual({ ok: false, refusal: 'directory_in_use' });
    expect(registry.create(account('nested', { dataDir: join(a.dataDir, 'inner'), sessionDir: join(root, 'nested', 'session') }), 'owner', 2_000))
      .toEqual({ ok: false, refusal: 'directory_overlap', detail: 'other_account' });
    expect(registry.create(account('parent', { dataDir: join(root, 'sales'), sessionDir: join(root, 'parent-session') }), 'owner', 2_000))
      .toEqual({ ok: false, refusal: 'directory_overlap', detail: 'other_account' });
    expect(registry.create(account('shared-session', { dataDir: join(root, 'x', 'data'), sessionDir: a.sessionDir }), 'owner', 2_000).ok).toBe(false);
    registry.suspend(a.id, 'owner', 'moving', 3_000);
    registry.requestDelete(a.id, 'owner', 4_000);
    registry.confirmDeleted(a.id, 'owner', 5_000);
    expect(registry.create(account('sales'), 'owner', 6_000).ok).toBe(true);
  });

  it('refuses a directory that reaches another account through a symlink', () => {
    const { root, registry, account } = setup();
    const a = created(registry.create(account('sales'), 'owner', 1_000));
    mkdirSync(a.dataDir, { recursive: true });
    symlinkSync(a.dataDir, join(root, 'alias'));
    expect(registry.create(account('alias', { dataDir: join(root, 'alias'), sessionDir: join(root, 'alias-session') }), 'owner', 2_000))
      .toEqual({ ok: false, refusal: 'directory_overlap', detail: 'other_account' });
  });

  it('keeps account directories away from the registry and inside their own tree', () => {
    const { root, registry, account } = setup();
    expect(registry.create(account('r', { dataDir: join(root, 'registry', 'a') }), 'owner', 1).ok).toBe(false);
    expect(registry.create(account('same', { dataDir: join(root, 'same'), sessionDir: join(root, 'same') }), 'owner', 1))
      .toEqual({ ok: false, refusal: 'directory_overlap', detail: 'data_session' });
    expect(registry.create(account('inverted', { dataDir: join(root, 'inv', 'session', 'data'), sessionDir: join(root, 'inv', 'session') }), 'owner', 1))
      .toEqual({ ok: false, refusal: 'directory_overlap', detail: 'data_session' });
  });

  it('refuses relative paths, odd labels, unknown transports and anything but a JID or phone number id', () => {
    const { registry, account } = setup();
    for (const bad of [
      account('rel', { dataDir: 'data/rel' }),
      account('rel2', { sessionDir: './session' }),
      account(''),
      account('ctrl\u0007'),
      account('t', { transport: JSON.parse('"telegram"') }),
      account('n', { numberAttribute: 'mamdouh@example.com' }),
      account('b', { brandId: '../brand' }),
    ]) expect(registry.create(bad, 'owner', 1)).toMatchObject({ ok: false, refusal: 'invalid_input' });
    expect(registry.create(account('meta', { transport: 'meta-cloud', numberAttribute: '109876543210' }), 'owner', 1).ok).toBe(true);
    expect(registry.create(account('x', { dataDir: '/tmp/x-data' }), 'Owner Name', 1)).toMatchObject({ ok: false, refusal: 'invalid_input' });
  });

  it('keeps the audit append-only', () => {
    const db = new Database(':memory:');
    const registry = new AccountRegistry(db);
    const root = mkdtempSync(join(tmpdir(), 'wa-accounts-'));
    roots.push(root);
    const a = registry.create({ label: 'A', transport: 'baileys', brandId: 'default', dataDir: join(root, 'a'), sessionDir: join(root, 'a', 'session') }, 'owner', 1);
    expect(a.ok).toBe(true);
    expect(() => db.run('UPDATE account_audit SET actor = ?', ['someone'])).toThrow(/append-only/);
    expect(() => db.run('DELETE FROM account_audit')).toThrow(/append-only/);
  });

  it('normalizes and compares directories without touching the disk', () => {
    expect(canonicalDir('/srv/acct/')).toBe('/srv/acct');
    expect(canonicalDir('/srv/./acct/../acct')).toBe('/srv/acct');
    expect(canonicalDir('srv/acct')).toBeUndefined();
    expect(dirsOverlap('/srv/a', '/srv/a/session')).toBe(true);
    expect(dirsOverlap('/srv/a', '/srv/ab')).toBe(false);
  });
});
