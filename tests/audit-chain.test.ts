import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuditChain, GENESIS_HASH, REDACTED, auditEntityId, redactedDiff } from '../src/security/audit-chain';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function chainFile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'audit-chain-'));
  dirs.push(dir);
  return join(dir, 'audit-chain.sqlite');
}
const settings = (id: string) => ({ actor: 'owner', action: 'settings.update', entity: 'settings', entityId: id });

function seed(dbPath: string, rows = 4): void {
  const chain = new AuditChain({ dbPath });
  for (let i = 1; i <= rows; i += 1) chain.recordChange(settings(`s${i}`), { minConfidence: i }, { minConfidence: i + 1 });
  chain.close();
}

/** Edits the file from outside, as someone with the file but not the app would. */
function tamper(dbPath: string, sql: string): void {
  const raw = new Database(dbPath);
  raw.run('DROP TRIGGER audit_chain_no_update');
  raw.run('DROP TRIGGER audit_chain_no_delete');
  raw.run(sql);
  raw.close();
}

describe('hash-chained audit (#930)', () => {
  it('links each row to the one before it and verifies the whole chain', () => {
    const chain = new AuditChain({ dbPath: ':memory:' });
    const first = chain.recordChange(settings('persona'), { tone: 'formal' }, { tone: 'friendly' });
    const second = chain.recordRead({ actor: 'owner', action: 'contact.export', entity: 'contact', entityId: 'c-1' });
    expect(first.prevHash).toBe(GENESIS_HASH);
    expect(second.prevHash).toBe(first.hash);
    expect(second.kind).toBe('read');
    expect(chain.verify()).toEqual({ length: 2, ok: true });
    chain.close();
  });

  it('refuses updates and deletes through the app connection', () => {
    const dbPath = chainFile();
    seed(dbPath, 1);
    const raw = new Database(dbPath);
    expect(() => raw.run("UPDATE audit_chain SET actor='someone' WHERE seq=1")).toThrow('append-only');
    expect(() => raw.run('DELETE FROM audit_chain WHERE seq=1')).toThrow('append-only');
    raw.close();
  });

  it('names the row where an edited history breaks', () => {
    const dbPath = chainFile();
    seed(dbPath);
    tamper(dbPath, "UPDATE audit_chain SET actor='someone else' WHERE seq=3");
    const chain = new AuditChain({ dbPath });
    expect(chain.verify()).toEqual({ length: 2, ok: false, firstBreak: { seq: 3, reason: 'hash_mismatch' } });
    chain.close();
  });

  it('names the row where a deleted row leaves a gap', () => {
    const dbPath = chainFile();
    seed(dbPath);
    tamper(dbPath, 'DELETE FROM audit_chain WHERE seq=2');
    const chain = new AuditChain({ dbPath });
    expect(chain.verify()).toEqual({ length: 1, ok: false, firstBreak: { seq: 2, reason: 'gap' } });
    chain.close();
  });

  it('notices a rewritten row whose hash was recomputed but not relinked', () => {
    const dbPath = chainFile();
    seed(dbPath);
    tamper(dbPath, "UPDATE audit_chain SET hash='" + 'f'.repeat(64) + "' WHERE seq=2");
    const chain = new AuditChain({ dbPath });
    expect(chain.verify().firstBreak?.seq).toBe(2);
    chain.close();
  });

  it('keeps only redacted before and after values in a change', () => {
    const diff = redactedDiff(
      { phone: '+201000000001', customerText: 'my address is 5 Nile St', tone: 'formal', apiKey: 'sk-live-1', limit: 3, nested: { a: 1 }, same: 'x' },
      { phone: '+201000000002', customerText: 'hi', tone: 'friendly', apiKey: 'sk-live-2', limit: 4, nested: { a: 2 }, same: 'x', chat: '201000000003@s.whatsapp.net' }
    );
    expect(diff).toEqual({
      apiKey: { before: REDACTED, after: REDACTED },
      chat: { before: null, after: REDACTED },
      customerText: { before: REDACTED, after: REDACTED },
      limit: { before: 3, after: 4 },
      nested: { before: '[object]', after: '[object]' },
      phone: { before: REDACTED, after: REDACTED },
      tone: { before: 'formal', after: 'friendly' },
    });
    const serialized = JSON.stringify(diff);
    for (const planted of ['+20100', 'Nile', 'sk-live', '201000000003']) expect(serialized).not.toContain(planted);
  });

  it('stores a person\'s id only as a hash', () => {
    const chain = new AuditChain({ dbPath: ':memory:' });
    const row = chain.recordRead({ actor: 'owner', action: 'conversation.read', entity: 'chat', entityId: '201000000004@s.whatsapp.net' });
    expect(row.entityId).toStartWith('h:');
    expect(JSON.stringify(chain.list())).not.toContain('201000000004');
    expect(auditEntityId('settings')).toBe('settings');
    chain.close();
  });
});
