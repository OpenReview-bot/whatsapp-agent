import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TeamConsensusEngine, type ConsensusCeoNotice } from '../src/agent/team-coordinator/executive/team-consensus-engine';
import { buildConsensusBrief } from '../src/agent/team-coordinator/executive/consensus-brief';
import { parseMediationBrief } from '../src/agent/team-coordinator/executive/mediation-brief';
import type { CatalogEmission } from '../src/domain/event-catalog';

const T0 = 1_700_000_000_000;
const HOUR = 3_600_000;

function harness(extra: ConstructorParameters<typeof TeamConsensusEngine>[0] = {}) {
  const notices: ConsensusCeoNotice[] = [];
  const catalog: CatalogEmission[] = [];
  const engine = new TeamConsensusEngine({
    dbPath: ':memory:',
    notifyCeo: async (notice) => { notices.push(notice); },
    emitCatalog: (emission) => { catalog.push(emission); },
    now: () => T0,
    ...extra,
  });
  return { engine, notices, catalog };
}

const splitProposal = (engine: TeamConsensusEngine) => engine.proposeDecision({
  topic: 'Ship Friday or Monday?',
  options: [{ key: 'fri', label: 'Ship Friday' }, { key: 'mon', label: 'Ship Monday' }],
  eligibleVoters: ['a@x', 'b@x', 'c@x', 'd@x'],
  weights: { 'a@x': 2, 'b@x': 2, 'c@x': 1, 'd@x': 1 },
  quorumRatio: 0.6,
  now: T0,
});

describe('#296 consensus escalation remainder', () => {
  test('AC1: a no-quorum split persists a mediation brief and sends exactly one CEO notice', async () => {
    const { engine, notices, catalog } = harness();
    const proposal = splitProposal(engine);
    engine.castVote({ proposalId: proposal.id, voterChatId: 'a@x', optionKey: 'fri', reason: 'Client demo is Friday', now: T0 });
    engine.castVote({ proposalId: proposal.id, voterChatId: 'b@x', optionKey: 'mon', reason: 'QA needs the weekend', now: T0 });
    engine.castVote({ proposalId: proposal.id, voterChatId: 'c@x', optionKey: 'fri', reason: 'Demo matters most', now: T0 });
    const last = engine.castVote({ proposalId: proposal.id, voterChatId: 'd@x', optionKey: 'mon', reason: 'Untested payment path', now: T0 });

    expect(last.proposal.status).toBe('escalated_to_ceo');
    expect(last.ceoNoticePending).toBe(true);
    expect(last.hasBrief).toBe(true);
    const brief = engine.getProposal(proposal.id)?.brief ?? null;
    expect(brief).not.toBeNull();
    expect(brief?.agreements.length).toBeGreaterThan(0);
    expect(brief?.coreDisagreement.length).toBeGreaterThan(0);
    expect(brief?.middleOption).not.toBeNull();
    expect(parseMediationBrief(brief)).not.toBeNull();

    expect(await engine.flushCeoNotices()).toBe(1);
    expect(notices).toHaveLength(1);
    expect(notices[0]?.kind).toBe('escalation');
    expect(notices[0]?.text).toContain('Ship Friday or Monday?');
    expect(notices[0]?.text).toContain(brief?.coreDisagreement ?? '∅');
    // Exactly once: a second flush sends nothing new.
    expect(await engine.flushCeoNotices()).toBe(0);
    expect(notices).toHaveLength(1);
    expect(catalog.some((e) => e.event === 'team.consensus_escalated')).toBe(true);
    engine.close();
  });

  test('AC2: a win over the top-weight dissenter with a blocker is consensus_reached_with_dissent', async () => {
    const { engine, notices, catalog } = harness();
    const proposal = engine.proposeDecision({
      topic: 'Launch pricing?',
      options: [{ key: 'keep', label: 'Keep price' }, { key: 'cut', label: 'Cut 10%' }],
      eligibleVoters: ['lead@x', 'a@x', 'b@x', 'c@x'],
      weights: { 'lead@x': 3, 'a@x': 2, 'b@x': 2, 'c@x': 2 },
      quorumRatio: 0.6,
      now: T0,
    });
    engine.castVote({ proposalId: proposal.id, voterChatId: 'a@x', optionKey: 'keep', now: T0 });
    engine.castVote({ proposalId: proposal.id, voterChatId: 'b@x', optionKey: 'keep', now: T0 });
    engine.castVote({ proposalId: proposal.id, voterChatId: 'c@x', optionKey: 'keep', now: T0 });
    const last = engine.castVote({
      proposalId: proposal.id, voterChatId: 'lead@x', optionKey: 'cut',
      reason: 'Blocker: margin goes negative below cost', now: T0,
    });

    expect(last.proposal.status).toBe('consensus_reached_with_dissent');
    expect(last.proposal.winningOption).toBe('keep');
    expect(last.proposal.dissentRatio).toBeCloseTo(3 / 9, 5);
    expect(last.hasDissentBlocker).toBe(true);
    expect(engine.getProposal(proposal.id)?.dissentBlocker).toContain('margin goes negative');
    expect(last.dissent.weak).toBe(true);

    expect(await engine.flushCeoNotices()).toBe(1);
    expect(notices[0]?.kind).toBe('dissent');
    expect(notices[0]?.text).toContain('margin goes negative');
    expect(catalog.some((e) => e.event === 'team.consensus_dissent')).toBe(true);
    engine.close();
  });

  test('an equal-weight objection stays a weak plain consensus, not a named dissent', async () => {
    const { engine, notices } = harness();
    const proposal = engine.proposeDecision({
      topic: 'Launch date?',
      options: [{ key: 'ship', label: 'Ship now' }, { key: 'wait', label: 'Wait a week' }],
      eligibleVoters: ['a@x', 'b@x', 'c@x', 'd@x'],
      quorumRatio: 0.6,
      now: T0,
    });
    engine.castVote({ proposalId: proposal.id, voterChatId: 'b@x', optionKey: 'ship', now: T0 });
    engine.castVote({ proposalId: proposal.id, voterChatId: 'c@x', optionKey: 'ship', now: T0 });
    engine.castVote({ proposalId: proposal.id, voterChatId: 'd@x', optionKey: 'ship', now: T0 });
    const last = engine.castVote({ proposalId: proposal.id, voterChatId: 'a@x', optionKey: 'wait', reason: 'Vendor has not signed', now: T0 });
    expect(last.proposal.status).toBe('consensus_reached');
    expect(last.dissent.weak).toBe(true);
    expect(last.hasDissentBlocker).toBe(false);
    expect(await engine.flushCeoNotices()).toBe(0);
    expect(notices).toHaveLength(0);
    engine.close();
  });

  test('a unanimous win stays plain consensus_reached with no CEO notice', async () => {
    const { engine, notices } = harness();
    const proposal = splitProposal(engine);
    engine.castVote({ proposalId: proposal.id, voterChatId: 'a@x', optionKey: 'fri', now: T0 });
    const res = engine.castVote({ proposalId: proposal.id, voterChatId: 'b@x', optionKey: 'fri', now: T0 });
    expect(res.proposal.status).toBe('consensus_reached');
    expect(res.ceoNoticePending).toBe(false);
    expect(await engine.flushCeoNotices()).toBe(0);
    expect(notices).toHaveLength(0);
    engine.close();
  });

  test('AC3: the deadline ladder reminds once, escalates once with a brief, then parks safely', async () => {
    const { engine, notices, catalog } = harness();
    const deadlineAt = T0 + 8 * HOUR;
    const proposal = engine.proposeDecision({
      topic: 'Vendor choice?',
      options: [{ key: 'x', label: 'Vendor X' }, { key: 'y', label: 'Vendor Y' }],
      eligibleVoters: ['a@x', 'b@x'],
      deadlineAt,
      now: T0,
    });
    expect(proposal.deadlineAt).toBe(deadlineAt);
    engine.castVote({ proposalId: proposal.id, voterChatId: 'a@x', optionKey: 'x', reason: 'Cheaper support', now: T0 });

    // Before the reminder window: nothing happens.
    expect(await engine.sweepDeadlines(T0 + HOUR)).toEqual({ reminded: 0, escalated: 0, parked: 0 });
    // Inside the reminder window (last hour): one reminder, proposal still open.
    expect(await engine.sweepDeadlines(deadlineAt - 30 * 60_000)).toEqual({ reminded: 1, escalated: 0, parked: 0 });
    expect(engine.getProposal(proposal.id)?.status).toBe('open');
    expect(engine.getProposal(proposal.id)?.deadlineStage).toBe('reminded');
    // No duplicate reminder.
    expect(await engine.sweepDeadlines(deadlineAt - 20 * 60_000)).toEqual({ reminded: 0, escalated: 0, parked: 0 });
    // At the deadline: escalate once, with a brief built from the cast votes.
    expect(await engine.sweepDeadlines(deadlineAt)).toEqual({ reminded: 0, escalated: 1, parked: 0 });
    const escalated = engine.getProposal(proposal.id);
    expect(escalated?.status).toBe('escalated_to_ceo');
    expect(escalated?.brief).not.toBeNull();
    expect(escalated?.deadlineStage).toBe('escalated');
    expect(await engine.sweepDeadlines(deadlineAt + HOUR)).toEqual({ reminded: 0, escalated: 0, parked: 0 });
    // 24h after escalation with no CEO decision: safe parked state, never a silent expiry.
    expect(await engine.sweepDeadlines(deadlineAt + 25 * HOUR)).toEqual({ reminded: 0, escalated: 0, parked: 1 });
    expect(engine.getProposal(proposal.id)?.status).toBe('parked');
    expect(() => engine.castVote({ proposalId: proposal.id, voterChatId: 'b@x', optionKey: 'y', now: deadlineAt + 26 * HOUR })).toThrow();

    expect(notices.map((n) => n.kind)).toEqual(['deadline_reminder', 'deadline_escalation', 'parked']);
    expect(catalog.filter((e) => e.event === 'team.consensus_deadline').map((e) => e.data.stage))
      .toEqual(['reminded', 'escalated', 'parked']);
    engine.close();
  });

  test('a deadline proposal that reaches consensus first never escalates', async () => {
    const { engine, notices } = harness();
    const proposal = engine.proposeDecision({
      topic: 'Settled in time?',
      options: [{ key: 'x', label: 'X' }, { key: 'y', label: 'Y' }],
      eligibleVoters: ['a@x', 'b@x'],
      deadlineAt: T0 + HOUR,
      now: T0,
    });
    engine.castVote({ proposalId: proposal.id, voterChatId: 'a@x', optionKey: 'x', now: T0 });
    engine.castVote({ proposalId: proposal.id, voterChatId: 'b@x', optionKey: 'x', now: T0 });
    expect(await engine.sweepDeadlines(T0 + 2 * HOUR)).toEqual({ reminded: 0, escalated: 0, parked: 0 });
    expect(notices).toHaveLength(0);
    engine.close();
  });

  test('summarizeVotes builds a validator-clean brief from reasons alone', () => {
    const brief = buildConsensusBrief({
      topic: 'Ship Friday or Monday?',
      options: [{ key: 'fri', label: 'Ship Friday' }, { key: 'mon', label: 'Ship Monday' }],
      votes: [
        { voterChatId: 'a@x', optionKey: 'fri', weight: 2, reason: 'Client demo is Friday' },
        { voterChatId: 'b@x', optionKey: 'mon', weight: 2, reason: 'QA needs the weekend' },
      ],
      eligibleVoters: ['a@x', 'b@x', 'c@x'],
      winner: null,
      deadlineAt: T0 + HOUR,
    });
    expect(parseMediationBrief(brief)).not.toBeNull();
    expect(brief.coreDisagreement).toContain('QA needs the weekend');
    expect(brief.middleOption?.owner).toBe('CEO');
  });

  test('an invalid model brief falls back to the deterministic brief at delivery', async () => {
    const { engine, notices } = harness({ summarizeBrief: async () => ({ nonsense: true }) });
    const proposal = splitProposal(engine);
    engine.castVote({ proposalId: proposal.id, voterChatId: 'a@x', optionKey: 'fri', reason: 'Demo Friday', now: T0 });
    engine.castVote({ proposalId: proposal.id, voterChatId: 'b@x', optionKey: 'mon', reason: 'QA weekend', now: T0 });
    engine.castVote({ proposalId: proposal.id, voterChatId: 'c@x', optionKey: 'fri', now: T0 });
    engine.castVote({ proposalId: proposal.id, voterChatId: 'd@x', optionKey: 'mon', now: T0 });
    expect(await engine.flushCeoNotices()).toBe(1);
    expect(notices[0]?.text).toContain('QA weekend');
    engine.close();
  });

  test('vote reasons and brief text stay out of the castVote outcome (MCP privacy boundary)', () => {
    const { engine } = harness();
    const proposal = splitProposal(engine);
    engine.castVote({ proposalId: proposal.id, voterChatId: 'a@x', optionKey: 'fri', reason: 'Secret client name Acme', now: T0 });
    engine.castVote({ proposalId: proposal.id, voterChatId: 'b@x', optionKey: 'mon', reason: 'Internal margin worry', now: T0 });
    engine.castVote({ proposalId: proposal.id, voterChatId: 'c@x', optionKey: 'fri', now: T0 });
    const last = engine.castVote({ proposalId: proposal.id, voterChatId: 'd@x', optionKey: 'mon', now: T0 });
    const outcome = JSON.stringify(last);
    expect(outcome).not.toContain('Acme');
    expect(outcome).not.toContain('margin worry');
    expect(last.hasBrief).toBe(true);
    expect(engine.getProposal(proposal.id)?.brief).not.toBeNull();
    engine.close();
  });

  test('migration v2 upgrades a v1 database in place and keeps old proposals readable', () => {
    const dir = mkdtempSync(join(tmpdir(), 'consensus-mig-'));
    const dbPath = join(dir, 'consensus.db');
    const legacy = new Database(dbPath);
    legacy.run(`CREATE TABLE team_consensus_proposals (
      id TEXT PRIMARY KEY, topic TEXT NOT NULL, options_json TEXT NOT NULL, voters_json TEXT NOT NULL,
      weights_json TEXT NOT NULL, quorum_ratio REAL NOT NULL, status TEXT NOT NULL, winning_option TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`);
    legacy.run(`CREATE TABLE team_consensus_votes (
      proposal_id TEXT NOT NULL, voter_chat_id TEXT NOT NULL, option_key TEXT NOT NULL, weight REAL NOT NULL,
      reason TEXT, voted_at INTEGER NOT NULL, PRIMARY KEY (proposal_id, voter_chat_id))`);
    legacy.run(`INSERT INTO team_consensus_proposals VALUES ('prop-old','Old topic','[{"key":"a","label":"A"},{"key":"b","label":"B"}]','["a@x"]','{}',0.6,'open',NULL,1,1)`);
    legacy.close();

    const engine = new TeamConsensusEngine({ dbPath });
    const old = engine.getProposal('prop-old');
    expect(old?.topic).toBe('Old topic');
    expect(old?.deadlineAt).toBeNull();
    expect(old?.brief).toBeNull();
    expect(old?.deadlineStage).toBe('none');
    engine.close();
  });
});
