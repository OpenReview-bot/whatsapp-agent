import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { CLIENT_TOKEN_PREFIX, ClientTokenInputError, ClientTokenStore } from '../src/security/client-token-store';

function store(start = 1_000_000) {
  const clock = { now: start };
  const db = new Database(':memory:');
  return { db, clock, tokens: new ClientTokenStore(db, () => clock.now) };
}

describe('client token store (#1112)', () => {
  test('a token is shown once, stored only as a hash, and verifies to its record', () => {
    const { db, tokens } = store();
    const { record, plaintext } = tokens.create({ label: 'Second phone', scopes: ['read', 'drafts'] });
    expect(plaintext.startsWith(CLIENT_TOKEN_PREFIX)).toBe(true);
    expect(plaintext.startsWith(record.prefix)).toBe(true);
    expect(plaintext.length).toBeGreaterThan(record.prefix.length + 20);
    const raw = JSON.stringify(db.query('SELECT * FROM client_tokens').all());
    expect(raw).not.toContain(plaintext);
    expect(raw).not.toContain(plaintext.slice(record.prefix.length));
    expect(tokens.verify(plaintext)).toMatchObject({ id: record.id, label: 'Second phone', scopes: ['read', 'drafts'] });
    expect(JSON.stringify(tokens.list())).not.toContain('scrypt$');
  });

  test('a wrong, revoked or expired token reads back the same way', () => {
    const { clock, tokens } = store();
    const live = tokens.create({ label: 'CLI', scopes: ['read'] });
    const revoked = tokens.create({ label: 'Old phone', scopes: ['read'] });
    const expiring = tokens.create({ label: 'Temp', scopes: ['read'], expiresAt: clock.now + 1_000 });
    expect(tokens.revoke(revoked.record.id)).toBe(true);
    expect(tokens.revoke(revoked.record.id)).toBe(false);
    clock.now += 1_000;
    expect(tokens.verify(revoked.plaintext)).toBeNull();
    expect(tokens.verify(expiring.plaintext)).toBeNull();
    expect(tokens.verify(`${live.plaintext.slice(0, -1)}x`)).toBeNull();
    expect(tokens.verify('wa_live_not-a-client-token')).toBeNull();
    expect(tokens.verify('')).toBeNull();
    expect(tokens.verify(live.plaintext)?.id).toBe(live.record.id);
  });

  test('using a token records when it was last used, at most once a minute', () => {
    const { clock, tokens } = store();
    const { record, plaintext } = tokens.create({ label: 'CLI', scopes: ['read'] });
    expect(record.lastUsedAt).toBeNull();
    tokens.verify(plaintext);
    expect(tokens.get(record.id)?.lastUsedAt).toBe(clock.now);
    const first = clock.now;
    clock.now += 30_000;
    tokens.verify(plaintext);
    expect(tokens.get(record.id)?.lastUsedAt).toBe(first);
    clock.now += 30_000;
    tokens.verify(plaintext);
    expect(tokens.get(record.id)?.lastUsedAt).toBe(clock.now);
  });

  test('a label, a valid scope list and a future expiry are required', () => {
    const { clock, tokens } = store();
    expect(() => tokens.create({ label: ' ', scopes: ['read'] })).toThrow(ClientTokenInputError);
    expect(() => tokens.create({ label: 'x'.repeat(81), scopes: ['read'] })).toThrow(ClientTokenInputError);
    expect(() => tokens.create({ label: 'A', scopes: [] })).toThrow(ClientTokenInputError);
    expect(() => tokens.create({ label: 'A', scopes: ['owner'] })).toThrow(ClientTokenInputError);
    expect(() => tokens.create({ label: 'A', scopes: ['read'], expiresAt: clock.now })).toThrow(ClientTokenInputError);
    expect(tokens.list()).toEqual([]);
  });

  test('list shows every token newest first, revoked ones included', () => {
    const { clock, tokens } = store();
    const first = tokens.create({ label: 'One', scopes: ['read'] });
    clock.now += 1;
    tokens.create({ label: 'Two', scopes: ['send'], accountId: 'acct_1' });
    tokens.revoke(first.record.id);
    const listed = tokens.list();
    expect(listed.map((item) => item.label)).toEqual(['Two', 'One']);
    expect(listed[0]?.accountId).toBe('acct_1');
    expect(listed[1]?.revokedAt).toBe(clock.now);
  });
});
