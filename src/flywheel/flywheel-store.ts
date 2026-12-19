import type { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { migrateOwnedDatabase } from '../persistence/sqlite/migrations';
import { openDatabase } from '../persistence/sqlite/datastore';
import { existingDataFilePath } from '../persistence/sqlite/data-files';
import {
  scrubFlywheelText,
  type FlywheelDimension,
  type FlywheelProposal,
  type FlywheelVerdict,
  type ProposalScope,
  type ProposalState,
  type ProposalTargetSurface,
  type RetrievalObservation,
} from './types';

interface VerdictRow {
  id: string; brand_id: string; turn_id: string; chat_id: string; dimension: string;
  verdict: string; labels_json: string; evidence_excerpt: string; failure_class: string | null;
  judged_at: number; model_calls: number;
}

interface ProposalRow {
  id: string; brand_id: string; failure_class: string; scope: string; target_surface: string;
  target_ref: string | null; bullet: string; expected_effect: string; risk: string;
  evidence_turn_ids_json: string; state: string; bullet_hash: string; created_at: number;
  reviewed_at: number | null; review_note: string | null;
}

function checkedDimension(value: string): FlywheelDimension {
  if (value === 'memory_hygiene' || value === 'grounding' || value === 'tone' || value === 'claim_safety') return value;
  throw new Error('Invalid persisted flywheel dimension');
}

function checkedVerdict(value: string): FlywheelVerdict['verdict'] {
  if (value === 'yes' || value === 'no' || value === 'unknown') return value;
  throw new Error('Invalid persisted flywheel verdict');
}

function checkedScope(value: string): ProposalScope {
  if (value === 'brand' || value === 'agent') return value;
  throw new Error('Invalid persisted proposal scope');
}

function checkedSurface(value: string): ProposalTargetSurface {
  if (value === 'brand_memory' || value === 'prompt' || value === 'knowledge' || value === 'router' || value === 'tone') return value;
  throw new Error('Invalid persisted proposal target surface');
}

function checkedState(value: string): ProposalState {
  if (value === 'proposed' || value === 'reviewed' || value === 'rejected') return value;
  throw new Error('Invalid persisted proposal state');
}

function parseStringArray(json: string): string[] {
  const value: unknown = JSON.parse(json);
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
}

function verdictFromRow(row: VerdictRow): FlywheelVerdict {
  return {
    id: row.id,
    brandId: row.brand_id,
    turnId: row.turn_id,
    chatId: row.chat_id,
    dimension: checkedDimension(row.dimension),
    verdict: checkedVerdict(row.verdict),
    labels: parseStringArray(row.labels_json),
    evidenceExcerpt: row.evidence_excerpt,
    ...(row.failure_class ? { failureClass: row.failure_class } : {}),
    judgedAt: row.judged_at,
    modelCalls: row.model_calls,
  };
}

function proposalFromRow(row: ProposalRow): FlywheelProposal {
  return {
    id: row.id,
    brandId: row.brand_id,
    failureClass: row.failure_class,
    scope: checkedScope(row.scope),
    targetSurface: checkedSurface(row.target_surface),
    ...(row.target_ref ? { targetRef: row.target_ref } : {}),
    bullet: row.bullet,
    expectedEffect: row.expected_effect,
    risk: row.risk,
    evidenceTurnIds: parseStringArray(row.evidence_turn_ids_json),
    state: checkedState(row.state),
    bulletHash: row.bullet_hash,
    createdAt: row.created_at,
    ...(row.reviewed_at !== null ? { reviewedAt: row.reviewed_at } : {}),
    ...(row.review_note !== null ? { reviewNote: row.review_note } : {}),
  };
}

export function flywheelBulletHash(failureClass: string, bullet: string): string {
  return createHash('sha256').update(`${failureClass}\n${bullet}`).digest('hex');
}

/**
 * Durable flywheel state: verdicts deduped by (brand, turn, dimension) so a
 * turn is never re-judged or re-paid, proposals deduped by bullet hash +
 * failure class, retrieval observations for the gaps aggregator, and judge
 * run accounting for the budget caps.
 */
export class FlywheelStore {
  private db: Database;

  constructor({ dbPath = existingDataFilePath('flywheel') }: { dbPath?: string } = {}) {
    if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
    this.db = openDatabase(dbPath);
    migrateOwnedDatabase(this.db, 'agent.flywheel', [{
      version: 1,
      name: 'flywheel-judge-baseline',
      up: (db) => {
        db.run(`CREATE TABLE IF NOT EXISTS flywheel_verdicts(
          id TEXT PRIMARY KEY, brand_id TEXT NOT NULL, turn_id TEXT NOT NULL, chat_id TEXT NOT NULL,
          dimension TEXT NOT NULL, verdict TEXT NOT NULL CHECK(verdict IN ('yes','no','unknown')),
          labels_json TEXT NOT NULL, evidence_excerpt TEXT NOT NULL, failure_class TEXT,
          judged_at INTEGER NOT NULL, model_calls INTEGER NOT NULL DEFAULT 0,
          UNIQUE(brand_id, turn_id, dimension))`);
        db.run('CREATE INDEX IF NOT EXISTS idx_flywheel_verdicts_brand ON flywheel_verdicts(brand_id, judged_at)');
        db.run(`CREATE TABLE IF NOT EXISTS flywheel_proposals(
          id TEXT PRIMARY KEY, brand_id TEXT NOT NULL, failure_class TEXT NOT NULL,
          scope TEXT NOT NULL CHECK(scope IN ('brand','agent')),
          target_surface TEXT NOT NULL, target_ref TEXT, bullet TEXT NOT NULL,
          expected_effect TEXT NOT NULL, risk TEXT NOT NULL, evidence_turn_ids_json TEXT NOT NULL,
          state TEXT NOT NULL CHECK(state IN ('proposed','reviewed','rejected')),
          bullet_hash TEXT NOT NULL, created_at INTEGER NOT NULL, reviewed_at INTEGER, review_note TEXT,
          UNIQUE(brand_id, bullet_hash))`);
        db.run('CREATE INDEX IF NOT EXISTS idx_flywheel_proposals_brand ON flywheel_proposals(brand_id, state, created_at)');
        db.run(`CREATE TABLE IF NOT EXISTS flywheel_retrieval_observations(
          id TEXT PRIMARY KEY, brand_id TEXT NOT NULL, best_candidate_score REAL NOT NULL,
          match_threshold REAL NOT NULL, evidence_count INTEGER NOT NULL, observed_at INTEGER NOT NULL)`);
        db.run('CREATE INDEX IF NOT EXISTS idx_flywheel_obs_brand ON flywheel_retrieval_observations(brand_id, observed_at)');
        db.run(`CREATE TABLE IF NOT EXISTS flywheel_judge_runs(
          id TEXT PRIMARY KEY, brand_id TEXT NOT NULL, started_at INTEGER NOT NULL,
          judged INTEGER NOT NULL, model_calls INTEGER NOT NULL, failures INTEGER NOT NULL,
          proposals_created INTEGER NOT NULL, budget_exhausted INTEGER NOT NULL)`);
      },
    }]);
  }

  getVerdict(brandId: string, turnId: string, dimension: FlywheelDimension): FlywheelVerdict | undefined {
    const row = this.db.query<VerdictRow, [string, string, string]>(
      'SELECT * FROM flywheel_verdicts WHERE brand_id=? AND turn_id=? AND dimension=?',
    ).get(brandId, turnId, dimension);
    return row ? verdictFromRow(row) : undefined;
  }

  recordVerdict(input: Omit<FlywheelVerdict, 'id'>): { verdict: FlywheelVerdict; inserted: boolean } {
    const existing = this.getVerdict(input.brandId, input.turnId, input.dimension);
    if (existing) return { verdict: existing, inserted: false };
    const verdict: FlywheelVerdict = {
      ...input,
      id: randomUUID(),
      evidenceExcerpt: scrubFlywheelText(input.evidenceExcerpt),
      labels: input.labels.map((label) => scrubFlywheelText(label)).slice(0, 12),
    };
    this.db.query(`INSERT INTO flywheel_verdicts(id,brand_id,turn_id,chat_id,dimension,verdict,labels_json,evidence_excerpt,failure_class,judged_at,model_calls)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(
      verdict.id, verdict.brandId, verdict.turnId, verdict.chatId, verdict.dimension, verdict.verdict,
      JSON.stringify(verdict.labels), verdict.evidenceExcerpt, verdict.failureClass ?? null,
      verdict.judgedAt, verdict.modelCalls,
    );
    return { verdict, inserted: true };
  }

  listVerdicts(input: { brandId: string; dimension?: FlywheelDimension; limit?: number }): FlywheelVerdict[] {
    const limit = Math.max(1, Math.min(input.limit ?? 200, 1000));
    const rows = input.dimension
      ? this.db.query<VerdictRow, [string, string, number]>(
        'SELECT * FROM flywheel_verdicts WHERE brand_id=? AND dimension=? ORDER BY judged_at DESC LIMIT ?',
      ).all(input.brandId, input.dimension, limit)
      : this.db.query<VerdictRow, [string, number]>(
        'SELECT * FROM flywheel_verdicts WHERE brand_id=? ORDER BY judged_at DESC LIMIT ?',
      ).all(input.brandId, limit);
    return rows.map(verdictFromRow);
  }

  recordProposal(input: Omit<FlywheelProposal, 'id' | 'state' | 'bulletHash'> & { createdAt: number }): { proposal: FlywheelProposal; inserted: boolean } {
    const bulletHash = flywheelBulletHash(input.failureClass, input.bullet);
    const existingRow = this.db.query<ProposalRow, [string, string]>(
      'SELECT * FROM flywheel_proposals WHERE brand_id=? AND bullet_hash=?',
    ).get(input.brandId, bulletHash);
    if (existingRow) {
      const existing = proposalFromRow(existingRow);
      const mergedEvidence = [...new Set([...existing.evidenceTurnIds, ...input.evidenceTurnIds])];
      if (mergedEvidence.length !== existing.evidenceTurnIds.length) {
        this.db.query('UPDATE flywheel_proposals SET evidence_turn_ids_json=? WHERE id=?')
          .run(JSON.stringify(mergedEvidence), existing.id);
        existing.evidenceTurnIds = mergedEvidence;
      }
      return { proposal: existing, inserted: false };
    }
    const proposal: FlywheelProposal = { ...input, id: randomUUID(), state: 'proposed', bulletHash };
    this.db.query(`INSERT INTO flywheel_proposals(id,brand_id,failure_class,scope,target_surface,target_ref,bullet,expected_effect,risk,evidence_turn_ids_json,state,bullet_hash,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      proposal.id, proposal.brandId, proposal.failureClass, proposal.scope, proposal.targetSurface,
      proposal.targetRef ?? null, proposal.bullet, proposal.expectedEffect, proposal.risk,
      JSON.stringify(proposal.evidenceTurnIds), proposal.state, proposal.bulletHash, proposal.createdAt,
    );
    return { proposal, inserted: true };
  }

  listProposals(input: { brandId: string; state?: ProposalState; limit?: number }): FlywheelProposal[] {
    const limit = Math.max(1, Math.min(input.limit ?? 100, 500));
    const rows = input.state
      ? this.db.query<ProposalRow, [string, string, number]>(
        'SELECT * FROM flywheel_proposals WHERE brand_id=? AND state=? ORDER BY created_at DESC LIMIT ?',
      ).all(input.brandId, input.state, limit)
      : this.db.query<ProposalRow, [string, number]>(
        'SELECT * FROM flywheel_proposals WHERE brand_id=? ORDER BY created_at DESC LIMIT ?',
      ).all(input.brandId, limit);
    return rows.map(proposalFromRow);
  }

  getProposal(id: string): FlywheelProposal | undefined {
    const row = this.db.query<ProposalRow, [string]>('SELECT * FROM flywheel_proposals WHERE id=?').get(id);
    return row ? proposalFromRow(row) : undefined;
  }

  reviewProposal(id: string, state: 'reviewed' | 'rejected', note?: string, now = Date.now()): FlywheelProposal | undefined {
    const existing = this.getProposal(id);
    if (!existing) return undefined;
    this.db.query('UPDATE flywheel_proposals SET state=?, reviewed_at=?, review_note=? WHERE id=?')
      .run(state, now, note ? scrubFlywheelText(note) : null, id);
    return this.getProposal(id);
  }

  recordRetrievalObservation(input: RetrievalObservation): void {
    this.db.query(`INSERT INTO flywheel_retrieval_observations(id,brand_id,best_candidate_score,match_threshold,evidence_count,observed_at)
      VALUES(?,?,?,?,?,?)`).run(randomUUID(), input.brandId, input.bestCandidateScore, input.matchThreshold, input.evidenceCount, input.observedAt);
  }

  listRetrievalObservations(input: { brandId: string; since?: number; limit?: number }): RetrievalObservation[] {
    const limit = Math.max(1, Math.min(input.limit ?? 1000, 5000));
    const rows = this.db.query<{ brand_id: string; best_candidate_score: number; match_threshold: number; evidence_count: number; observed_at: number }, [string, number, number]>(
      'SELECT * FROM flywheel_retrieval_observations WHERE brand_id=? AND observed_at>=? ORDER BY observed_at DESC LIMIT ?',
    ).all(input.brandId, input.since ?? 0, limit);
    return rows.map((row) => ({
      brandId: row.brand_id,
      bestCandidateScore: row.best_candidate_score,
      matchThreshold: row.match_threshold,
      evidenceCount: row.evidence_count,
      observedAt: row.observed_at,
    }));
  }

  recordJudgeRun(input: { brandId: string; startedAt: number; judged: number; modelCalls: number; failures: number; proposalsCreated: number; budgetExhausted: boolean }): void {
    this.db.query(`INSERT INTO flywheel_judge_runs(id,brand_id,started_at,judged,model_calls,failures,proposals_created,budget_exhausted)
      VALUES(?,?,?,?,?,?,?,?)`).run(
      randomUUID(), input.brandId, input.startedAt, input.judged, input.modelCalls,
      input.failures, input.proposalsCreated, input.budgetExhausted ? 1 : 0,
    );
  }

  close(): void {
    this.db.close();
  }

  judgeModelCallsSince(brandId: string, since: number): number {
    const row = this.db.query<{ total: number | null }, [string, number]>(
      'SELECT COALESCE(SUM(model_calls),0) AS total FROM flywheel_judge_runs WHERE brand_id=? AND started_at>=?',
    ).get(brandId, since);
    return row?.total ?? 0;
  }
}
