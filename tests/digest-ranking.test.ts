import { describe, expect, it, test } from 'bun:test';
import { digestReason, rankDigestItems } from '../src/domain/digest-ranking';

// #307: what needs the CEO first, then what is late or nearly late, then the rest.

const NOW = new Date(2026, 11, 16, 10, 0, 0).getTime();
const HOUR = 3_600_000;
const task = (id: string, overrides: Partial<{ state: string; etaAt: number | null; updatedAt: number }> = {}) => ({
  id,
  state: 'active',
  etaAt: null as number | null,
  updatedAt: NOW - 5 * HOUR,
  ...overrides
});

describe('which band a task falls in (#307)', () => {
  it('puts a state that waits on the CEO in the decision band', () => {
    for (const state of ['escalated', 'blocked', 'sick_snoozed']) {
      expect(digestReason(task('t', { state }), NOW)).toBe('decision_needed');
    }
  });

  it('separates a passed promise from one due soon', () => {
    expect(digestReason(task('t', { etaAt: NOW - HOUR }), NOW)).toBe('overdue');
    expect(digestReason(task('t', { etaAt: NOW + 2 * HOUR }), NOW)).toBe('due_soon');
    expect(digestReason(task('t', { etaAt: NOW + 48 * HOUR }), NOW)).toBe('waiting');
  });

  it('treats a task with no agreed time as waiting', () => {
    expect(digestReason(task('t'), NOW)).toBe('waiting');
  });

  it('lets the caller widen what counts as due soon', () => {
    expect(digestReason(task('t', { etaAt: NOW + 48 * HOUR }), NOW, 72 * HOUR)).toBe('due_soon');
  });
});

describe('the order of the digest (#307)', () => {
  it('shows what needs the CEO before anything merely late', () => {
    const ranked = rankDigestItems([
      task('late', { etaAt: NOW - 3 * HOUR }),
      task('decision', { state: 'escalated' }),
      task('plain')
    ], { now: NOW });
    expect(ranked.map((entry) => entry.task.id)).toEqual(['decision', 'late', 'plain']);
    expect(ranked.map((entry) => entry.reason)).toEqual(['decision_needed', 'overdue', 'waiting']);
  });

  it('shows the nearest promised time first inside a band', () => {
    const ranked = rankDigestItems([
      task('later', { etaAt: NOW + 6 * HOUR }),
      task('sooner', { etaAt: NOW + HOUR })
    ], { now: NOW });
    expect(ranked.map((entry) => entry.task.id)).toEqual(['sooner', 'later']);
  });

  it('shows the task untouched longest first when nothing else separates them', () => {
    const ranked = rankDigestItems([
      task('fresh', { updatedAt: NOW - HOUR }),
      task('stale', { updatedAt: NOW - 30 * HOUR })
    ], { now: NOW });
    expect(ranked.map((entry) => entry.task.id)).toEqual(['stale', 'fresh']);
  });

  it('keeps the arriving order for rows that tie on everything', () => {
    const ranked = rankDigestItems([task('first'), task('second')], { now: NOW });
    expect(ranked.map((entry) => entry.task.id)).toEqual(['first', 'second']);
  });

  it('puts a late task ahead of one with no agreed time', () => {
    const ranked = rankDigestItems([task('none'), task('late', { etaAt: NOW - HOUR })], { now: NOW });
    expect(ranked.map((entry) => entry.task.id)).toEqual(['late', 'none']);
  });

  it('returns an empty list for an empty digest', () => {
    expect(rankDigestItems([], { now: NOW })).toEqual([]);
  });
});

/** #307: a thread as the ranking sees it, with the priority it serves. */
function row(id: string, extra: { priorityRank?: number | null; etaAt?: number | null } = {}) {
  return { id, state: 'pending', etaAt: extra.etaAt ?? null, updatedAt: 1_000, ...extra };
}

describe('#307 the owner priorities rank work inside a band', () => {
  test('tagged work comes before untagged work in the same band', () => {
    const ranked = rankDigestItems([row('untagged'), row('tagged', { priorityRank: 1 })], { now: 5_000 });
    expect(ranked.map((entry) => entry.task.id)).toEqual(['tagged', 'untagged']);
  });

  test('the better rank comes first, and the promised time only breaks a tie', () => {
    const sameBand = rankDigestItems([
      row('second', { priorityRank: 2 }),
      row('first', { priorityRank: 1 }),
    ], { now: 5_000 });
    expect(sameBand.map((entry) => entry.task.id)).toEqual(['first', 'second']);
    const tied = rankDigestItems([
      row('later', { priorityRank: 1, etaAt: 9_000 }),
      row('sooner', { priorityRank: 1, etaAt: 6_000 }),
    ], { now: 5_000 });
    expect(tied.map((entry) => entry.task.id)).toEqual(['sooner', 'later']);
  });

  test('a decision still outranks the best priority', () => {
    const ranked = rankDigestItems([
      row('priority-one', { priorityRank: 1 }),
      { id: 'decision', state: 'blocked', etaAt: null, updatedAt: 9_000, priorityRank: null },
    ], { now: 5_000 });
    expect(ranked.map((entry) => entry.task.id)).toEqual(['decision', 'priority-one']);
  });

  test('an untagged task with a nearer promise still comes after a tagged one', () => {
    const ranked = rankDigestItems([
      row('untagged-soon', { etaAt: 6_000 }),
      row('tagged-later', { priorityRank: 3, etaAt: 8_000 }),
    ], { now: 5_000 });
    expect(ranked.map((entry) => entry.task.id)).toEqual(['tagged-later', 'untagged-soon']);
  });
});
