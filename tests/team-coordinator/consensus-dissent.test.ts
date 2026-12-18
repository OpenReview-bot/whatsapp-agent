import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { summarizeConsensus } from '../../src/agent/team-coordinator/executive/consensus-summary';
import { TeamConsensusEngine } from '../../src/agent/team-coordinator/executive/team-consensus-engine';

// #296: a win that squeaked past quorum with the heaviest voters against it used to look exactly like
// a unanimous decision. The summary is pure, and the engine's status is driven by it.

const vote = (voterChatId: string, optionKey: string, weight: number, reason: string | null = null) => ({ voterChatId, optionKey, weight, reason });

describe('what the votes say (#296)', () => {
  test('a unanimous vote is strong consensus with no dissent', () => {
    const summary = summarizeConsensus({
      votes: [vote('a', 'ship', 1), vote('b', 'ship', 1)],
      eligibleVoters: ['a', 'b'],
      quorumRatio: 0.6
    });
    expect(summary.winner).toBe('ship');
    expect(summary.dissentRatio).toBe(0);
    expect(summary.hasReasonedDissent).toBe(false);
    expect(summary.weakConsensus).toBe(false);
  });

  test('a thin win is weak consensus even when nobody explains themselves', () => {
    const summary = summarizeConsensus({
      votes: [vote('a', 'ship', 1), vote('b', 'ship', 1), vote('c', 'wait', 1)],
      eligibleVoters: ['a', 'b', 'c'],
      quorumRatio: 0.6
    });
    expect(summary.winner).toBe('ship');
    expect(summary.dissentRatio).toBeCloseTo(1 / 3, 5);
    expect(summary.weakConsensus).toBe(true);
  });

  test('one reasoned objection is weak consensus even when the weight is small', () => {
    const summary = summarizeConsensus({
      votes: [vote('a', 'ship', 5), vote('b', 'ship', 5), vote('c', 'wait', 1, 'the vendor has not signed')],
      eligibleVoters: ['a', 'b', 'c'],
      weights: { a: 5, b: 5, c: 1 },
      quorumRatio: 0.6
    });
    expect(summary.dissentRatio).toBeLessThan(1 / 3);
    expect(summary.hasReasonedDissent).toBe(true);
    expect(summary.weakConsensus).toBe(true);
  });

  test('no quorum means no winner, and dissent is not counted against nobody', () => {
    const summary = summarizeConsensus({
      votes: [vote('a', 'ship', 1, 'go'), vote('b', 'wait', 1, 'hold')],
      eligibleVoters: ['a', 'b', 'c'],
      quorumRatio: 0.6
    });
    expect(summary.winner).toBeNull();
    expect(summary.dissentRatio).toBe(0);
    expect(summary.hasReasonedDissent).toBe(false);
    expect(summary.weakConsensus).toBe(false);
  });

  test('reasons from voters who backed the winner are not dissent', () => {
    const summary = summarizeConsensus({
      votes: [vote('a', 'ship', 1, 'we agreed this last week'), vote('b', 'ship', 1)],
      eligibleVoters: ['a', 'b'],
      quorumRatio: 0.6
    });
    expect(summary.hasReasonedDissent).toBe(false);
    expect(summary.weakConsensus).toBe(false);
  });

  test('counts weight the way the proposal does, and the caller can move the threshold', () => {
    const votes = [vote('a', 'ship', 1), vote('b', 'ship', 1), vote('c', 'wait', 1)];
    const lenient = summarizeConsensus({ votes, eligibleVoters: ['a', 'b', 'c'], quorumRatio: 0.6, dissentThreshold: 0.5 });
    expect(lenient.dissentRatio).toBeCloseTo(1 / 3, 5);
    expect(lenient.weakConsensus).toBe(false);
  });
});

function engine() {
  const dir = mkdtempSync(join(tmpdir(), 'consensus-'));
  const store = new TeamConsensusEngine({ dbPath: join(dir, 'consensus.sqlite') });
  return { store, cleanup: () => { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

describe('the engine reports the dissent it found (#296)', () => {
  test('marks a three-of-four win without exposing the objection text', () => {
    const { store, cleanup } = engine();
    try {
      const proposal = store.proposeDecision({
        topic: 'Launch date',
        options: [{ key: 'ship', label: 'Ship now' }, { key: 'wait', label: 'Wait a week' }],
        eligibleVoters: ['a', 'b', 'c', 'd'],
        quorumRatio: 0.6
      });
      store.castVote({ proposalId: proposal.id, voterChatId: 'b', optionKey: 'ship', reason: 'ready' });
      store.castVote({ proposalId: proposal.id, voterChatId: 'c', optionKey: 'ship' });
      store.castVote({ proposalId: proposal.id, voterChatId: 'd', optionKey: 'ship' });
      const result = store.castVote({ proposalId: proposal.id, voterChatId: 'a', optionKey: 'wait', reason: 'the vendor has not signed' });

      expect(result.proposal.status).toBe('consensus_reached');
      expect(result.proposal.winningOption).toBe('ship');
      expect(result.dissent.weak).toBe(true);
      expect(result.dissent).toEqual({ weak: true, ratio: 0.25 });
      expect(JSON.stringify(result)).not.toContain('the vendor has not signed');
    } finally {
      cleanup();
    }
  });

  test('leaves a unanimous decision as plain consensus', () => {
    const { store, cleanup } = engine();
    try {
      const proposal = store.proposeDecision({
        topic: 'Launch date',
        options: [{ key: 'ship', label: 'Ship now' }, { key: 'wait', label: 'Wait a week' }],
        eligibleVoters: ['a', 'b'],
        quorumRatio: 0.6
      });
      store.castVote({ proposalId: proposal.id, voterChatId: 'a', optionKey: 'ship' });
      const result = store.castVote({ proposalId: proposal.id, voterChatId: 'b', optionKey: 'ship' });
      expect(result.proposal.status).toBe('consensus_reached');
      expect(result.dissent.weak).toBe(false);
      expect(result.dissent).toEqual({ weak: false, ratio: 0 });
    } finally {
      cleanup();
    }
  });

  test('does not declare either side the winner of a 50/50 vote', () => {
    const { store, cleanup } = engine();
    try {
      const proposal = store.proposeDecision({
        topic: 'Launch date',
        options: [{ key: 'ship', label: 'Ship now' }, { key: 'wait', label: 'Wait a week' }],
        eligibleVoters: ['a', 'b'], quorumRatio: 0.5
      });
      const first = store.castVote({ proposalId: proposal.id, voterChatId: 'a', optionKey: 'ship' });
      expect(first.proposal.status).toBe('open');
      const result = store.castVote({ proposalId: proposal.id, voterChatId: 'b', optionKey: 'wait' });
      expect(result.proposal.status).toBe('escalated_to_ceo');
      expect(result.proposal.winningOption).toBeNull();
    } finally {
      cleanup();
    }
  });

  test('does not let a revision change a settled vote or refresh its decision time', () => {
    const { store, cleanup } = engine();
    try {
      const proposal = store.proposeDecision({
        topic: 'Launch date', now: 1,
        options: [{ key: 'ship', label: 'Ship now' }, { key: 'wait', label: 'Wait a week' }],
        eligibleVoters: ['a', 'b', 'c']
      });
      store.castVote({ proposalId: proposal.id, voterChatId: 'a', optionKey: 'ship', now: 2 });
      const closingVote = { proposalId: proposal.id, voterChatId: 'b', optionKey: 'ship', now: 3 };
      expect(store.castVote(closingVote).proposal.status).toBe('consensus_reached');
      expect(store.castVote({ ...closingVote, now: 4 }).proposal.updatedAt).toBe(3);
      expect(() => store.castVote({ ...closingVote, optionKey: 'wait', now: 5 })).toThrow('settled');
      const late = store.castVote({ proposalId: proposal.id, voterChatId: 'c', optionKey: 'wait', now: 6 });
      expect(late.proposal.winningOption).toBe('ship');
      expect(late.proposal.updatedAt).toBe(3);
      expect(late.dissent.weak).toBe(true);
      expect(late.dissent.ratio).toBeCloseTo(1 / 3);
    } finally {
      cleanup();
    }
  });

  test('rejects duplicate participants and nonpositive proposal weights', () => {
    const { store, cleanup } = engine();
    try {
      const options = [{ key: 'ship', label: 'Ship now' }, { key: 'wait', label: 'Wait a week' }];
      expect(() => store.proposeDecision({ topic: 'Plan', options, eligibleVoters: ['a', 'a'] }))
        .toThrow('distinct');
      expect(() => store.proposeDecision({ topic: 'Plan', options, eligibleVoters: ['a'], weights: { a: 0 } }))
        .toThrow('positive finite');
    } finally {
      cleanup();
    }
  });

  test('still escalates when everyone voted and nobody crossed the quorum', () => {
    const { store, cleanup } = engine();
    try {
      const proposal = store.proposeDecision({
        topic: 'Launch date',
        options: [{ key: 'ship', label: 'Ship now' }, { key: 'wait', label: 'Wait a week' }],
        eligibleVoters: ['a', 'b', 'c'],
        quorumRatio: 0.9
      });
      store.castVote({ proposalId: proposal.id, voterChatId: 'a', optionKey: 'ship' });
      store.castVote({ proposalId: proposal.id, voterChatId: 'b', optionKey: 'wait', reason: 'not ready' });
      const result = store.castVote({ proposalId: proposal.id, voterChatId: 'c', optionKey: 'wait', reason: 'not ready' });
      expect(result.proposal.status).toBe('escalated_to_ceo');
      expect(result.proposal.winningOption).toBeNull();
    } finally {
      cleanup();
    }
  });
});
