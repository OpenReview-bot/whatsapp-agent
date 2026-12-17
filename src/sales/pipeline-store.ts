import type { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { addColumnIfMissing, migrateOwnedDatabase } from '../persistence/sqlite/migrations';
import { isMetaTemplateName } from '../domain/meta-template-name';
import {
  isBuyingSignal,
  isObjectionType,
  isSalesDialect,
  isSalesPersonaStyle,
  isSalesStage,
  type BuyingSignal,
  type SalesDealState,
  type SalesDialect,
  type SalesPersonaStyle,
  type SalesPipelineMetrics,
  type SalesPlaybookConfig,
  type SalesStage
} from './types';
import { openDatabase } from '../persistence/sqlite/datastore';
import { dataFilePath } from '../persistence/sqlite/data-files';
import { sqliteTransaction } from '../domain/sqlite-values';
import {
  assertConcreteNextAction,
  INITIAL_STAGE,
  InvalidQualificationError,
  isLegalTransition,
  isQualified,
  isTerminalStage,
  mergeQualification,
  parseQualification,
  StageTransitionError
} from './stage-machine';
import type { SalesQualification, SalesStageTransition } from './types';

export { StageTransitionError, VacuousNextActionError, InvalidQualificationError } from './stage-machine';

const STAGE_CHECK = `CHECK (stage IN ('discovery', 'value_framing', 'objection_handling', 'closing', 'post_sale', 'lost'))`;
const STAGE_SANITIZE = `CASE WHEN stage IN ('discovery', 'value_framing', 'objection_handling', 'closing', 'post_sale', 'lost') THEN stage ELSE 'discovery' END`;

function safeParseSignals(raw: string): BuyingSignal[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(isBuyingSignal) : [];
  } catch {
    return [];
  }
}

function safeParseSkus(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function checkedStage(raw: string): SalesStage {
  return isSalesStage(raw) ? raw : 'discovery';
}

interface RawDealRow {
  brand_id: string;
  chat_id: string;
  stage: string;
  intent_score: number;
  detected_signals_json: string;
  active_objection: string | null;
  recommended_skus_json: string;
  quoted_total_cents: number | null;
  discount_applied_pct: number;
  next_best_action: string;
  qualification_json: string;
  turn_count: number;
  last_updated_at: number;
}

interface RawTransitionRow {
  brand_id: string;
  chat_id: string;
  from_stage: string | null;
  to_stage: string;
  reason: string;
  actor: string;
  at: number;
}

function safeParseQualification(raw: string): SalesQualification {
  try {
    return parseQualification(JSON.parse(raw)) ?? {};
  } catch {
    return {};
  }
}

function rowToDeal(row: RawDealRow): SalesDealState {
  const qualification = safeParseQualification(row.qualification_json);
  return {
    brandId: row.brand_id,
    chatId: row.chat_id,
    stage: checkedStage(row.stage),
    intentScore: row.intent_score,
    detectedSignals: safeParseSignals(row.detected_signals_json),
    activeObjection: isObjectionType(row.active_objection) ? row.active_objection : undefined,
    recommendedSkus: safeParseSkus(row.recommended_skus_json),
    quotedTotalCents: row.quoted_total_cents ?? undefined,
    discountAppliedPct: row.discount_applied_pct,
    nextBestAction: row.next_best_action,
    qualification,
    qualified: isQualified(qualification),
    turnCount: row.turn_count,
    lastUpdatedAt: row.last_updated_at
  };
}

interface RawConfigRow {
  brand_id: string;
  enabled: number;
  persona_style: string;
  dialect: string;
  max_discount_pct: number;
  require_approval_above_cents: number;
  auto_followup_hours: number;
  followup_template: string;
  value_proposition: string;
  guarantee_statement: string;
  updated_at: number;
}

export class InvalidSalesConfigError extends Error {}

export function defaultPlaybookConfig(brandId: string): SalesPlaybookConfig {
  return {
    brandId,
    enabled: false,
    personaStyle: 'consultative_closer',
    dialect: 'ar-EG',
    maxDiscountPct: 10,
    requireApprovalAboveCents: 500_000,
    autoFollowUpHours: 24,
    followUpTemplate: '',
    valueProposition: 'نساعدك تختار أنسب حل لاحتياجك بأعلى قيمة وأسرع تنفيذ.',
    guaranteeStatement: 'ضمان استبدال واسترجاع واضح لو المنتج مش مطابق للمواصفات.',
    updatedAt: 0
  };
}

export class SalesPipelineStore {
  private readonly db: Database;

  constructor({ dbPath = dataFilePath('salesPipeline') }: { dbPath?: string } = {}) {
    if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
    this.db = openDatabase(dbPath);
    migrateOwnedDatabase(this.db, 'sales.pipeline', [
      { version: 1, name: 'baseline', up: () => this.createBaselineSchema() },
      { version: 2, name: 'stage-machine', up: () => this.createStageMachineSchema() }
    ]);
  }

  /**
   * #460: rebuild sales_deals with a stage CHECK backstop (the transition graph
   * in stage-machine.ts stays the enforcement layer) and BANT qualification
   * storage, plus the append-only stage-transition history. Legacy rows with a
   * stage outside the enum land at discovery, matching checkedStage reads.
   */
  private createStageMachineSchema() {
    this.db.run('ALTER TABLE sales_deals RENAME TO sales_deals_v1');
    this.db.run(`
      CREATE TABLE sales_deals (
        brand_id TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        stage TEXT NOT NULL ${STAGE_CHECK},
        intent_score INTEGER NOT NULL,
        detected_signals_json TEXT NOT NULL,
        active_objection TEXT,
        recommended_skus_json TEXT NOT NULL,
        quoted_total_cents INTEGER,
        discount_applied_pct INTEGER NOT NULL DEFAULT 0,
        next_best_action TEXT NOT NULL,
        qualification_json TEXT NOT NULL DEFAULT '{}',
        turn_count INTEGER NOT NULL DEFAULT 1,
        last_updated_at INTEGER NOT NULL,
        PRIMARY KEY (brand_id, chat_id)
      )
    `);
    this.db.run(`
      INSERT INTO sales_deals (
        brand_id, chat_id, stage, intent_score, detected_signals_json, active_objection,
        recommended_skus_json, quoted_total_cents, discount_applied_pct, next_best_action,
        qualification_json, turn_count, last_updated_at
      )
      SELECT brand_id, chat_id, ${STAGE_SANITIZE}, intent_score, detected_signals_json, active_objection,
        recommended_skus_json, quoted_total_cents, discount_applied_pct, next_best_action,
        '{}', turn_count, last_updated_at
      FROM sales_deals_v1
    `);
    this.db.run('DROP TABLE sales_deals_v1');
    this.db.run('CREATE INDEX IF NOT EXISTS idx_sales_deals_brand ON sales_deals(brand_id, last_updated_at DESC)');
    this.db.run(`
      CREATE TABLE IF NOT EXISTS sales_stage_transitions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        brand_id TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        from_stage TEXT,
        to_stage TEXT NOT NULL,
        reason TEXT NOT NULL DEFAULT '',
        actor TEXT NOT NULL DEFAULT 'system',
        at INTEGER NOT NULL
      )
    `);
    this.db.run(
      'CREATE INDEX IF NOT EXISTS idx_sales_stage_transitions_deal ON sales_stage_transitions(brand_id, chat_id, at)'
    );
    this.db.run(`
      INSERT INTO sales_stage_transitions (brand_id, chat_id, from_stage, to_stage, reason, actor, at)
      SELECT brand_id, chat_id, NULL, stage, 'backfilled at schema v2', 'system', last_updated_at FROM sales_deals
    `);
  }

  /** The schema as releases up to 1.9 created it; safe to run on any of their databases. */
  private createBaselineSchema() {
    this.db.run(`
      CREATE TABLE IF NOT EXISTS sales_deals (
        brand_id TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        stage TEXT NOT NULL,
        intent_score INTEGER NOT NULL,
        detected_signals_json TEXT NOT NULL,
        active_objection TEXT,
        recommended_skus_json TEXT NOT NULL,
        quoted_total_cents INTEGER,
        discount_applied_pct INTEGER NOT NULL DEFAULT 0,
        next_best_action TEXT NOT NULL,
        turn_count INTEGER NOT NULL DEFAULT 1,
        last_updated_at INTEGER NOT NULL,
        PRIMARY KEY (brand_id, chat_id)
      )
    `);
    this.db.run('CREATE INDEX IF NOT EXISTS idx_sales_deals_brand ON sales_deals(brand_id, last_updated_at DESC)');
    this.db.run(`
      CREATE TABLE IF NOT EXISTS sales_configs (
        brand_id TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL DEFAULT 0,
        persona_style TEXT NOT NULL,
        dialect TEXT NOT NULL,
        max_discount_pct INTEGER NOT NULL,
        require_approval_above_cents INTEGER NOT NULL,
        auto_followup_hours INTEGER NOT NULL,
        value_proposition TEXT NOT NULL,
        guarantee_statement TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        followup_template TEXT NOT NULL DEFAULT ''
      )
    `);
    addColumnIfMissing(this.db, 'sales_configs', 'followup_template', "followup_template TEXT NOT NULL DEFAULT ''");
  }

  getConfig(brandId: string): SalesPlaybookConfig {
    const row = this.db
      .query<RawConfigRow, [string]>('SELECT * FROM sales_configs WHERE brand_id=? LIMIT 1')
      .get(brandId);
    if (!row) return defaultPlaybookConfig(brandId);
    const style: SalesPersonaStyle = isSalesPersonaStyle(row.persona_style) ? row.persona_style : 'consultative_closer';
    const dialect: SalesDialect = isSalesDialect(row.dialect) ? row.dialect : 'ar-EG';
    return {
      brandId: row.brand_id,
      enabled: row.enabled === 1,
      personaStyle: style,
      dialect,
      maxDiscountPct: row.max_discount_pct,
      requireApprovalAboveCents: row.require_approval_above_cents,
      autoFollowUpHours: row.auto_followup_hours,
      followUpTemplate: row.followup_template,
      valueProposition: row.value_proposition,
      guaranteeStatement: row.guarantee_statement,
      updatedAt: row.updated_at
    };
  }

  saveConfig(brandId: string, patch: Partial<Omit<SalesPlaybookConfig, 'brandId' | 'updatedAt'>>): SalesPlaybookConfig {
    // An empty name clears the setting.
    if (patch.followUpTemplate && !isMetaTemplateName(patch.followUpTemplate)) {
      throw new InvalidSalesConfigError('followUpTemplate must be a Meta template name');
    }
    const current = this.getConfig(brandId);
    const next: SalesPlaybookConfig = {
      ...current,
      ...patch,
      brandId,
      maxDiscountPct: Math.max(0, Math.min(50, Math.round(patch.maxDiscountPct ?? current.maxDiscountPct))),
      requireApprovalAboveCents: Math.max(0, Math.round(patch.requireApprovalAboveCents ?? current.requireApprovalAboveCents)),
      autoFollowUpHours: Math.max(1, Math.min(168, Math.round(patch.autoFollowUpHours ?? current.autoFollowUpHours))),
      updatedAt: Date.now()
    };
    this.db
      .query(
        `INSERT INTO sales_configs (
          brand_id, enabled, persona_style, dialect, max_discount_pct,
          require_approval_above_cents, auto_followup_hours, followup_template, value_proposition, guarantee_statement, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(brand_id) DO UPDATE SET
          enabled=excluded.enabled,
          persona_style=excluded.persona_style,
          dialect=excluded.dialect,
          max_discount_pct=excluded.max_discount_pct,
          require_approval_above_cents=excluded.require_approval_above_cents,
          auto_followup_hours=excluded.auto_followup_hours,
          followup_template=excluded.followup_template,
          value_proposition=excluded.value_proposition,
          guarantee_statement=excluded.guarantee_statement,
          updated_at=excluded.updated_at`
      )
      .run(
        next.brandId,
        next.enabled ? 1 : 0,
        next.personaStyle,
        next.dialect,
        next.maxDiscountPct,
        next.requireApprovalAboveCents,
        next.autoFollowUpHours,
        next.followUpTemplate,
        next.valueProposition,
        next.guaranteeStatement,
        next.updatedAt
      );
    return next;
  }

  getDeal(brandId: string, chatId: string): SalesDealState | null {
    const row = this.db
      .query<RawDealRow, [string, string]>('SELECT * FROM sales_deals WHERE brand_id=? AND chat_id=? LIMIT 1')
      .get(brandId, chatId);
    return row ? rowToDeal(row) : null;
  }

  /**
   * #460: the only deal writer. Stage moves must satisfy the transition graph
   * against the stored stage (new deals start from discovery); illegal moves
   * throw a StageTransitionError carrying the teaching payload and persist
   * nothing. Same-stage writes update the other fields without a history row.
   */
  upsertDeal(
    deal: Omit<SalesDealState, 'lastUpdatedAt' | 'turnCount' | 'qualified' | 'qualification'> & {
      turnCount?: number;
      qualification?: SalesQualification;
    },
    opts: { actor?: string; reason?: string } = {}
  ): SalesDealState {
    assertConcreteNextAction(deal.nextBestAction);
    const qualificationPatch = parseQualification(deal.qualification);
    if (qualificationPatch === null) throw new InvalidQualificationError();
    return sqliteTransaction(this.db, 'immediate', () => {
      const existing = this.getDeal(deal.brandId, deal.chatId);
      const fromStage: SalesStage = existing?.stage ?? INITIAL_STAGE;
      if (!isLegalTransition(fromStage, deal.stage)) {
        throw new StageTransitionError(fromStage, deal.stage);
      }
      const qualification = mergeQualification(existing?.qualification ?? {}, qualificationPatch);
      const clampedScore = Math.max(0, Math.min(100, Math.round(deal.intentScore)));
      const next: SalesDealState = {
        ...deal,
        qualification,
        qualified: isQualified(qualification),
        intentScore: clampedScore,
        turnCount: deal.turnCount ?? (existing ? existing.turnCount + 1 : 1),
        lastUpdatedAt: Date.now()
      };
      this.db
        .query(
          `INSERT INTO sales_deals (
            brand_id, chat_id, stage, intent_score, detected_signals_json, active_objection,
            recommended_skus_json, quoted_total_cents, discount_applied_pct, next_best_action,
            qualification_json, turn_count, last_updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(brand_id, chat_id) DO UPDATE SET
            stage=excluded.stage,
            intent_score=excluded.intent_score,
            detected_signals_json=excluded.detected_signals_json,
            active_objection=excluded.active_objection,
            recommended_skus_json=excluded.recommended_skus_json,
            quoted_total_cents=excluded.quoted_total_cents,
            discount_applied_pct=excluded.discount_applied_pct,
            next_best_action=excluded.next_best_action,
            qualification_json=excluded.qualification_json,
            turn_count=excluded.turn_count,
            last_updated_at=excluded.last_updated_at`
        )
        .run(
          next.brandId,
          next.chatId,
          next.stage,
          next.intentScore,
          JSON.stringify([...new Set(next.detectedSignals)].slice(0, 16)),
          next.activeObjection ?? null,
          JSON.stringify([...new Set(next.recommendedSkus)].slice(0, 20)),
          next.quotedTotalCents ?? null,
          Math.max(0, Math.min(90, Math.round(next.discountAppliedPct))),
          next.nextBestAction,
          JSON.stringify(next.qualification),
          next.turnCount,
          next.lastUpdatedAt
        );
      if (!existing || existing.stage !== next.stage) {
        this.recordTransition(next.brandId, next.chatId, existing?.stage ?? null, next.stage, opts);
      }
      return next;
    });
  }

  private recordTransition(
    brandId: string,
    chatId: string,
    fromStage: SalesStage | null,
    toStage: SalesStage,
    opts: { actor?: string; reason?: string }
  ): void {
    this.db
      .query(
        'INSERT INTO sales_stage_transitions (brand_id, chat_id, from_stage, to_stage, reason, actor, at) VALUES (?, ?, ?, ?, ?, ?, ?)'
      )
      .run(brandId, chatId, fromStage, toStage, (opts.reason ?? '').slice(0, 300), opts.actor ?? 'system', Date.now());
  }

  /** Owner-only escape from a terminal stage (#460); model writes can never do this. */
  reopenDeal(brandId: string, chatId: string, reason: string): SalesDealState {
    return sqliteTransaction(this.db, 'immediate', () => {
      const existing = this.getDeal(brandId, chatId);
      if (!existing) throw new Error('Sales deal not found');
      if (!isTerminalStage(existing.stage)) throw new StageTransitionError(existing.stage, INITIAL_STAGE);
      const now = Date.now();
      this.db
        .query('UPDATE sales_deals SET stage=?, last_updated_at=? WHERE brand_id=? AND chat_id=?')
        .run(INITIAL_STAGE, now, brandId, chatId);
      this.recordTransition(brandId, chatId, existing.stage, INITIAL_STAGE, { actor: 'owner', reason });
      return { ...existing, stage: INITIAL_STAGE, lastUpdatedAt: now };
    });
  }

  listStageTransitions(brandId: string, chatId: string, limit = 100): SalesStageTransition[] {
    const bounded = Math.max(1, Math.min(limit, 500));
    const rows = this.db
      .query<RawTransitionRow, [string, string, number]>(
        'SELECT * FROM sales_stage_transitions WHERE brand_id=? AND chat_id=? ORDER BY at ASC, id ASC LIMIT ?'
      )
      .all(brandId, chatId, bounded);
    return rows.map((row) => ({
      brandId: row.brand_id,
      chatId: row.chat_id,
      fromStage: row.from_stage && isSalesStage(row.from_stage) ? row.from_stage : null,
      toStage: checkedStage(row.to_stage),
      reason: row.reason,
      actor: row.actor,
      at: row.at
    }));
  }

  listPipeline(brandId: string, limit = 100): SalesDealState[] {
    const bounded = Math.max(1, Math.min(limit, 500));
    const rows = this.db
      .query<RawDealRow, [string, number]>(
        'SELECT * FROM sales_deals WHERE brand_id=? ORDER BY last_updated_at DESC LIMIT ?'
      )
      .all(brandId, bounded);
    return rows.map(rowToDeal);
  }

  getMetrics(brandId: string): SalesPipelineMetrics {
    const deals = this.listPipeline(brandId, 500);
    const byStage: Record<SalesStage, number> = {
      discovery: 0,
      value_framing: 0,
      objection_handling: 0,
      closing: 0,
      post_sale: 0,
      lost: 0
    };
    let scoreSum = 0;
    let totalQuotedCents = 0;
    let qualifiedDeals = 0;

    for (const deal of deals) {
      byStage[deal.stage] += 1;
      scoreSum += deal.intentScore;
      if (deal.qualified) qualifiedDeals += 1;
      if (deal.quotedTotalCents && deal.stage !== 'lost') {
        totalQuotedCents += deal.quotedTotalCents;
      }
    }

    return {
      totalDeals: deals.length,
      avgIntentScore: deals.length ? Math.round(scoreSum / deals.length) : 0,
      totalQuotedCents,
      byStage,
      qualifiedDeals,
      qualificationRate: deals.length ? qualifiedDeals / deals.length : 0
    };
  }

  close(): void {
    this.db.close();
  }
}
