import { afterEach, describe, expect, it } from 'bun:test';
import { ApprovalRoundsStore, MAX_OPEN_DELIVERABLES_PER_CHAT } from '../src/domain/approval-rounds-store';

const BRAND = 'default';
const CHAT = '201000000931@s.whatsapp.net';
const stores: ApprovalRoundsStore[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); });
const fresh = () => { const store = new ApprovalRoundsStore({ dbPath: ':memory:' }); stores.push(store); return store; };

describe('approval rounds store (#931)', () => {
  it('creates a draft deliverable and moves it through a round, saving each step', () => {
    const store = fresh();
    const created = store.create(BRAND, { chatId: CHAT, title: 'Logo, first concepts', includedRounds: 1 }, 100);
    expect(created).toMatchObject({ status: 'draft', round: 0, includedRounds: 1 });
    expect(store.apply(BRAND, created.id, { type: 'request', now: 1_000 })).toMatchObject({ ok: true });
    expect(store.awaitingForChat(BRAND, CHAT)?.id).toBe(created.id);
    const answered = store.apply(BRAND, created.id, { type: 'answer', answer: { kind: 'changes', note: 'darker' }, now: 4_000 });
    expect(answered).toMatchObject({ ok: true, scopeChange: false });
    expect(store.get(BRAND, created.id)).toMatchObject({ status: 'changes_requested', changeRounds: 1, clientWaitMs: 3_000 });
    expect(store.get(BRAND, created.id)?.awaitingSince).toBeUndefined();
    expect(store.apply(BRAND, 'dl_missing', { type: 'request', now: 1 })).toBeNull();
  });

  it('reads a reply against a deliverable only when exactly one waits on the client', () => {
    const store = fresh();
    const first = store.create(BRAND, { chatId: CHAT, title: 'Logo', includedRounds: 2 });
    const second = store.create(BRAND, { chatId: CHAT, title: 'Menu', includedRounds: 2 });
    store.apply(BRAND, first.id, { type: 'request', now: 1 });
    store.apply(BRAND, second.id, { type: 'request', now: 2 });
    expect(store.awaitingForChat(BRAND, CHAT)).toBeNull();
    expect(store.listForChat(BRAND, CHAT)).toHaveLength(2);
  });

  it('refuses bad input and more open deliverables than the limit', () => {
    const store = fresh();
    expect(() => store.create(BRAND, { chatId: CHAT, title: ' ', includedRounds: 1 })).toThrow(/title/);
    expect(() => store.create(BRAND, { chatId: CHAT, title: 'x', includedRounds: -1 })).toThrow(/includedRounds/);
    for (let index = 0; index < MAX_OPEN_DELIVERABLES_PER_CHAT; index += 1) store.create(BRAND, { chatId: CHAT, title: `Item ${index}`, includedRounds: 1 });
    expect(() => store.create(BRAND, { chatId: CHAT, title: 'one more', includedRounds: 1 })).toThrow(/at most/);
  });
});
