import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { isRecord } from '../../../domain/sqlite-values';
import type { TaskClaimRecord } from '../../task-switch-engine';
import type { CeoFollowUpThread, TeamRosterMember } from './ceo-settings';
import { migrateOwnedDatabase } from '../../../persistence/sqlite/migrations';
import { openDatabase } from '../../../persistence/sqlite/datastore';
import { dataFilePath } from '../../../persistence/sqlite/data-files';
import { summarizeConsensus } from './consensus-summary';
import { buildConsensusBrief, renderConsensusNotice, type ConsensusNoticeKind } from './consensus-brief';
import { parseMediationBrief, type MediationBrief } from './mediation-brief';
import { mapConsensusDeadline, mapConsensusDissent, mapConsensusEscalated, type CatalogEmission } from '../../../domain/event-catalog';
import { describeErrorDetail, logEvent } from '../../../observability/safe-log';

export type ProposalStatus = 'open' | 'consensus_reached' | 'consensus_reached_with_dissent' | 'escalated_to_ceo' | 'parked';

export type DeadlineStage = 'none' | 'reminded' | 'escalated' | 'parked';

/** #296: one CEO notice, delivered through the executive send path with a stable logical ID. */
export interface ConsensusCeoNotice {
  kind: ConsensusNoticeKind;
  proposalId: string;
  text: string;
  logicalId: string;
}

export interface TeamConsensusEngineDeps {
  dbPath?: string;
  /** Delivers a CEO notice; a rejection leaves the notice pending for the next flush (never a silent drop). */
  notifyCeo?: (notice: ConsensusCeoNotice) => Promise<void>;
  emitCatalog?: (emission: CatalogEmission) => void;
  /** Optional model summarizer; its output must pass the #295 brief validator or the deterministic brief stands. */
  summarizeBrief?: (input: { topic: string; brief: MediationBrief }) => Promise<unknown>;
  now?: () => number;
  /** How long an escalated proposal waits for the CEO before it parks safely. Defaults to 24h. */
  parkAfterMs?: number;
}

const DEFAULT_PARK_AFTER_MS = 24 * 3_600_000;
const REMINDER_LEAD_CAP_MS = 3_600_000;
const REMINDER_LEAD_FLOOR_MS = 5 * 60_000;

export interface ConsensusOption {
  key: string;
  label: string;
}

export interface ConsensusProposal {
  id: string;
  topic: string;
  options: ConsensusOption[];
  eligibleVoters: string[];
  weights: Record<string, number>;
  quorumRatio: number;
  status: ProposalStatus;
  winningOption: string | null;
  createdAt: number;
  updatedAt: number;
  /** #296: open proposals past this instant escalate with a brief instead of expiring silently. */
  deadlineAt: number | null;
  /** Weight against the winner as a share of cast weight, persisted at settle time. */
  dissentRatio: number | null;
  /** The heaviest dissenter's stated blocker when the win is `consensus_reached_with_dissent`. */
  dissentBlocker: string | null;
  /** The mediation brief built from vote reasons at escalation or dissent. */
  brief: MediationBrief | null;
  deadlineStage: DeadlineStage;
}

export interface ConsensusVote {
  proposalId: string;
  voterChatId: string;
  optionKey: string;
  weight: number;
  reason: string | null;
  votedAt: number;
}

export interface DeadlockReport {
  id: string;
  kind: 'circular_wait' | 'overload_bottleneck';
  involvedChatIds: string[];
  summary: string;
  options: Array<{ key: 'A' | 'B'; label: string }>;
}

interface ProposalRow {
  id: string;
  topic: string;
  options_json: string;
  voters_json: string;
  weights_json: string;
  quorum_ratio: number;
  status: ProposalStatus;
  winning_option: string | null;
  created_at: number;
  updated_at: number;
  deadline_at: number | null;
  dissent_ratio: number | null;
  dissent_blocker: string | null;
  brief_json: string | null;
  deadline_stage: DeadlineStage;
  escalated_at: number | null;
  notice_pending: ConsensusNoticeKind | null;
}

interface CastVoteInput {
  proposalId: string;
  voterChatId: string;
  optionKey: string;
  reason?: string;
  now?: number;
}

interface CastVoteResult {
  proposal: ConsensusProposal;
  tally: Record<string, number>;
  totalWeight: number;
  dissent: { ratio: number; weak: boolean };
  /** True when a CEO notice was recorded and awaits delivery via flushCeoNotices. */
  ceoNoticePending: boolean;
  /** The brief/blocker text stays on the proposal record; the outcome carries only these flags. */
  hasBrief: boolean;
  hasDissentBlocker: boolean;
}

interface VoteRow {
  proposal_id: string;
  voter_chat_id: string;
  option_key: string;
  weight: number;
  reason: string | null;
  voted_at: number;
}

function parseOptions(raw: string): ConsensusOption[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: ConsensusOption[] = [];
    for (const item of parsed) {
      if (isRecord(item) && typeof item.key === 'string' && typeof item.label === 'string') {
        out.push({ key: item.key, label: item.label });
      }
    }
    return out;
  } catch {
    return [];
  }
}

function parseVoters(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

function parseWeights(raw: string): Record<string, number> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function parseBrief(raw: string | null): MediationBrief | null {
  if (!raw) return null;
  try {
    return parseMediationBrief(JSON.parse(raw));
  } catch {
    return null;
  }
}

function toProposal(row: ProposalRow): ConsensusProposal {
  return {
    id: row.id,
    topic: row.topic,
    options: parseOptions(row.options_json),
    eligibleVoters: parseVoters(row.voters_json),
    weights: parseWeights(row.weights_json),
    quorumRatio: row.quorum_ratio,
    status: row.status,
    winningOption: row.winning_option,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deadlineAt: row.deadline_at ?? null,
    dissentRatio: row.dissent_ratio ?? null,
    dissentBlocker: row.dissent_blocker ?? null,
    brief: parseBrief(row.brief_json ?? null),
    deadlineStage: row.deadline_stage ?? 'none',
  };
}

/**
 * The shape tool surfaces (MCP, harness) may return: tallies and flags only. Vote reasons, the
 * brief built from them, and the blocker text stay inside the CEO notice (the #522/#535 boundary).
 */
export function publicConsensusProposal(proposal: ConsensusProposal): Record<string, unknown> {
  const { brief, dissentBlocker, ...rest } = proposal;
  return { ...rest, hasBrief: brief !== null, hasDissentBlocker: dissentBlocker !== null };
}

export function publicCastVoteResult(result: CastVoteResult): Record<string, unknown> {
  return {
    proposal: publicConsensusProposal(result.proposal),
    tally: result.tally,
    totalWeight: result.totalWeight,
    dissent: result.dissent,
    ceoNoticePending: result.ceoNoticePending,
    hasBrief: result.hasBrief,
    hasDissentBlocker: result.hasDissentBlocker,
  };
}

/**
 * TeamConsensusEngine (Ruflo ConsensusEngine inspired)
 * Enables weighted/quorum team polls and detects circular waiting or overload deadlocks.
 */
export class TeamConsensusEngine {
  private readonly db: Database;
  private readonly deps: TeamConsensusEngineDeps;

  constructor(deps: TeamConsensusEngineDeps = {}) {
    this.deps = deps;
    const dbPath = deps.dbPath ?? dataFilePath('teamConsensus');
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = openDatabase(dbPath);
    migrateOwnedDatabase(this.db, 'executive.consensus', [{ version: 1, name: 'baseline', up: (db) => {
      db.run(`
        CREATE TABLE IF NOT EXISTS team_consensus_proposals (
          id TEXT PRIMARY KEY,
          topic TEXT NOT NULL,
          options_json TEXT NOT NULL,
          voters_json TEXT NOT NULL,
          weights_json TEXT NOT NULL,
          quorum_ratio REAL NOT NULL,
          status TEXT NOT NULL,
          winning_option TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )
      `);
      db.run(`
        CREATE TABLE IF NOT EXISTS team_consensus_votes (
          proposal_id TEXT NOT NULL,
          voter_chat_id TEXT NOT NULL,
          option_key TEXT NOT NULL,
          weight REAL NOT NULL,
          reason TEXT,
          voted_at INTEGER NOT NULL,
          PRIMARY KEY (proposal_id, voter_chat_id)
        )
      `);
    } }, { version: 2, name: 'consensus_escalation', up: (db) => {
      // #296: deadline ladder, persisted dissent, the mediation brief, and exactly-once CEO notice state.
      db.run('ALTER TABLE team_consensus_proposals ADD COLUMN deadline_at INTEGER');
      db.run('ALTER TABLE team_consensus_proposals ADD COLUMN dissent_ratio REAL');
      db.run('ALTER TABLE team_consensus_proposals ADD COLUMN dissent_blocker TEXT');
      db.run('ALTER TABLE team_consensus_proposals ADD COLUMN brief_json TEXT');
      db.run("ALTER TABLE team_consensus_proposals ADD COLUMN deadline_stage TEXT NOT NULL DEFAULT 'none'");
      db.run('ALTER TABLE team_consensus_proposals ADD COLUMN escalated_at INTEGER');
      db.run('ALTER TABLE team_consensus_proposals ADD COLUMN notice_pending TEXT');
      db.run('ALTER TABLE team_consensus_proposals ADD COLUMN notice_delivered_at INTEGER');
    } }]);
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  close(): void {
    this.db.close();
  }

  proposeDecision(input: {
    topic: string;
    options: ConsensusOption[];
    eligibleVoters: string[];
    weights?: Record<string, number>;
    quorumRatio?: number;
    /** #296: epoch ms after which an open proposal escalates with a brief instead of expiring silently. */
    deadlineAt?: number | null;
    now?: number;
  }): ConsensusProposal {
    if (!input.topic.trim() || input.options.length < 2 || input.eligibleVoters.length === 0) {
      throw new Error('Proposal requires non-empty topic, at least 2 options, and at least 1 eligible voter');
    }
    const optionKeys = input.options.map((option) => option.key);
    if (optionKeys.some((key) => !key.trim()) || new Set(optionKeys).size !== optionKeys.length ||
        input.eligibleVoters.some((voter) => !voter.trim()) ||
        new Set(input.eligibleVoters).size !== input.eligibleVoters.length) {
      throw new Error('Proposal requires distinct, non-empty options and eligible voters');
    }
    const declared = input.weights ?? {};
    const weights = Object.fromEntries(input.eligibleVoters.filter((voter) => Object.hasOwn(declared, voter))
      .map((voter) => [voter, declared[voter] ?? 1]));
    const values = input.eligibleVoters.map((voter) => Object.hasOwn(weights, voter) ? weights[voter] ?? 1 : 1);
    if (values.some((weight) => !Number.isFinite(weight) || weight <= 0) ||
        !Number.isFinite(values.reduce((sum, weight) => sum + weight, 0))) {
      throw new Error('Proposal requires positive finite voter weights');
    }
    if (input.quorumRatio !== undefined && !Number.isFinite(input.quorumRatio)) {
      throw new Error('Proposal requires a finite quorum ratio');
    }
    if (input.deadlineAt !== undefined && input.deadlineAt !== null &&
        (!Number.isFinite(input.deadlineAt) || input.deadlineAt <= 0)) {
      throw new Error('Proposal deadline must be a positive epoch-ms instant');
    }
    const id = `prop-${randomUUID().slice(0, 8)}`;
    const now = input.now ?? this.now();
    const quorumRatio = Math.max(0.5, Math.min(1, input.quorumRatio ?? 0.6));

    this.db.query(`
      INSERT INTO team_consensus_proposals (
        id, topic, options_json, voters_json, weights_json, quorum_ratio, status, winning_option, created_at, updated_at, deadline_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'open', NULL, ?, ?, ?)
    `).run(
      id,
      input.topic.trim(),
      JSON.stringify(input.options),
      JSON.stringify(input.eligibleVoters),
      JSON.stringify(weights),
      quorumRatio,
      now,
      now,
      input.deadlineAt ?? null
    );

    const created = this.getProposal(id);
    if (!created) throw new Error(`Failed to load proposal: ${id}`);
    return created;
  }

  getProposal(id: string): ConsensusProposal | null {
    const row = this.db.query<ProposalRow, [string]>(
      'SELECT * FROM team_consensus_proposals WHERE id = ? LIMIT 1'
    ).get(id);
    return row ? toProposal(row) : null;
  }

  listVotes(proposalId: string): ConsensusVote[] {
    const rows = this.db.query<VoteRow, [string]>(
      'SELECT * FROM team_consensus_votes WHERE proposal_id = ? ORDER BY voted_at ASC'
    ).all(proposalId);
    return rows.map((r) => ({
      proposalId: r.proposal_id,
      voterChatId: r.voter_chat_id,
      optionKey: r.option_key,
      weight: r.weight,
      reason: r.reason,
      votedAt: r.voted_at,
    }));
  }

  castVote(input: CastVoteInput): CastVoteResult {
    let result: CastVoteResult | undefined;
    this.db.transaction(() => {
      result = this.recordBallot(input);
    }).immediate();
    if (!result) throw new Error('Vote did not settle');
    return result;
  }

  private recordBallot(input: CastVoteInput): CastVoteResult {
    const proposal = this.getProposal(input.proposalId);
    if (!proposal) throw new Error(`Proposal not found: ${input.proposalId}`);
    if (!proposal.eligibleVoters.includes(input.voterChatId)) {
      throw new Error(`Voter ${input.voterChatId} is not eligible for proposal ${input.proposalId}`);
    }
    if (!proposal.options.some((o) => o.key === input.optionKey)) {
      throw new Error(`Invalid option key: ${input.optionKey}`);
    }

    const now = input.now ?? this.now();
    const weight = Object.hasOwn(proposal.weights, input.voterChatId) ? proposal.weights[input.voterChatId] ?? 1 : 1;
    const reason = input.reason?.trim() || null;
    const before = this.listVotes(input.proposalId);
    const existing = before.find((vote) => vote.voterChatId === input.voterChatId);
    const unchanged = existing?.optionKey === input.optionKey && (existing.reason || null) === reason;
    const settled = proposal.status !== 'open';
    const frozen = proposal.status === 'escalated_to_ceo' || proposal.status === 'parked';
    if (!unchanged && (frozen || (settled && existing))) {
      throw new Error('Cannot revise a settled vote');
    }
    if (!unchanged) {
      this.db.query(`
        INSERT INTO team_consensus_votes (proposal_id, voter_chat_id, option_key, weight, reason, voted_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(proposal_id, voter_chat_id) DO UPDATE
        SET option_key = excluded.option_key, weight = excluded.weight, reason = excluded.reason, voted_at = excluded.voted_at
      `).run(input.proposalId, input.voterChatId, input.optionKey, weight, reason, now);
    }
    const votes = unchanged ? before : this.listVotes(input.proposalId);
    const summary = summarizeConsensus({
      votes,
      eligibleVoters: proposal.eligibleVoters,
      weights: proposal.weights,
      quorumRatio: proposal.quorumRatio,
      ...(settled ? { settledWinner: proposal.winningOption } : {})
    });
    const { tally, totalPossibleWeight, winner } = summary;

    if (!unchanged && !settled && winner !== null) {
      this.settleWithWinner(proposal, votes, summary, winner, now);
    } else if (!unchanged && !settled && votes.length >= proposal.eligibleVoters.length) {
      this.escalate(proposal, votes, summary, now, 'escalation');
    } else if (!unchanged && settled && winner !== null && !frozen) {
      // A late ballot can turn a plain win into a named dissent; it never un-settles the winner.
      this.settleWithWinner(proposal, votes, summary, winner, now);
    }

    const updated = this.getProposal(input.proposalId);
    if (!updated) throw new Error(`Proposal disappeared: ${input.proposalId}`);
    return {
      // The vote outcome never carries objection text: the brief and blocker live on the
      // proposal record for the CEO notice, not in a result tool callers serialize (#522/#535).
      proposal: { ...updated, brief: null, dissentBlocker: null },
      tally,
      totalWeight: totalPossibleWeight,
      // #296: additive, so a caller can tell a thin win from a unanimous one without re-counting.
      dissent: { ratio: summary.dissentRatio, weak: summary.weakConsensus },
      ceoNoticePending: this.noticePending(input.proposalId) !== null,
      hasBrief: updated.brief !== null,
      hasDissentBlocker: updated.dissentBlocker !== null,
    };
  }

  private noticePending(proposalId: string): ConsensusNoticeKind | null {
    const row = this.db.query<{ notice_pending: ConsensusNoticeKind | null }, [string]>(
      'SELECT notice_pending FROM team_consensus_proposals WHERE id = ? LIMIT 1'
    ).get(proposalId);
    return row?.notice_pending ?? null;
  }

  private settleWithWinner(
    proposal: ConsensusProposal,
    votes: ConsensusVote[],
    summary: ReturnType<typeof summarizeConsensus>,
    winner: string,
    now: number,
  ): void {
    const withDissent = summary.hasBlockerDissent;
    const status: ProposalStatus = withDissent ? 'consensus_reached_with_dissent' : 'consensus_reached';
    const enteringDissent = withDissent && proposal.status !== 'consensus_reached_with_dissent';
    const brief = withDissent
      ? buildConsensusBrief({
          topic: proposal.topic, options: proposal.options, votes,
          eligibleVoters: proposal.eligibleVoters, winner,
          quorumRatio: proposal.quorumRatio, deadlineAt: proposal.deadlineAt,
        })
      : proposal.brief;
    // A late ballot that only adds weak dissent must not refresh the decision time (#522/#535);
    // entering the named dissent state is a new decision event and does.
    const decisionAt = proposal.status === 'open' || enteringDissent ? now : proposal.updatedAt;
    this.db.query(`
      UPDATE team_consensus_proposals
      SET status = ?, winning_option = ?, dissent_ratio = ?, dissent_blocker = ?, brief_json = ?,
          notice_pending = CASE WHEN ? THEN 'dissent' ELSE notice_pending END, updated_at = ?
      WHERE id = ?
    `).run(
      status, winner, summary.dissentRatio, summary.dissentBlocker,
      brief ? JSON.stringify(brief) : null, enteringDissent ? 1 : 0, decisionAt, proposal.id,
    );
    if (enteringDissent) {
      this.deps.emitCatalog?.(mapConsensusDissent({
        proposalId: proposal.id, winningOption: winner, dissentRatio: summary.dissentRatio,
      }));
    }
  }

  private escalate(
    proposal: ConsensusProposal,
    votes: ConsensusVote[],
    summary: ReturnType<typeof summarizeConsensus>,
    now: number,
    kind: 'escalation' | 'deadline_escalation',
  ): void {
    const brief = buildConsensusBrief({
      topic: proposal.topic, options: proposal.options, votes,
      eligibleVoters: proposal.eligibleVoters, winner: null,
      quorumRatio: proposal.quorumRatio, deadlineAt: proposal.deadlineAt,
    });
    this.db.query(`
      UPDATE team_consensus_proposals
      SET status = 'escalated_to_ceo', dissent_ratio = ?, brief_json = ?, escalated_at = ?,
          deadline_stage = CASE WHEN deadline_at IS NOT NULL THEN 'escalated' ELSE deadline_stage END,
          notice_pending = ?, updated_at = ?
      WHERE id = ?
    `).run(summary.dissentRatio, JSON.stringify(brief), now, kind, now, proposal.id);
    this.deps.emitCatalog?.(mapConsensusEscalated({
      proposalId: proposal.id,
      votesCast: votes.length,
      eligibleVoters: proposal.eligibleVoters.length,
      dissentRatio: summary.dissentRatio,
      cause: kind === 'deadline_escalation' ? 'deadline' : 'no_quorum',
    }));
    if (kind === 'deadline_escalation' && proposal.deadlineAt !== null) {
      this.deps.emitCatalog?.(mapConsensusDeadline({
        proposalId: proposal.id, stage: 'escalated', deadlineAt: proposal.deadlineAt,
      }));
    }
  }

  /**
   * Delivers every recorded CEO notice exactly once: the pending flag clears only after the
   * executive send path confirms delivery, so a crash or a failed send retries on the next flush
   * instead of dropping the escalation silently. Returns how many notices were delivered.
   */
  async flushCeoNotices(): Promise<number> {
    if (!this.deps.notifyCeo) return 0;
    const rows = this.db.query<ProposalRow, []>(
      'SELECT * FROM team_consensus_proposals WHERE notice_pending IS NOT NULL ORDER BY updated_at ASC'
    ).all();
    let delivered = 0;
    for (const row of rows) {
      const kind = row.notice_pending;
      if (!kind) continue;
      const proposal = toProposal(row);
      let brief = proposal.brief;
      if (brief && this.deps.summarizeBrief && (kind === 'escalation' || kind === 'deadline_escalation' || kind === 'dissent')) {
        const enriched = parseMediationBrief(await this.deps.summarizeBrief({ topic: proposal.topic, brief }).catch(() => null));
        if (enriched) {
          brief = enriched;
          this.db.query('UPDATE team_consensus_proposals SET brief_json = ? WHERE id = ?')
            .run(JSON.stringify(enriched), proposal.id);
        }
      }
      const winningLabel = proposal.options.find((option) => option.key === proposal.winningOption)?.label ?? null;
      const text = renderConsensusNotice({
        kind,
        topic: proposal.topic,
        brief,
        winningLabel,
        dissentRatio: proposal.dissentRatio ?? undefined,
        dissentBlocker: proposal.dissentBlocker,
        deadlineAt: proposal.deadlineAt,
      });
      try {
        await this.deps.notifyCeo({ kind, proposalId: proposal.id, text, logicalId: `consensus:${kind}:${proposal.id}` });
      } catch (err) {
        logEvent('warn', 'consensus_ceo_notice_failed', { proposalId: proposal.id, kind, error: describeErrorDetail(err) });
        continue;
      }
      this.db.query('UPDATE team_consensus_proposals SET notice_pending = NULL, notice_delivered_at = ? WHERE id = ? AND notice_pending = ?')
        .run(this.now(), proposal.id, kind);
      delivered += 1;
    }
    return delivered;
  }

  /**
   * #296 AC3: the deadline ladder. An open proposal is reminded once inside its final window,
   * escalates once at the deadline with a brief (never a silent expiry), and parks safely when
   * the CEO has not decided within the park window after escalation. Each rung fires once; the
   * stage column is the memory. Returns how many proposals moved at each rung.
   */
  async sweepDeadlines(nowMs: number = this.now()): Promise<{ reminded: number; escalated: number; parked: number }> {
    const counts = { reminded: 0, escalated: 0, parked: 0 };
    const parkAfterMs = this.deps.parkAfterMs ?? DEFAULT_PARK_AFTER_MS;
    const rows = this.db.query<ProposalRow, []>(
      "SELECT * FROM team_consensus_proposals WHERE status IN ('open', 'escalated_to_ceo') ORDER BY created_at ASC"
    ).all();
    for (const row of rows) {
      const proposal = toProposal(row);
      if (proposal.status === 'open' && proposal.deadlineAt !== null) {
        const windowMs = Math.max(0, proposal.deadlineAt - proposal.createdAt);
        const reminderAt = proposal.deadlineAt - Math.min(REMINDER_LEAD_CAP_MS, Math.max(REMINDER_LEAD_FLOOR_MS, windowMs / 4));
        if (nowMs >= proposal.deadlineAt) {
          const votes = this.listVotes(proposal.id);
          const summary = summarizeConsensus({
            votes, eligibleVoters: proposal.eligibleVoters, weights: proposal.weights, quorumRatio: proposal.quorumRatio,
          });
          this.db.transaction(() => this.escalate(proposal, votes, summary, nowMs, 'deadline_escalation')).immediate();
          counts.escalated += 1;
        } else if (proposal.deadlineStage === 'none' && nowMs >= reminderAt) {
          this.db.query("UPDATE team_consensus_proposals SET deadline_stage = 'reminded', notice_pending = 'deadline_reminder', updated_at = ? WHERE id = ?")
            .run(nowMs, proposal.id);
          this.deps.emitCatalog?.(mapConsensusDeadline({
            proposalId: proposal.id, stage: 'reminded', deadlineAt: proposal.deadlineAt,
          }));
          counts.reminded += 1;
        }
      } else if (proposal.status === 'escalated_to_ceo' && row.escalated_at !== null && nowMs >= row.escalated_at + parkAfterMs) {
        this.db.query("UPDATE team_consensus_proposals SET status = 'parked', deadline_stage = 'parked', notice_pending = 'parked', updated_at = ? WHERE id = ?")
          .run(nowMs, proposal.id);
        if (proposal.deadlineAt !== null) {
          this.deps.emitCatalog?.(mapConsensusDeadline({
            proposalId: proposal.id, stage: 'parked', deadlineAt: proposal.deadlineAt,
          }));
        }
        counts.parked += 1;
      }
    }
    await this.flushCeoNotices();
    return counts;
  }

  /**
   * Detect circular waiting between follow-up threads (A waiting on B, B waiting on A)
   * and staff overload bottlenecks across active task claims. A thread names the roster
   * member it waits on, so the roster links each member to their chat.
   */
  detectDeadlocks(
    threads: CeoFollowUpThread[],
    roster: Pick<TeamRosterMember, 'id' | 'chatId'>[],
    taskClaims: TaskClaimRecord[] = [],
  ): DeadlockReport[] {
    const reports: DeadlockReport[] = [];
    const memberByChat = new Map(roster.map((member) => [member.chatId, member.id]));
    const byMember = new Map<string, CeoFollowUpThread>();
    for (const t of threads) {
      const memberId = memberByChat.get(t.chatId);
      if (t.status === 'active' && memberId) byMember.set(memberId, t);
    }

    const seenPairs = new Set<string>();
    for (const [memberId, t] of byMember) {
      if (!t.waitingOnMemberId) continue;
      const peer = byMember.get(t.waitingOnMemberId);
      if (peer && peer !== t && peer.waitingOnMemberId === memberId) {
        const pairKey = [t.chatId, peer.chatId].toSorted().join('::');
        if (seenPairs.has(pairKey)) continue;
        seenPairs.add(pairKey);
        reports.push({
          id: `deadlock-${pairKey}`,
          kind: 'circular_wait',
          involvedChatIds: [t.chatId, peer.chatId],
          summary: `Circular wait: ${t.employeeName ?? t.chatId} and ${peer.employeeName ?? peer.chatId} are waiting on each other`,
          options: [
            { key: 'A', label: `Unblock ${t.employeeName ?? t.chatId} first with interim handoff` },
            { key: 'B', label: `Split deliverable scope and assign ${peer.employeeName ?? peer.chatId} to finish first` },
          ],
        });
      }
    }

    // Overload bottleneck check. A claim names its assignee by member id or by chat, so both map to the chat.
    const chatByMember = new Map(roster.map((member) => [member.id, member.chatId]));
    const activeByAssignee = new Map<string, TaskClaimRecord[]>();
    for (const task of taskClaims) {
      if (task.status !== 'active' || !task.assigneeId) continue;
      const assignee = chatByMember.get(task.assigneeId) ?? task.assigneeId;
      const list = activeByAssignee.get(assignee) ?? [];
      list.push(task);
      activeByAssignee.set(assignee, list);
    }
    for (const [assigneeId, tasks] of activeByAssignee.entries()) {
      if (tasks.length >= 4) {
        reports.push({
          id: `overload-${assigneeId}`,
          kind: 'overload_bottleneck',
          involvedChatIds: [assigneeId],
          summary: `Bottleneck: ${tasks[0]?.assigneeName ?? assigneeId} holds ${tasks.length} concurrent active tasks`,
          options: [
            { key: 'A', label: 'Auto-rebalance lowest-priority tasks to available peers' },
            { key: 'B', label: 'Pause secondary tasks with checkpoints until primary task completes' },
          ],
        });
      }
    }

    return reports;
  }
}
