import { describe, expect, test } from 'bun:test';
import {
  renderPollSummary,
  toPollSnapshot,
  validatePollPayload,
  type PollPayload,
  type PollResults,
} from '../src/domain/poll-message';
import { mapPollVoteHashes, pollOptionHash } from '../src/domain/poll-vote-crypto';

const poll: PollPayload = {
  question: 'Which slot works?',
  options: ['Morning', 'Evening', 'Weekend'],
  selectableCount: 1,
};

function errorsOf(input: unknown): string[] {
  const result = validatePollPayload(input);
  return result.ok ? [] : result.errors.map((e) => `${e.field}: ${e.message}`);
}

describe('poll payload validation', () => {
  test('accepts a single-choice poll and defaults selectableCount to 1', () => {
    const result = validatePollPayload({ question: 'Q?', options: ['A', 'B'] });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.selectableCount).toBe(1);
  });

  test('accepts multi-select up to the option count and trims text', () => {
    const result = validatePollPayload({ question: '  Pick  ', options: [' A ', 'B', 'C'], selectableCount: 3 });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.question).toBe('Pick');
      expect(result.value.options).toEqual(['A', 'B', 'C']);
      expect(result.value.selectableCount).toBe(3);
    }
  });

  test('rejects fewer than 2 or more than 12 options', () => {
    expect(errorsOf({ question: 'Q', options: ['Only'] }).join(' ')).toContain('options');
    expect(errorsOf({ question: 'Q', options: Array.from({ length: 13 }, (_, i) => `O${i}`) }).join(' ')).toContain('options');
  });

  test('rejects duplicate option names case-insensitively (hash ambiguity)', () => {
    expect(errorsOf({ question: 'Q', options: ['Yes', 'yes'] }).join(' ')).toContain('duplicate');
  });

  test('rejects overlong question/options, control characters, and unknown fields', () => {
    expect(errorsOf({ question: 'x'.repeat(256), options: ['A', 'B'] }).join(' ')).toContain('question');
    expect(errorsOf({ question: 'Q', options: ['x'.repeat(101), 'B'] }).join(' ')).toContain('options[0]');
    expect(errorsOf({ question: 'Q', options: ['A', 'B'] }).join(' ')).toContain('control');
    expect(errorsOf({ question: 'Q', options: ['A', 'B'], extra: true }).join(' ')).toContain('extra: unknown field');
  });

  test('rejects selectableCount outside 1..options and out-of-bounds duration', () => {
    expect(errorsOf({ question: 'Q', options: ['A', 'B'], selectableCount: 0 }).join(' ')).toContain('selectableCount');
    expect(errorsOf({ question: 'Q', options: ['A', 'B'], selectableCount: 3 }).join(' ')).toContain('selectableCount');
    expect(errorsOf({ question: 'Q', options: ['A', 'B'], durationMs: 1000 }).join(' ')).toContain('durationMs');
    expect(errorsOf({ question: 'Q', options: ['A', 'B'], durationMs: 31 * 24 * 3600 * 1000 }).join(' ')).toContain('durationMs');
    expect(validatePollPayload({ question: 'Q', options: ['A', 'B'], durationMs: 3600_000 }).ok).toBe(true);
  });

  test('counts Arabic characters, not UTF-16 units, against caps', () => {
    const question = 'س'.repeat(255);
    expect(validatePollPayload({ question, options: ['نعم', 'لا'] }).ok).toBe(true);
    expect(validatePollPayload({ question: `${question}س`, options: ['نعم', 'لا'] }).ok).toBe(false);
  });
});

describe('poll vote hash mapping', () => {
  test('maps decrypted hashes back to option indexes', () => {
    const mapping = mapPollVoteHashes(poll.options, 1, [pollOptionHash('Evening')]);
    expect(mapping).toEqual({ ok: true, indexes: [1] });
  });

  test('accepts hex-string hashes and dedupes repeated selections', () => {
    const hex = pollOptionHash('Morning').toString('hex');
    expect(mapPollVoteHashes(poll.options, 2, [hex, hex, pollOptionHash('Weekend')]))
      .toEqual({ ok: true, indexes: [0, 2] });
  });

  test('empty selection is a retracted vote, not an error', () => {
    expect(mapPollVoteHashes(poll.options, 1, [])).toEqual({ ok: true, indexes: [] });
  });

  test('an unknown hash rejects the whole vote (no fabricated tally)', () => {
    expect(mapPollVoteHashes(poll.options, 2, [pollOptionHash('Morning'), pollOptionHash('Never offered')]))
      .toEqual({ ok: false, reason: 'unknown_option' });
  });

  test('more selections than selectableCount rejects the vote', () => {
    expect(mapPollVoteHashes(poll.options, 1, [pollOptionHash('Morning'), pollOptionHash('Evening')]))
      .toEqual({ ok: false, reason: 'too_many_selections' });
  });

  test('malformed hashes reject the vote', () => {
    expect(mapPollVoteHashes(poll.options, 1, [new Uint8Array([1, 2, 3])]))
      .toEqual({ ok: false, reason: 'malformed_hash' });
    expect(mapPollVoteHashes(poll.options, 1, ['not-hex']))
      .toEqual({ ok: false, reason: 'malformed_hash' });
  });
});

describe('poll rendering', () => {
  test('summary lists the question and numbered options', () => {
    expect(renderPollSummary(poll)).toBe('📊 Which slot works?\n1. Morning\n2. Evening\n3. Weekend');
  });

  test('snapshot drops voter identities and secrets', () => {
    const results: PollResults = {
      pollMessageId: 'wamid.poll', chatId: '201@s.whatsapp.net', question: 'Q?',
      options: [{ index: 0, name: 'A', votes: 1, voters: ['201@s.whatsapp.net'] }, { index: 1, name: 'B', votes: 0, voters: [] }],
      selectableCount: 1, state: 'open', totalVoters: 1, createdAt: 1000, undecryptableVotes: 0, invalidVotes: 0,
    };
    const snapshot = toPollSnapshot(results);
    expect(snapshot.tallies).toEqual([{ index: 0, name: 'A', votes: 1 }, { index: 1, name: 'B', votes: 0 }]);
    expect(JSON.stringify(snapshot)).not.toContain('201@s.whatsapp.net');
  });
});
