import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAX_AGREEMENT_CHARS, MAX_OPEN_AGREEMENTS_PER_CHAT } from '../src/domain/contact-agreements-store';
import { MemoryStore } from '../src/domain/memory-store';
import { eraseContact, exportContact } from '../src/persistence/data-subject/data-subject';
import { CONTACT_DATA_INVENTORY } from '../src/persistence/data-subject/inventory';

const CHAT_A = '201000000923@s.whatsapp.net';
const CHAT_B = '201000000924@s.whatsapp.net';
const stores: MemoryStore[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function freshStore(): MemoryStore {
  const store = new MemoryStore({ dbPath: ':memory:' });
  stores.push(store);
  for (const chatId of [CHAT_A, CHAT_B]) {
    store.saveChat({ id: chatId, name: 'Customer', unreadCount: 0, isGroup: false, agentMode: 'copilot' });
  }
  return store;
}

describe('contact agreements store (#923)', () => {
  it('adds a typed agreement and lists the open ones for that contact only', () => {
    const agreements = freshStore().getContactAgreementsStore();
    const added = agreements.add({ chatId: CHAT_A, kind: 'approval', body: '  Approves designs only on Fridays ', authorId: 'owner', now: 1000 });
    expect(added).toMatchObject({ ok: true, agreement: { kind: 'approval', body: 'Approves designs only on Fridays', status: 'open', authorId: 'owner' } });
    agreements.add({ chatId: CHAT_B, kind: 'payment', body: 'Pays on the 15th', authorId: 'owner' });
    expect(agreements.list(CHAT_A).map((row) => row.body)).toEqual(['Approves designs only on Fridays']);
  });

  it('closes an agreement without deleting it, and keeps it in the history', () => {
    const agreements = freshStore().getContactAgreementsStore();
    const added = agreements.add({ chatId: CHAT_A, kind: 'contact', body: 'Talk to Ana, not the owner', authorId: 'owner' });
    if (!added.ok) throw new Error('expected an agreement');
    const closed = agreements.close({ chatId: CHAT_A, id: added.agreement.id, actorId: 'operator:7', now: 2000 });
    expect(closed).toMatchObject({ ok: true, agreement: { status: 'closed', closedAt: 2000, closedBy: 'operator:7' } });
    expect(agreements.list(CHAT_A)).toEqual([]);
    expect(agreements.list(CHAT_A, { includeClosed: true }).map((row) => row.status)).toEqual(['closed']);
    expect(agreements.close({ chatId: CHAT_A, id: added.agreement.id, actorId: 'owner' })).toEqual({ ok: false, reason: 'already_closed' });
    expect(agreements.close({ chatId: CHAT_B, id: added.agreement.id, actorId: 'owner' })).toEqual({ ok: false, reason: 'not_found' });
  });

  it('refuses an unknown kind, an empty or long text, an unknown chat and too many open agreements', () => {
    const agreements = freshStore().getContactAgreementsStore();
    expect(agreements.add({ chatId: CHAT_A, kind: 'discount', body: 'x', authorId: 'owner' })).toEqual({ ok: false, reason: 'invalid_kind' });
    expect(agreements.add({ chatId: CHAT_A, kind: 'other', body: '   ', authorId: 'owner' })).toEqual({ ok: false, reason: 'invalid_body' });
    expect(agreements.add({ chatId: CHAT_A, kind: 'other', body: 'x'.repeat(MAX_AGREEMENT_CHARS + 1), authorId: 'owner' })).toEqual({ ok: false, reason: 'invalid_body' });
    expect(agreements.add({ chatId: '201000000999@s.whatsapp.net', kind: 'other', body: 'x', authorId: 'owner' })).toEqual({ ok: false, reason: 'chat_not_found' });
    for (let i = 0; i < MAX_OPEN_AGREEMENTS_PER_CHAT; i += 1) agreements.add({ chatId: CHAT_A, kind: 'other', body: `rule ${i}`, authorId: 'owner' });
    expect(agreements.add({ chatId: CHAT_A, kind: 'other', body: 'one more', authorId: 'owner' })).toEqual({ ok: false, reason: 'too_many_open' });
  });

  it('is exported and erased with its contact only', () => {
    expect(CONTACT_DATA_INVENTORY.contact_agreements).toEqual({ kind: 'contact', columns: [{ name: 'chat_id' }] });
    const dir = mkdtempSync(join(tmpdir(), 'agreements-'));
    dirs.push(dir);
    const memory = new MemoryStore({ dataDir: dir });
    memory.saveChat({ id: CHAT_A, name: 'Alice', phoneNumber: '+201000000923', unreadCount: 0, isGroup: false, agentMode: 'copilot' });
    memory.saveChat({ id: CHAT_B, name: 'Bob', phoneNumber: '+201000000924', unreadCount: 0, isGroup: false, agentMode: 'copilot' });
    memory.getContactAgreementsStore().add({ chatId: CHAT_A, kind: 'deadline', body: 'Alice needs quotes by Thursday', authorId: 'owner' });
    memory.getContactAgreementsStore().add({ chatId: CHAT_B, kind: 'payment', body: 'Bob pays on the 15th', authorId: 'owner' });
    memory.close();

    const exported = JSON.stringify(exportContact({ dataDir: dir, phone: '201000000923', now: 1_000 }));
    expect(exported).toContain('Alice needs quotes by Thursday');
    expect(exported).not.toContain('Bob pays');
    eraseContact({ dataDir: dir, phone: '201000000923', now: 2_000 });
    const reopened = new MemoryStore({ dataDir: dir });
    stores.push(reopened);
    expect(reopened.getContactAgreementsStore().list(CHAT_A, { includeClosed: true })).toEqual([]);
    expect(reopened.getContactAgreementsStore().list(CHAT_B).map((row) => row.body)).toEqual(['Bob pays on the 15th']);
  });
});
