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

export type ProposalStatus = 'open' | 'consensus_reached' | 'escalated_to_ceo';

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
  };
}

/**
 * TeamConsensusEngine (Ruflo ConsensusEngine inspired)
 * Enables weighted/quorum team polls and detects circular waiting or overload deadlocks.
 */
export class TeamConsensusEngine {
  private readonly db: Database;

  constructor({ dbPath = dataFilePath('teamConsensus') }: { dbPath?: string } = {}) {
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
    } }]);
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
    const id = `prop-${randomUUID().slice(0, 8)}`;
    const now = input.now ?? Date.now();
    const quorumRatio = Math.max(0.5, Math.min(1, input.quorumRatio ?? 0.6));

    this.db.query(`
      INSERT INTO team_consensus_proposals (
        id, topic, options_json, voters_json, weights_json, quorum_ratio, status, winning_option, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'open', NULL, ?, ?)
    `).run(
      id,
      input.topic.trim(),
      JSON.stringify(input.options),
      JSON.stringify(input.eligibleVoters),
      JSON.stringify(weights),
      quorumRatio,
      now,
      now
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

    const now = input.now ?? Date.now();
    const weight = Object.hasOwn(proposal.weights, input.voterChatId) ? proposal.weights[input.voterChatId] ?? 1 : 1;
    const reason = input.reason?.trim() || null;
    const before = this.listVotes(input.proposalId);
    const existing = before.find((vote) => vote.voterChatId === input.voterChatId);
    const unchanged = existing?.optionKey === input.optionKey && (existing.reason || null) === reason;
    const settled = proposal.status !== 'open';
    if (!unchanged && (proposal.status === 'escalated_to_ceo' || (settled && existing))) {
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

    if (!settled && winner !== null) {
      this.db.query('UPDATE team_consensus_proposals SET status = ?, winning_option = ?, updated_at = ? WHERE id = ?')
        .run('consensus_reached', winner, now, input.proposalId);
    } else if (!settled && votes.length >= proposal.eligibleVoters.length) {
      this.db.query('UPDATE team_consensus_proposals SET status = ?, updated_at = ? WHERE id = ?')
        .run('escalated_to_ceo', now, input.proposalId);
    }

    const updated = this.getProposal(input.proposalId);
    if (!updated) throw new Error(`Proposal disappeared: ${input.proposalId}`);
    return {
      proposal: updated,
      tally,
      totalWeight: totalPossibleWeight,
      // #296: additive, so a caller can tell a thin win from a unanimous one without re-counting.
      dissent: { ratio: summary.dissentRatio, weak: summary.weakConsensus },
    };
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
