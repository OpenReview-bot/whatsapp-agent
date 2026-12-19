import { expect, test } from 'bun:test';
import {
  canComposePoll,
  draftPollPayload,
  leadingPollIndexes,
  pollMessageIdForMessage,
  pollPercent,
  pollReceiptStatus,
  snapshotFromResults
} from '../src/lib/poll-composer';
import type { PollResults, PollSnapshot } from '../src/api/types';

test('poll composer opens for direct chats and groups only with the owner capability', () => {
  const direct = '201000001234@s.whatsapp.net';
  const group = '120363000000000001@g.us';
  expect(canComposePoll(direct, false, true)).toBe(true);
  expect(canComposePoll(group, true, true)).toBe(true);
  expect(canComposePoll(group, false, true)).toBe(false);
  expect(canComposePoll(direct, true, true)).toBe(false);
  expect(canComposePoll('201000001234@lid', false, true)).toBe(false);
  expect(canComposePoll(direct, false, undefined)).toBe(false);
  expect(canComposePoll(undefined, false, true)).toBe(false);
});

test('draft poll payload uses canonical validation, filters blank rows, and keeps multi-select bounds', () => {
  expect(draftPollPayload('اختر المقاس', ['', 'صغير', 'كبير'], 2, 3_600_000)).toEqual({
    ok: true,
    value: { question: 'اختر المقاس', options: ['صغير', 'كبير'], selectableCount: 2, durationMs: 3_600_000 }
  });
  expect(draftPollPayload('Choose', ['Blue', 'blue'], 1).ok).toBe(false);
  expect(draftPollPayload('Choose', ['One', 'Two'], 3).ok).toBe(false);
  expect(draftPollPayload('Choose', ['Only'], 1).ok).toBe(false);
  expect(draftPollPayload(' ', ['One', 'Two'], 1).ok).toBe(false);
  expect(draftPollPayload('Choose', ['One', 'Two'], 1, 1_000).ok).toBe(false);
});

test('poll percentages and leaders are deterministic from the tally', () => {
  expect(pollPercent(0, 0)).toBe(0);
  expect(pollPercent(1, 3)).toBe(33);
  expect(pollPercent(2, 3)).toBe(67);
  expect(pollPercent(5, 3)).toBe(100);
  const snapshot: PollSnapshot = {
    question: 'Q', options: ['A', 'B', 'C'], selectableCount: 1, state: 'open',
    tallies: [{ index: 0, name: 'A', votes: 2 }, { index: 1, name: 'B', votes: 2 }, { index: 2, name: 'C', votes: 1 }],
    totalVoters: 5, createdAt: 1000
  };
  expect(leadingPollIndexes(snapshot)).toEqual([0, 1]);
  expect(leadingPollIndexes({ ...snapshot, tallies: snapshot.tallies.map((tally) => ({ index: tally.index, name: tally.name, votes: 0 })), totalVoters: 0 })).toEqual([]);
});

test('results convert to the tally-only snapshot the thread renders', () => {
  const results: PollResults = {
    pollMessageId: 'poll-1', chatId: '201000001234@s.whatsapp.net', question: 'Which size?',
    options: [
      { index: 0, name: 'S', votes: 1, voters: ['201000000001@s.whatsapp.net'] },
      { index: 1, name: 'M', votes: 2, voters: ['201000000002@s.whatsapp.net', '201000000003@s.whatsapp.net'] }
    ],
    selectableCount: 1, state: 'closed', totalVoters: 3, createdAt: 1000, expiresAt: 2000, closedAt: 1500,
    undecryptableVotes: 1, invalidVotes: 0
  };
  expect(snapshotFromResults(results)).toEqual({
    question: 'Which size?', options: ['S', 'M'], selectableCount: 1, state: 'closed',
    tallies: [{ index: 0, name: 'S', votes: 1 }, { index: 1, name: 'M', votes: 2 }],
    totalVoters: 3, createdAt: 1000, expiresAt: 2000, closedAt: 1500
  });
  expect(pollMessageIdForMessage({ id: 'local-1', nativeMessageId: 'poll-1' })).toBe('poll-1');
  expect(pollMessageIdForMessage({ id: 'poll-2' })).toBe('poll-2');
});

test('only accepted poll states clear the composer draft', () => {
  expect(pollReceiptStatus('accepted')).toBe('sent');
  expect(pollReceiptStatus('delivered')).toBe('sent');
  expect(pollReceiptStatus('read')).toBe('sent');
  expect(pollReceiptStatus('failed')).toBe('rejected');
  expect(pollReceiptStatus('superseded')).toBe('rejected');
  for (const state of ['queued', 'attempting', 'uncertain', 'future_state']) {
    expect(pollReceiptStatus(state)).toBe('pending');
  }
});
