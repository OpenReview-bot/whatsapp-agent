import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { dataFilePath } from '../persistence/sqlite/data-files';
import { openDatabase } from '../persistence/sqlite/datastore';
import { migrateOwnedDatabase } from '../persistence/sqlite/migrations';

export type CommitmentParty = 'agent' | 'customer';
const COMMITMENT_STATUSES = ['open', 'reminded', 'fulfilled', 'cancelled', 'expired'] as const;
export type CommitmentStatus = (typeof COMMITMENT_STATUSES)[number];
const isCommitmentStatus = (value: unknown): value is CommitmentStatus =>
  typeof value === 'string' && COMMITMENT_STATUSES.some((s) => s === value);

export interface CommitmentRecord {
  id: string;
  brandId: string;
  chatId: string;
  contactId: string;
  party: CommitmentParty;
  description: string;
  dueAt: number;
  dueInferred: boolean;
  status: CommitmentStatus;
  sourceMessageId?: string;
  createdAt: number;
  updatedAt: number;
  fulfilledAt?: number;
}

export interface CommitmentMetrics {
  total: number;
  open: number;
  overdue: number;
  fulfilled: number;
  promiseKeptRate: number;
}

export const OPPORTUNITY_KINDS = [
  'proposal_unanswered',
  'stalled_stage',
  'ghosting_risk',
  'reservation_upcoming',
  'reservation_no_show',
  'post_purchase',
  'commitment_due',
] as const;

export type OpportunityKind = (typeof OPPORTUNITY_KINDS)[number];
const OPPORTUNITY_STATES = [
  'detected',
  'drafted',
  'sent',
  'replied',
  'converted',
  'dismissed',
  'expired',
  'opted_out',
] as const;
export type OpportunityState = (typeof OPPORTUNITY_STATES)[number];
const isOpportunityState = (value: unknown): value is OpportunityState =>
  typeof value === 'string' && OPPORTUNITY_STATES.some((s) => s === value);
export type PlaybookMode = 'shadow' | 'copilot' | 'autopilot';

export interface ProactiveOpportunity {
  id: string;
  brandId: string;
  kind: OpportunityKind;
  chatId: string;
  contactId: string;
  sourceRef: string;
  title: string;
  reason: string;
  suggestedMessage: string;
  estimatedValue: number;
  priorityScore: number;
  dueAt: number;
  expiresAt: number;
  state: OpportunityState;
  playbookMode: PlaybookMode;
  draftId?: string;
  variantId?: string;
  outcomeReason?: string;
  createdAt: number;
  updatedAt: number;
}

export interface PlaybookConfig {
  brandId: string;
  kind: OpportunityKind;
  mode: PlaybookMode;
  weeklyCap: number;
  updatedAt: number;
}

export interface KnowledgeGapRecord {
  id: string;
  brandId: string;
  topic: string;
  sampleQuestion: string;
  occurrenceCount: number;
  status: 'open' | 'approved' | 'dismissed';
  proposedAnswer?: string;
  lastSeenAt: number;
  createdAt: number;
  updatedAt: number;
}

export interface BanditArmStats {
  brandId: string;
  kind: OpportunityKind;
  variantId: string;
  impressions: number;
  replies: number;
  conversions: number;
  optOuts: number;
  ownerRejections: number;
  alpha: number;
  beta: number;
  updatedAt: number;
}

export interface ProactiveOutcomeMetrics {
  totalOpportunities: number;
  sentCount: number;
  repliedCount: number;
  convertedCount: number;
  optOutCount: number;
  dismissedCount: number;
  replyRate: number;
  conversionRate: number;
  optOutRate: number;
}

const DEFAULT_WEEKLY_CAP = 2;

function sha256(parts: unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 24);
}

export function isOpportunityKind(value: unknown): value is OpportunityKind {
  return typeof value === 'string' && OPPORTUNITY_KINDS.some((k) => k === value);
}

export function isPlaybookMode(value: unknown): value is PlaybookMode {
  return value === 'shadow' || value === 'copilot' || value === 'autopilot';
}

export function deterministicCommitmentId(brandId: string, chatId: string, description: string): string {
  const normalized = description.trim().toLowerCase().replace(/\s+/g, ' ');
  return `cmt:${sha256([brandId, chatId, normalized])}`;
}

export function deterministicOpportunityId(
  kind: OpportunityKind,
  brandId: string,
  contactId: string,
  sourceRef: string
): string {
  return `opp:${kind}:${sha256([brandId, contactId, sourceRef])}`;
}

export function deterministicKnowledgeGapId(brandId: string, topic: string): string {
  const normalized = topic.trim().toLowerCase().replace(/\s+/g, ' ');
  return `gap:${sha256([brandId, normalized])}`;
}

export class ProactiveIntelligenceStore {
  private readonly db: Database;

  constructor({ dbPath = dataFilePath('proactiveIntelligence') }: { dbPath?: string } = {}) {
    if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
    this.db = openDatabase(dbPath);
    migrateOwnedDatabase(this.db, 'proactiveIntelligence', [
      {
        version: 1,
        name: 'proactive_intelligence_baseline',
        up: (db) => {
          db.run(`
            CREATE TABLE IF NOT EXISTS proactive_commitments (
              id TEXT PRIMARY KEY,
              brand_id TEXT NOT NULL,
              chat_id TEXT NOT NULL,
              contact_id TEXT NOT NULL,
              party TEXT NOT NULL,
              description TEXT NOT NULL,
              due_at INTEGER NOT NULL,
              due_inferred INTEGER NOT NULL DEFAULT 1,
              status TEXT NOT NULL DEFAULT 'open',
              source_message_id TEXT,
              created_at INTEGER NOT NULL,
              updated_at INTEGER NOT NULL,
              fulfilled_at INTEGER
            )
          `);
          db.run('CREATE INDEX IF NOT EXISTS idx_pcmt_brand_status_due ON proactive_commitments(brand_id, status, due_at)');
          db.run('CREATE INDEX IF NOT EXISTS idx_pcmt_chat_status ON proactive_commitments(brand_id, chat_id, status)');

          db.run(`
            CREATE TABLE IF NOT EXISTS proactive_opportunities (
              id TEXT PRIMARY KEY,
              brand_id TEXT NOT NULL,
              kind TEXT NOT NULL,
              chat_id TEXT NOT NULL,
              contact_id TEXT NOT NULL,
              source_ref TEXT NOT NULL,
              title TEXT NOT NULL,
              reason TEXT NOT NULL,
              suggested_message TEXT NOT NULL,
              estimated_value REAL NOT NULL DEFAULT 0,
              priority_score REAL NOT NULL DEFAULT 0,
              due_at INTEGER NOT NULL,
              expires_at INTEGER NOT NULL,
              state TEXT NOT NULL DEFAULT 'detected',
              playbook_mode TEXT NOT NULL DEFAULT 'copilot',
              draft_id TEXT,
              variant_id TEXT,
              outcome_reason TEXT,
              created_at INTEGER NOT NULL,
              updated_at INTEGER NOT NULL
            )
          `);
          db.run('CREATE INDEX IF NOT EXISTS idx_popp_brand_state_due ON proactive_opportunities(brand_id, state, priority_score DESC, due_at ASC)');
          db.run('CREATE INDEX IF NOT EXISTS idx_popp_contact_recent ON proactive_opportunities(brand_id, contact_id, updated_at)');

          db.run(`
            CREATE TABLE IF NOT EXISTS proactive_playbook_configs (
              brand_id TEXT NOT NULL,
              kind TEXT NOT NULL,
              mode TEXT NOT NULL DEFAULT 'copilot',
              weekly_cap INTEGER NOT NULL DEFAULT 2,
              updated_at INTEGER NOT NULL,
              PRIMARY KEY (brand_id, kind)
            )
          `);

          db.run(`
            CREATE TABLE IF NOT EXISTS proactive_knowledge_gaps (
              id TEXT PRIMARY KEY,
              brand_id TEXT NOT NULL,
              topic TEXT NOT NULL,
              sample_question TEXT NOT NULL,
              occurrence_count INTEGER NOT NULL DEFAULT 1,
              status TEXT NOT NULL DEFAULT 'open',
              proposed_answer TEXT,
              last_seen_at INTEGER NOT NULL,
              created_at INTEGER NOT NULL,
              updated_at INTEGER NOT NULL
            )
          `);
          db.run('CREATE INDEX IF NOT EXISTS idx_pgap_brand_status ON proactive_knowledge_gaps(brand_id, status, occurrence_count DESC)');

          db.run(`
            CREATE TABLE IF NOT EXISTS proactive_learning_stats (
              brand_id TEXT NOT NULL,
              kind TEXT NOT NULL,
              variant_id TEXT NOT NULL,
              impressions INTEGER NOT NULL DEFAULT 0,
              replies INTEGER NOT NULL DEFAULT 0,
              conversions INTEGER NOT NULL DEFAULT 0,
              opt_outs INTEGER NOT NULL DEFAULT 0,
              owner_rejections INTEGER NOT NULL DEFAULT 0,
              alpha REAL NOT NULL DEFAULT 1,
              beta REAL NOT NULL DEFAULT 1,
              updated_at INTEGER NOT NULL,
              PRIMARY KEY (brand_id, kind, variant_id)
            )
          `);
        },
      },
    ]);
  }

  close(): void {
    this.db.close();
  }

  // ---------------------------------------------------------------------------
  // Commitments
  // ---------------------------------------------------------------------------

  upsertCommitment(
    input: Omit<CommitmentRecord, 'id' | 'status' | 'createdAt' | 'updatedAt' | 'fulfilledAt'> & { now?: number }
  ): CommitmentRecord {
    const now = input.now ?? Date.now();
    const id = deterministicCommitmentId(input.brandId, input.chatId, input.description);
    this.db
      .query(
        `INSERT INTO proactive_commitments (
           id, brand_id, chat_id, contact_id, party, description,
           due_at, due_inferred, status, source_message_id, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           updated_at = excluded.updated_at,
           due_at = CASE WHEN proactive_commitments.status = 'open' THEN excluded.due_at ELSE proactive_commitments.due_at END`
      )
      .run(
        id,
        input.brandId,
        input.chatId,
        input.contactId,
        input.party,
        input.description.trim(),
        Math.round(input.dueAt),
        input.dueInferred ? 1 : 0,
        input.sourceMessageId ?? null,
        now,
        now
      );
    const saved = this.getCommitment(id);
    if (!saved) throw new Error(`Failed to persist commitment ${id}`);
    return saved;
  }

  getCommitment(id: string): CommitmentRecord | null {
    const row = this.db
      .query<Record<string, unknown>, [string]>('SELECT * FROM proactive_commitments WHERE id = ? LIMIT 1')
      .get(id);
    return row ? mapCommitment(row) : null;
  }

  listOpenCommitments(brandId: string, options: { chatId?: string; limit?: number } = {}): CommitmentRecord[] {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
    const rows = options.chatId
      ? this.db
          .query<Record<string, unknown>, [string, string, number]>(
            `SELECT * FROM proactive_commitments
             WHERE brand_id = ? AND chat_id = ? AND status IN ('open', 'reminded')
             ORDER BY due_at ASC LIMIT ?`
          )
          .all(brandId, options.chatId, limit)
      : this.db
          .query<Record<string, unknown>, [string, number]>(
            `SELECT * FROM proactive_commitments
             WHERE brand_id = ? AND status IN ('open', 'reminded')
             ORDER BY due_at ASC LIMIT ?`
          )
          .all(brandId, limit);
    return rows.map(mapCommitment).filter((r): r is CommitmentRecord => r !== null);
  }

  listDueCommitments(brandId: string, now = Date.now(), limit = 50): CommitmentRecord[] {
    const bounded = Math.min(Math.max(limit, 1), 200);
    const rows = this.db
      .query<Record<string, unknown>, [string, number, number]>(
        `SELECT * FROM proactive_commitments
         WHERE brand_id = ? AND status = 'open' AND due_at <= ?
         ORDER BY due_at ASC LIMIT ?`
      )
      .all(brandId, now, bounded);
    return rows.map(mapCommitment).filter((r): r is CommitmentRecord => r !== null);
  }

  fulfillCommitment(id: string, now = Date.now()): boolean {
    const res = this.db
      .query(
        `UPDATE proactive_commitments
         SET status = 'fulfilled', fulfilled_at = ?, updated_at = ?
         WHERE id = ? AND status IN ('open', 'reminded')`
      )
      .run(now, now, id);
    return res.changes === 1;
  }

  markCommitmentReminded(id: string, now = Date.now()): boolean {
    const res = this.db
      .query(
        `UPDATE proactive_commitments
         SET status = 'reminded', updated_at = ?
         WHERE id = ? AND status = 'open'`
      )
      .run(now, id);
    return res.changes === 1;
  }

  resolveCustomerCommitmentsOnInbound(brandId: string, chatId: string, cancelAll: boolean, now = Date.now()): number {
    const nextStatus: CommitmentStatus = cancelAll ? 'cancelled' : 'fulfilled';
    const res = this.db
      .query(
        `UPDATE proactive_commitments
         SET status = ?, fulfilled_at = CASE WHEN ? = 'fulfilled' THEN ? ELSE fulfilled_at END, updated_at = ?
         WHERE brand_id = ? AND chat_id = ? AND party = 'customer' AND status IN ('open', 'reminded')`
      )
      .run(nextStatus, nextStatus, now, now, brandId, chatId);
    return res.changes;
  }

  getCommitmentMetrics(brandId: string, now = Date.now()): CommitmentMetrics {
    const row = this.db
      .query<{ total: number; open_cnt: number; overdue_cnt: number; fulfilled_cnt: number }, [number, string]>(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN status IN ('open', 'reminded') THEN 1 ELSE 0 END) AS open_cnt,
           SUM(CASE WHEN status IN ('open', 'reminded') AND due_at < ? THEN 1 ELSE 0 END) AS overdue_cnt,
           SUM(CASE WHEN status = 'fulfilled' THEN 1 ELSE 0 END) AS fulfilled_cnt
         FROM proactive_commitments WHERE brand_id = ?`
      )
      .get(now, brandId);
    const total = row?.total ?? 0;
    const open = row?.open_cnt ?? 0;
    const overdue = row?.overdue_cnt ?? 0;
    const fulfilled = row?.fulfilled_cnt ?? 0;
    const resolvedDenominator = fulfilled + overdue;
    const promiseKeptRate = resolvedDenominator > 0 ? fulfilled / resolvedDenominator : 1;
    return { total, open, overdue, fulfilled, promiseKeptRate };
  }

  // ---------------------------------------------------------------------------
  // Playbook Configs
  // ---------------------------------------------------------------------------

  getPlaybookConfig(brandId: string, kind: OpportunityKind): PlaybookConfig {
    const row = this.db
      .query<{ mode: string; weekly_cap: number; updated_at: number }, [string, string]>(
        'SELECT mode, weekly_cap, updated_at FROM proactive_playbook_configs WHERE brand_id = ? AND kind = ? LIMIT 1'
      )
      .get(brandId, kind);
    return {
      brandId,
      kind,
      mode: row && isPlaybookMode(row.mode) ? row.mode : 'copilot',
      weeklyCap: row && Number.isSafeInteger(row.weekly_cap) && row.weekly_cap > 0 ? row.weekly_cap : DEFAULT_WEEKLY_CAP,
      updatedAt: row?.updated_at ?? 0,
    };
  }

  listPlaybookConfigs(brandId: string): PlaybookConfig[] {
    return OPPORTUNITY_KINDS.map((kind) => this.getPlaybookConfig(brandId, kind));
  }

  setPlaybookConfig(brandId: string, kind: OpportunityKind, mode: PlaybookMode, weeklyCap = DEFAULT_WEEKLY_CAP, now = Date.now()): PlaybookConfig {
    const safeCap = Math.min(Math.max(Math.round(weeklyCap), 1), 14);
    this.db
      .query(
        `INSERT INTO proactive_playbook_configs (brand_id, kind, mode, weekly_cap, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(brand_id, kind) DO UPDATE SET
           mode = excluded.mode,
           weekly_cap = excluded.weekly_cap,
           updated_at = excluded.updated_at`
      )
      .run(brandId, kind, mode, safeCap, now);
    return this.getPlaybookConfig(brandId, kind);
  }

  // ---------------------------------------------------------------------------
  // Opportunity Ledger
  // ---------------------------------------------------------------------------

  upsertOpportunity(
    input: Omit<
      ProactiveOpportunity,
      'id' | 'state' | 'playbookMode' | 'estimatedValue' | 'priorityScore' | 'draftId' | 'outcomeReason' | 'createdAt' | 'updatedAt'
    > & {
      estimatedValue?: number;
      priorityScore?: number;
      playbookMode?: PlaybookMode;
      now?: number;
    }
  ): ProactiveOpportunity {
    const now = input.now ?? Date.now();
    const id = deterministicOpportunityId(input.kind, input.brandId, input.contactId, input.sourceRef);
    const mode = input.playbookMode ?? this.getPlaybookConfig(input.brandId, input.kind).mode;
    this.db
      .query(
        `INSERT INTO proactive_opportunities (
           id, brand_id, kind, chat_id, contact_id, source_ref, title, reason,
           suggested_message, estimated_value, priority_score, due_at, expires_at,
           state, playbook_mode, variant_id, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'detected', ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           priority_score = CASE WHEN proactive_opportunities.state = 'detected' THEN excluded.priority_score ELSE proactive_opportunities.priority_score END,
           estimated_value = CASE WHEN proactive_opportunities.state = 'detected' THEN excluded.estimated_value ELSE proactive_opportunities.estimated_value END,
           expires_at = CASE WHEN proactive_opportunities.state = 'detected' THEN excluded.expires_at ELSE proactive_opportunities.expires_at END,
           updated_at = CASE WHEN proactive_opportunities.state = 'detected' THEN excluded.updated_at ELSE proactive_opportunities.updated_at END`
      )
      .run(
        id,
        input.brandId,
        input.kind,
        input.chatId,
        input.contactId,
        input.sourceRef,
        input.title.trim(),
        input.reason.trim(),
        input.suggestedMessage.trim(),
        Number.isFinite(input.estimatedValue) ? Math.max(0, input.estimatedValue ?? 0) : 0,
        Number.isFinite(input.priorityScore) ? input.priorityScore ?? 0 : 0,
        Math.round(input.dueAt),
        Math.round(input.expiresAt),
        mode,
        input.variantId ?? 'default',
        now,
        now
      );
    const saved = this.getOpportunity(id);
    if (!saved) throw new Error(`Failed to persist opportunity ${id}`);
    return saved;
  }

  getOpportunity(id: string): ProactiveOpportunity | null {
    const row = this.db
      .query<Record<string, unknown>, [string]>('SELECT * FROM proactive_opportunities WHERE id = ? LIMIT 1')
      .get(id);
    return row ? mapOpportunity(row) : null;
  }

  listOpportunities(brandId: string, options: { state?: OpportunityState; limit?: number } = {}): ProactiveOpportunity[] {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
    const rows = options.state
      ? this.db
          .query<Record<string, unknown>, [string, string, number]>(
            `SELECT * FROM proactive_opportunities
             WHERE brand_id = ? AND state = ?
             ORDER BY priority_score DESC, due_at ASC LIMIT ?`
          )
          .all(brandId, options.state, limit)
      : this.db
          .query<Record<string, unknown>, [string, number]>(
            `SELECT * FROM proactive_opportunities
             WHERE brand_id = ?
             ORDER BY updated_at DESC, priority_score DESC LIMIT ?`
          )
          .all(brandId, limit);
    return rows.map(mapOpportunity).filter((r): r is ProactiveOpportunity => r !== null);
  }

  countRecentOutreach(brandId: string, contactId: string, windowMs = 7 * 24 * 60 * 60_000, now = Date.now()): number {
    const since = now - Math.max(windowMs, 0);
    const row = this.db
      .query<{ cnt: number }, [string, string, number]>(
        `SELECT COUNT(*) AS cnt FROM proactive_opportunities
         WHERE brand_id = ? AND contact_id = ?
           AND state IN ('drafted', 'sent', 'replied', 'converted')
           AND updated_at >= ?`
      )
      .get(brandId, contactId, since);
    return row?.cnt ?? 0;
  }

  transitionOpportunity(
    id: string,
    nextState: OpportunityState,
    extra: { draftId?: string; outcomeReason?: string; variantId?: string } = {},
    now = Date.now()
  ): boolean {
    const res = this.db
      .query(
        `UPDATE proactive_opportunities
         SET state = ?,
             draft_id = COALESCE(?, draft_id),
             outcome_reason = COALESCE(?, outcome_reason),
             variant_id = COALESCE(?, variant_id),
             updated_at = ?
         WHERE id = ?`
      )
      .run(nextState, extra.draftId ?? null, extra.outcomeReason ?? null, extra.variantId ?? null, now, id);
    return res.changes === 1;
  }

  markContactOpportunitiesReplied(brandId: string, contactId: string, now = Date.now()): ProactiveOpportunity[] {
    const rows = this.db
      .query<Record<string, unknown>, [string, string]>(
        `SELECT * FROM proactive_opportunities
         WHERE brand_id = ? AND contact_id = ? AND state = 'sent'`
      )
      .all(brandId, contactId);
    const matched = rows.map(mapOpportunity).filter((r): r is ProactiveOpportunity => r !== null);
    if (matched.length > 0) {
      this.db
        .query(
          `UPDATE proactive_opportunities
           SET state = 'replied', outcome_reason = 'customer_replied', updated_at = ?
           WHERE brand_id = ? AND contact_id = ? AND state = 'sent'`
        )
        .run(now, brandId, contactId);
    }
    return matched;
  }

  expireStaleOpportunities(now = Date.now()): number {
    const res = this.db
      .query(
        `UPDATE proactive_opportunities
         SET state = 'expired', outcome_reason = 'ttl_expired', updated_at = ?
         WHERE state = 'detected' AND expires_at < ?`
      )
      .run(now, now);
    return res.changes;
  }

  getOutcomeMetrics(brandId: string): ProactiveOutcomeMetrics {
    const row = this.db
      .query<
        {
          total: number;
          sent_cnt: number;
          replied_cnt: number;
          converted_cnt: number;
          optout_cnt: number;
          dismissed_cnt: number;
        },
        [string]
      >(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN state IN ('sent', 'replied', 'converted', 'opted_out') THEN 1 ELSE 0 END) AS sent_cnt,
           SUM(CASE WHEN state IN ('replied', 'converted') THEN 1 ELSE 0 END) AS replied_cnt,
           SUM(CASE WHEN state = 'converted' THEN 1 ELSE 0 END) AS converted_cnt,
           SUM(CASE WHEN state = 'opted_out' THEN 1 ELSE 0 END) AS optout_cnt,
           SUM(CASE WHEN state = 'dismissed' THEN 1 ELSE 0 END) AS dismissed_cnt
         FROM proactive_opportunities WHERE brand_id = ?`
      )
      .get(brandId);
    const totalOpportunities = row?.total ?? 0;
    const sentCount = row?.sent_cnt ?? 0;
    const repliedCount = row?.replied_cnt ?? 0;
    const convertedCount = row?.converted_cnt ?? 0;
    const optOutCount = row?.optout_cnt ?? 0;
    const dismissedCount = row?.dismissed_cnt ?? 0;
    return {
      totalOpportunities,
      sentCount,
      repliedCount,
      convertedCount,
      optOutCount,
      dismissedCount,
      replyRate: sentCount > 0 ? repliedCount / sentCount : 0,
      conversionRate: sentCount > 0 ? convertedCount / sentCount : 0,
      optOutRate: sentCount > 0 ? optOutCount / sentCount : 0,
    };
  }

  // ---------------------------------------------------------------------------
  // Knowledge Gaps (Human-Gated)
  // ---------------------------------------------------------------------------

  recordKnowledgeGap(input: {
    brandId: string;
    topic: string;
    sampleQuestion: string;
    proposedAnswer?: string;
    now?: number;
  }): KnowledgeGapRecord {
    const now = input.now ?? Date.now();
    const id = deterministicKnowledgeGapId(input.brandId, input.topic);
    this.db
      .query(
        `INSERT INTO proactive_knowledge_gaps (
           id, brand_id, topic, sample_question, occurrence_count, status,
           proposed_answer, last_seen_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, 1, 'open', ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           occurrence_count = proactive_knowledge_gaps.occurrence_count + 1,
           sample_question = excluded.sample_question,
           proposed_answer = COALESCE(excluded.proposed_answer, proactive_knowledge_gaps.proposed_answer),
           last_seen_at = excluded.last_seen_at,
           updated_at = excluded.updated_at`
      )
      .run(
        id,
        input.brandId,
        input.topic.trim().slice(0, 160),
        input.sampleQuestion.trim().slice(0, 500),
        input.proposedAnswer?.trim() ?? null,
        now,
        now,
        now
      );
    const saved = this.db
      .query<Record<string, unknown>, [string]>('SELECT * FROM proactive_knowledge_gaps WHERE id = ? LIMIT 1')
      .get(id);
    const mapped = saved ? mapKnowledgeGap(saved) : null;
    if (!mapped) throw new Error(`Failed to persist knowledge gap ${id}`);
    return mapped;
  }

  listKnowledgeGaps(brandId: string, status: 'open' | 'approved' | 'dismissed' = 'open', limit = 20): KnowledgeGapRecord[] {
    const bounded = Math.min(Math.max(limit, 1), 100);
    const rows = this.db
      .query<Record<string, unknown>, [string, string, number]>(
        `SELECT * FROM proactive_knowledge_gaps
         WHERE brand_id = ? AND status = ?
         ORDER BY occurrence_count DESC, last_seen_at DESC LIMIT ?`
      )
      .all(brandId, status, bounded);
    return rows.map(mapKnowledgeGap).filter((r): r is KnowledgeGapRecord => r !== null);
  }

  resolveKnowledgeGap(id: string, status: 'approved' | 'dismissed', now = Date.now()): boolean {
    const res = this.db
      .query('UPDATE proactive_knowledge_gaps SET status = ?, updated_at = ? WHERE id = ? AND status = \'open\'')
      .run(status, now, id);
    return res.changes === 1;
  }

  // ---------------------------------------------------------------------------
  // Bandit / Learning Stats
  // ---------------------------------------------------------------------------

  recordArmOutcome(input: {
    brandId: string;
    kind: OpportunityKind;
    variantId: string;
    outcome: 'impression' | 'replied' | 'converted' | 'opted_out' | 'owner_rejected';
    now?: number;
  }): BanditArmStats {
    const now = input.now ?? Date.now();
    this.db
      .query(
        `INSERT INTO proactive_learning_stats (
           brand_id, kind, variant_id, impressions, replies, conversions, opt_outs, owner_rejections, alpha, beta, updated_at
         ) VALUES (?, ?, ?, 0, 0, 0, 0, 0, 1, 1, ?)
         ON CONFLICT(brand_id, kind, variant_id) DO NOTHING`
      )
      .run(input.brandId, input.kind, input.variantId, now);

    const col =
      input.outcome === 'impression'
        ? 'impressions = impressions + 1, beta = beta + 0.1'
        : input.outcome === 'replied'
          ? 'replies = replies + 1, alpha = alpha + 1.0'
          : input.outcome === 'converted'
            ? 'conversions = conversions + 1, alpha = alpha + 2.0'
            : input.outcome === 'opted_out'
              ? 'opt_outs = opt_outs + 1, beta = beta + 3.0'
              : 'owner_rejections = owner_rejections + 1, beta = beta + 1.5';

    this.db
      .query(
        `UPDATE proactive_learning_stats SET ${col}, updated_at = ?
         WHERE brand_id = ? AND kind = ? AND variant_id = ?`
      )
      .run(now, input.brandId, input.kind, input.variantId);

    const row = this.db
      .query<Record<string, unknown>, [string, string, string]>(
        'SELECT * FROM proactive_learning_stats WHERE brand_id = ? AND kind = ? AND variant_id = ? LIMIT 1'
      )
      .get(input.brandId, input.kind, input.variantId);
    const mapped = row ? mapBanditArm(row) : null;
    if (!mapped) throw new Error('Failed to load bandit arm stats');
    return mapped;
  }

  listBanditStats(brandId: string, kind?: OpportunityKind): BanditArmStats[] {
    const rows = kind
      ? this.db
          .query<Record<string, unknown>, [string, string]>(
            'SELECT * FROM proactive_learning_stats WHERE brand_id = ? AND kind = ? ORDER BY alpha / (alpha + beta) DESC'
          )
          .all(brandId, kind)
      : this.db
          .query<Record<string, unknown>, [string]>(
            'SELECT * FROM proactive_learning_stats WHERE brand_id = ? ORDER BY kind ASC, alpha / (alpha + beta) DESC'
          )
          .all(brandId);
    return rows.map(mapBanditArm).filter((r): r is BanditArmStats => r !== null);
  }
}

function mapCommitment(row: Record<string, unknown>): CommitmentRecord | null {
  if (
    typeof row.id !== 'string' ||
    typeof row.brand_id !== 'string' ||
    typeof row.chat_id !== 'string' ||
    typeof row.contact_id !== 'string' ||
    (row.party !== 'agent' && row.party !== 'customer') ||
    typeof row.description !== 'string' ||
    typeof row.due_at !== 'number' ||
    !isCommitmentStatus(row.status) ||
    typeof row.created_at !== 'number' ||
    typeof row.updated_at !== 'number'
  ) {
    return null;
  }
  return {
    id: row.id,
    brandId: row.brand_id,
    chatId: row.chat_id,
    contactId: row.contact_id,
    party: row.party,
    description: row.description,
    dueAt: row.due_at,
    dueInferred: row.due_inferred === 1,
    status: row.status,
    sourceMessageId: typeof row.source_message_id === 'string' ? row.source_message_id : undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    fulfilledAt: typeof row.fulfilled_at === 'number' ? row.fulfilled_at : undefined,
  };
}

function mapOpportunity(row: Record<string, unknown>): ProactiveOpportunity | null {
  if (
    typeof row.id !== 'string' ||
    typeof row.brand_id !== 'string' ||
    !isOpportunityKind(row.kind) ||
    typeof row.chat_id !== 'string' ||
    typeof row.contact_id !== 'string' ||
    typeof row.source_ref !== 'string' ||
    typeof row.title !== 'string' ||
    typeof row.reason !== 'string' ||
    typeof row.suggested_message !== 'string' ||
    typeof row.due_at !== 'number' ||
    typeof row.expires_at !== 'number' ||
    !isOpportunityState(row.state) ||
    !isPlaybookMode(row.playbook_mode) ||
    typeof row.created_at !== 'number' ||
    typeof row.updated_at !== 'number'
  ) {
    return null;
  }
  return {
    id: row.id,
    brandId: row.brand_id,
    kind: row.kind,
    chatId: row.chat_id,
    contactId: row.contact_id,
    sourceRef: row.source_ref,
    title: row.title,
    reason: row.reason,
    suggestedMessage: row.suggested_message,
    estimatedValue: typeof row.estimated_value === 'number' ? row.estimated_value : 0,
    priorityScore: typeof row.priority_score === 'number' ? row.priority_score : 0,
    dueAt: row.due_at,
    expiresAt: row.expires_at,
    state: row.state,
    playbookMode: row.playbook_mode,
    draftId: typeof row.draft_id === 'string' ? row.draft_id : undefined,
    variantId: typeof row.variant_id === 'string' ? row.variant_id : undefined,
    outcomeReason: typeof row.outcome_reason === 'string' ? row.outcome_reason : undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapKnowledgeGap(row: Record<string, unknown>): KnowledgeGapRecord | null {
  if (
    typeof row.id !== 'string' ||
    typeof row.brand_id !== 'string' ||
    typeof row.topic !== 'string' ||
    typeof row.sample_question !== 'string' ||
    typeof row.occurrence_count !== 'number' ||
    (row.status !== 'open' && row.status !== 'approved' && row.status !== 'dismissed') ||
    typeof row.last_seen_at !== 'number' ||
    typeof row.created_at !== 'number' ||
    typeof row.updated_at !== 'number'
  ) {
    return null;
  }
  return {
    id: row.id,
    brandId: row.brand_id,
    topic: row.topic,
    sampleQuestion: row.sample_question,
    occurrenceCount: row.occurrence_count,
    status: row.status,
    proposedAnswer: typeof row.proposed_answer === 'string' ? row.proposed_answer : undefined,
    lastSeenAt: row.last_seen_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapBanditArm(row: Record<string, unknown>): BanditArmStats | null {
  if (
    typeof row.brand_id !== 'string' ||
    !isOpportunityKind(row.kind) ||
    typeof row.variant_id !== 'string' ||
    typeof row.impressions !== 'number' ||
    typeof row.replies !== 'number' ||
    typeof row.conversions !== 'number' ||
    typeof row.opt_outs !== 'number' ||
    typeof row.owner_rejections !== 'number' ||
    typeof row.alpha !== 'number' ||
    typeof row.beta !== 'number' ||
    typeof row.updated_at !== 'number'
  ) {
    return null;
  }
  return {
    brandId: row.brand_id,
    kind: row.kind,
    variantId: row.variant_id,
    impressions: row.impressions,
    replies: row.replies,
    conversions: row.conversions,
    optOuts: row.opt_outs,
    ownerRejections: row.owner_rejections,
    alpha: row.alpha,
    beta: row.beta,
    updatedAt: row.updated_at,
  };
}
