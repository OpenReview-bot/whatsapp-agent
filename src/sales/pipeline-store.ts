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
  turn_count: number;
  last_updated_at: number;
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
    migrateOwnedDatabase(this.db, 'sales.pipeline', [{ version: 1, name: 'baseline', up: () => this.createBaselineSchema() }]);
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
    if (!row) return null;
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
      turnCount: row.turn_count,
      lastUpdatedAt: row.last_updated_at
    };
  }

  upsertDeal(deal: Omit<SalesDealState, 'lastUpdatedAt' | 'turnCount'> & { turnCount?: number }): SalesDealState {
    const existing = this.getDeal(deal.brandId, deal.chatId);
    const clampedScore = Math.max(0, Math.min(100, Math.round(deal.intentScore)));
    const next: SalesDealState = {
      ...deal,
      intentScore: clampedScore,
      turnCount: deal.turnCount ?? (existing ? existing.turnCount + 1 : 1),
      lastUpdatedAt: Date.now()
    };
    this.db
      .query(
        `INSERT INTO sales_deals (
          brand_id, chat_id, stage, intent_score, detected_signals_json, active_objection,
          recommended_skus_json, quoted_total_cents, discount_applied_pct, next_best_action, turn_count, last_updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(brand_id, chat_id) DO UPDATE SET
          stage=excluded.stage,
          intent_score=excluded.intent_score,
          detected_signals_json=excluded.detected_signals_json,
          active_objection=excluded.active_objection,
          recommended_skus_json=excluded.recommended_skus_json,
          quoted_total_cents=excluded.quoted_total_cents,
          discount_applied_pct=excluded.discount_applied_pct,
          next_best_action=excluded.next_best_action,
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
        next.turnCount,
        next.lastUpdatedAt
      );
    return next;
  }

  listPipeline(brandId: string, limit = 100): SalesDealState[] {
    const bounded = Math.max(1, Math.min(limit, 500));
    const rows = this.db
      .query<RawDealRow, [string, number]>(
        'SELECT * FROM sales_deals WHERE brand_id=? ORDER BY last_updated_at DESC LIMIT ?'
      )
      .all(brandId, bounded);
    return rows.map((row) => ({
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
      turnCount: row.turn_count,
      lastUpdatedAt: row.last_updated_at
    }));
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

    for (const deal of deals) {
      byStage[deal.stage] += 1;
      scoreSum += deal.intentScore;
      if (deal.quotedTotalCents && deal.stage !== 'lost') {
        totalQuotedCents += deal.quotedTotalCents;
      }
    }

    return {
      totalDeals: deals.length,
      avgIntentScore: deals.length ? Math.round(scoreSum / deals.length) : 0,
      totalQuotedCents,
      byStage
    };
  }

  close(): void {
    this.db.close();
  }
}
