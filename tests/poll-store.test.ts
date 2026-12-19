import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';
import { PollStore } from '../src/domain/poll-store';
import type { PollPayload } from '../src/domain/poll-message';

const chatId = '201000001234@s.whatsapp.net';
const groupId = '120207000000000000@g.us';
const voterA = '201000009999@s.whatsapp.net';
const voterB = '201000008888@s.whatsapp.net';
const createdAt = 1_700_000_000_000;
const payload: PollPayload = { question: 'Which slot?', options: ['Morning', 'Evening', 'Weekend'], selectableCount: 1 };
const secret = new Uint8Array(32).fill(7);

let db: Database | undefined;
afterEach(() => { db?.close(); db = undefined; });

function setup() {
  db = new Database(':memory:');
  const store = new PollStore(db);
  store.registerPoll({
    chatId, pollMessageId: 'wamid.poll', creatorJid: 'me@s.whatsapp.net',
    payload, messageSecret: secret, source: 'outbound', intentId: 'intent-1', createdAt,
  });
  return store;
}

const vote = (store: PollStore, voterJid: string, selectedIndexes: number[], votedAtMs: number, targetChat = chatId) =>
  store.recordVote({ chatId: targetChat, pollMessageId: 'wamid.poll', voterJid, selectedIndexes, votedAtMs, nowMs: votedAtMs + 1000 });

describe('poll store votes', () => {
  test('aggregates one vote per voter into tallies', () => {
    const store = setup();
    const first = vote(store, voterA, [0], createdAt + 1000);
    expect(first.status).toBe('applied');
    expect(first.changed).toBe(true);
    expect(first.selectedOptions).toEqual(['Morning']);
    vote(store, voterB, [0], createdAt + 2000);
    const results = store.getResults(chatId, 'wamid.poll');
    expect(results?.totalVoters).toBe(2);
    expect(results?.options.map((o) => o.votes)).toEqual([2, 0, 0]);
    expect(results?.options[0]?.voters).toEqual([voterA, voterB]);
  });

  test('a changed vote replaces the previous selection', () => {
    const store = setup();
    vote(store, voterA, [0], createdAt + 1000);
    const changed = vote(store, voterA, [2], createdAt + 5000);
    expect(changed.status).toBe('applied');
    expect(changed.previousIndexes).toEqual([0]);
    expect(changed.selectedOptions).toEqual(['Weekend']);
    expect(store.getResults(chatId, 'wamid.poll')?.options.map((o) => o.votes)).toEqual([0, 0, 1]);
    expect(store.getResults(chatId, 'wamid.poll')?.totalVoters).toBe(1);
  });

  test('re-delivering the same vote is unchanged and fires nothing', () => {
    const store = setup();
    vote(store, voterA, [1], createdAt + 1000);
    const again = vote(store, voterA, [1], createdAt + 1000);
    expect(again.status).toBe('unchanged');
    expect(again.changed).toBe(false);
    expect(again.crossedThresholds).toEqual([]);
  });

  test('an older vote arriving late is stale and never rewinds the tally', () => {
    const store = setup();
    vote(store, voterA, [2], createdAt + 9000);
    const stale = vote(store, voterA, [0], createdAt + 1000);
    expect(stale.status).toBe('stale');
    expect(stale.selectedIndexes).toEqual([2]);
    expect(store.getResults(chatId, 'wamid.poll')?.options.map((o) => o.votes)).toEqual([0, 0, 1]);
  });

  test('an empty selection retracts the vote', () => {
    const store = setup();
    vote(store, voterA, [0], createdAt + 1000);
    const retracted = vote(store, voterA, [], createdAt + 2000);
    expect(retracted.status).toBe('applied');
    expect(retracted.changed).toBe(true);
    expect(store.getResults(chatId, 'wamid.poll')?.totalVoters).toBe(0);
  });

  test('multi-select votes count every selected option once per voter', () => {
    db = new Database(':memory:');
    const store = new PollStore(db);
    store.registerPoll({
      chatId, pollMessageId: 'wamid.multi', creatorJid: 'me@s.whatsapp.net',
      payload: { ...payload, selectableCount: 2 }, source: 'outbound', createdAt,
    });
    const applied = store.recordVote({
      chatId, pollMessageId: 'wamid.multi', voterJid: voterA,
      selectedIndexes: [2, 0, 0], votedAtMs: createdAt + 1000, nowMs: createdAt + 2000,
    });
    expect(applied.selectedIndexes).toEqual([0, 2]);
    expect(store.getResults(chatId, 'wamid.multi')?.options.map((o) => o.votes)).toEqual([1, 0, 1]);
  });

  test('selections beyond selectableCount or outside the options are invalid, never tallied', () => {
    const store = setup();
    expect(vote(store, voterA, [0, 1], createdAt + 1000).status).toBe('invalid');
    expect(vote(store, voterA, [9], createdAt + 2000).status).toBe('invalid');
    const results = store.getResults(chatId, 'wamid.poll');
    expect(results?.totalVoters).toBe(0);
    expect(results?.invalidVotes).toBe(2);
  });

  test('votes for an unknown poll are reported, not invented', () => {
    const store = setup();
    const selection = store.recordVote({
      chatId, pollMessageId: 'wamid.ghost', voterJid: voterA,
      selectedIndexes: [0], votedAtMs: createdAt + 1000, nowMs: createdAt + 2000,
    });
    expect(selection.status).toBe('unknown_poll');
    expect(selection.totalVoters).toBe(0);
  });

  test('group polls attribute votes to participants', () => {
    db = new Database(':memory:');
    const store = new PollStore(db);
    store.registerPoll({
      chatId: groupId, pollMessageId: 'wamid.group', creatorJid: 'me@s.whatsapp.net',
      payload, source: 'outbound', createdAt,
    });
    store.recordVote({ chatId: groupId, pollMessageId: 'wamid.group', voterJid: voterA, selectedIndexes: [1], votedAtMs: createdAt + 1, nowMs: createdAt + 2 });
    store.recordVote({ chatId: groupId, pollMessageId: 'wamid.group', voterJid: voterB, selectedIndexes: [1], votedAtMs: createdAt + 3, nowMs: createdAt + 4 });
    const results = store.getResults(groupId, 'wamid.group');
    expect(results?.options[1]?.voters).toEqual([voterA, voterB]);
  });

  test('threshold crossings report the option whose tally just rose', () => {
    const store = setup();
    const first = vote(store, voterA, [0], createdAt + 1000);
    expect(first.crossedThresholds).toEqual([{ optionIndex: 0, votes: 1 }]);
    const second = vote(store, voterB, [0], createdAt + 2000);
    expect(second.crossedThresholds).toEqual([{ optionIndex: 0, votes: 2 }]);
    const moved = vote(store, voterA, [1], createdAt + 3000);
    expect(moved.crossedThresholds).toEqual([{ optionIndex: 1, votes: 1 }]);
  });
});

describe('poll lifecycle', () => {
  test('closing freezes the tally; later votes are late, not counted', () => {
    const store = setup();
    vote(store, voterA, [0], createdAt + 1000);
    const closed = store.closePoll(chatId, 'wamid.poll', createdAt + 5000, 'owner');
    expect(closed?.state).toBe('closed');
    expect(closed?.closedAt).toBe(createdAt + 5000);
    expect(store.closePoll(chatId, 'wamid.poll', createdAt + 6000, 'owner')).toBeUndefined();
    const late = vote(store, voterB, [1], createdAt + 7000);
    expect(late.status).toBe('closed');
    expect(store.getResults(chatId, 'wamid.poll')?.options.map((o) => o.votes)).toEqual([1, 0, 0]);
  });

  test('expiry uses the vote timestamp: cast before the deadline counts even if delivered after', () => {
    db = new Database(':memory:');
    const store = new PollStore(db);
    store.registerPoll({
      chatId, pollMessageId: 'wamid.expiring', creatorJid: 'me@s.whatsapp.net',
      payload: { ...payload, durationMs: 60_000 }, source: 'outbound', createdAt,
    });
    const inTime = store.recordVote({
      chatId, pollMessageId: 'wamid.expiring', voterJid: voterA,
      selectedIndexes: [0], votedAtMs: createdAt + 59_000, nowMs: createdAt + 120_000,
    });
    expect(inTime.status).toBe('applied');
    const tooLate = store.recordVote({
      chatId, pollMessageId: 'wamid.expiring', voterJid: voterB,
      selectedIndexes: [1], votedAtMs: createdAt + 60_000, nowMs: createdAt + 121_000,
    });
    expect(tooLate.status).toBe('expired');
    const results = store.getResults(chatId, 'wamid.expiring');
    expect(results?.state).toBe('expired');
    expect(results?.options.map((o) => o.votes)).toEqual([1, 0, 0]);
  });

  test('expireDue closes only polls past their deadline, once', () => {
    db = new Database(':memory:');
    const store = new PollStore(db);
    store.registerPoll({
      chatId, pollMessageId: 'wamid.short', creatorJid: 'me@s.whatsapp.net',
      payload: { ...payload, durationMs: 60_000 }, source: 'outbound', createdAt,
    });
    store.registerPoll({
      chatId, pollMessageId: 'wamid.long', creatorJid: 'me@s.whatsapp.net',
      payload, source: 'outbound', createdAt,
    });
    const expired = store.expireDue(createdAt + 61_000);
    expect(expired.map((r) => r.pollMessageId)).toEqual(['wamid.short']);
    expect(store.expireDue(createdAt + 62_000)).toEqual([]);
    expect(store.getResults(chatId, 'wamid.long')?.state).toBe('open');
  });

  test('re-registering (socket echo / history replay) never resets votes or lifecycle', () => {
    const store = setup();
    vote(store, voterA, [0], createdAt + 1000);
    store.closePoll(chatId, 'wamid.poll', createdAt + 5000, 'owner');
    const again = store.registerPoll({
      chatId, pollMessageId: 'wamid.poll', creatorJid: 'me@s.whatsapp.net',
      payload, source: 'inbound', createdAt: createdAt + 9000,
    });
    expect(again.state).toBe('closed');
    expect(again.totalVoters).toBe(1);
  });

  test('the decryption secret round-trips only through the internal seam', () => {
    const store = setup();
    expect(store.getPollSecret(chatId, 'wamid.poll')).toEqual(Buffer.from(secret));
    const context = store.getPollDecryptionContext(chatId, 'wamid.poll');
    expect(context?.creatorJid).toBe('me@s.whatsapp.net');
    expect(context?.options).toEqual(payload.options);
    const results = store.getResults(chatId, 'wamid.poll');
    expect(JSON.stringify(results)).not.toContain(Buffer.from(secret).toString('base64'));
  });

  test('undecryptable votes are counted on the poll, never tallied', () => {
    const store = setup();
    store.noteUndecryptable(chatId, 'wamid.poll');
    store.noteUndecryptable(chatId, 'wamid.poll');
    const results = store.getResults(chatId, 'wamid.poll');
    expect(results?.undecryptableVotes).toBe(2);
    expect(results?.totalVoters).toBe(0);
  });
});
