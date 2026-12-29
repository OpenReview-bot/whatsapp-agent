import { parseDeliveryEstimate, storedDeliveryEstimate, type DeliveryEstimateWindow } from './delivery-estimate';
import type { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { migratePipelineSchema } from './pipeline-schema';
import { isMetaTemplateName } from '../domain/meta-template-name';
import { logEvent } from '../observability/safe-log';
import { resolveFollowUpConfigWarning } from './followup-config-warning';
import { sqliteTransaction } from '../domain/sqlite-values';
import {
  isSalesDialect,
  isSalesPersonaStyle,
  isSalesStage,
  type LossReason,
  type PipelineSettings,
  type SalesDialect,
  type SalesPersonaStyle,
  type SalesPlaybookConfig,
  type SalesPlaybookConfigView,
} from './types';
import { openDatabase } from '../persistence/sqlite/datastore';
import { dataFilePath } from '../persistence/sqlite/data-files';
import type { PromptStamp } from '../domain/types';
import type { PromptVersionStore } from '../prompts/prompt-versions';
import { resolveTurnPrompt, serializeSalesPrompt } from '../prompts/wiring';


import {
  defaultPipelineSettings,
  isLossCategory,
  normalizeCurrency,
  DEFAULT_LOSS_REASONS,
  type AtRiskCode,
  type RadarAlertSeverity,
} from './pipeline-intelligence';
import {
  InvalidDealFieldError,
  InvalidPipelineSettingsError,
  InvalidSalesConfigError,
  type PipelineSettingsPatch,
  type RadarAlertEventKind,
  type RadarAlertEventRecord,
  type RadarAlertRecord,
  type RawConfigRow,
  type RawRadarAlertEventRow,
  type RawRadarAlertRow,
  defaultPlaybookConfig,
  rowToRadarAlert,
  rowToRadarAlertEvent,
  safeParseJson,
} from './pipeline-rows';

/**
 * The sales pipeline store's database, playbook config, pipeline settings,
 * radar alerts and loss taxonomy. SalesPipelineDeals and SalesPipelineStore
 * build on it.
 */
export class SalesPipelineCore {
  protected readonly db: Database;
  /** #459: when wired, sales text lives in campaign prompt versions; edits become drafts. */
  protected promptVersions?: PromptVersionStore;
  protected lastCampaignDraftId?: string;

  setPromptVersionStore(store: PromptVersionStore): void {
    this.promptVersions = store;
  }

  /** #459: the prompt stamp a sales turn for this brand runs under, when versions are wired. */
  promptStampFor(brandId: string): PromptStamp | undefined {
    if (!this.promptVersions) return undefined;
    this.ensureCampaignSeeded(brandId, this.readConfigRow(brandId));
    return resolveTurnPrompt(this.promptVersions, brandId, { platformText: '' }).stamp;
  }

  /** #459: the campaign draft the last saveConfig created, for operator surfaces. */
  getCampaignDraftId(): string | undefined {
    return this.lastCampaignDraftId;
  }

  protected ensureCampaignSeeded(brandId: string, config: SalesPlaybookConfig): void {
    if (!this.promptVersions) return;
    if (this.promptVersions.listVersions(brandId, 'campaign').length > 0) return;
    const version = this.promptVersions.createVersion({
      scopeId: brandId,
      layer: 'campaign',
      content: serializeSalesPrompt(config),
    });
    this.promptVersions.movePointer({ scopeId: brandId, layer: 'campaign', versionId: version.id });
  }

  constructor({ dbPath = dataFilePath('salesPipeline') }: { dbPath?: string } = {}) {
    if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
    this.db = openDatabase(dbPath);
    migratePipelineSchema(this.db);
  }

  getConfig(brandId: string): SalesPlaybookConfig {
    const config = this.readConfigRow(brandId);
    if (!this.promptVersions) return config;
    // #459: the text the model reads is the published campaign version. The row
    // keeps the numeric guardrails, which code enforces deterministically and
    // which are therefore settings, not prompt text.
    this.ensureCampaignSeeded(brandId, config);
    const campaign = resolveTurnPrompt(this.promptVersions, brandId, { platformText: '' }).campaign;
    if (!campaign) return config;
    return {
      ...config,
      personaStyle: isSalesPersonaStyle(campaign.personaStyle) ? campaign.personaStyle : config.personaStyle,
      dialect: isSalesDialect(campaign.dialect) ? campaign.dialect : config.dialect,
      valueProposition: campaign.valueProposition,
      guaranteeStatement: campaign.guaranteeStatement,
    };
  }

  protected readConfigRow(brandId: string): SalesPlaybookConfig {
    const row = this.db
      .query<RawConfigRow, [string]>('SELECT * FROM sales_configs WHERE brand_id=? LIMIT 1')
      .get(brandId);
    if (!row) return defaultPlaybookConfig(brandId);
    const style: SalesPersonaStyle = isSalesPersonaStyle(row.persona_style) ? row.persona_style : 'consultative_closer';
    const dialect: SalesDialect = isSalesDialect(row.dialect) ? row.dialect : 'ar-EG';
    const deliveryEstimateDays = storedDeliveryEstimate(row.delivery_estimate_min_days ?? null, row.delivery_estimate_max_days ?? null);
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
      ...(deliveryEstimateDays ? { deliveryEstimateDays } : {}),
      updatedAt: row.updated_at
    };
  }

  /** Stored config plus its derived #509 follow-up warning, as owner-facing surfaces see it. */
  getConfigView(brandId: string): SalesPlaybookConfigView {
    const config = this.getConfig(brandId);
    return { ...config, followUpConfigWarning: resolveFollowUpConfigWarning(config) };
  }

  saveConfig(brandId: string, patch: Partial<Omit<SalesPlaybookConfig, 'brandId' | 'updatedAt'>>): SalesPlaybookConfigView {
    // An empty (or whitespace-only) name clears the setting; any other value
    // must be a Meta template name. Enabling without a template still saves:
    // the returned view carries the #509 warning instead of failing the save.
    const followUpTemplate = patch.followUpTemplate?.trim();
    if (followUpTemplate && !isMetaTemplateName(followUpTemplate)) {
      throw new InvalidSalesConfigError('followUpTemplate must be a Meta template name');
    }
    let deliveryEstimateDays: DeliveryEstimateWindow | null;
    try {
      deliveryEstimateDays = patch.deliveryEstimateDays === undefined
        ? null
        : parseDeliveryEstimate(patch.deliveryEstimateDays);
    } catch (error) {
      throw new InvalidSalesConfigError(error instanceof Error ? error.message : 'Invalid deliveryEstimateDays');
    }
    const current = this.getConfig(brandId);
    if (patch.deliveryEstimateDays === undefined) deliveryEstimateDays = current.deliveryEstimateDays ?? null;
    const next: SalesPlaybookConfig = {
      ...current,
      ...patch,
      ...(followUpTemplate !== undefined ? { followUpTemplate } : {}),
      brandId,
      maxDiscountPct: Math.max(0, Math.min(50, Math.round(patch.maxDiscountPct ?? current.maxDiscountPct))),
      requireApprovalAboveCents: Math.max(0, Math.round(patch.requireApprovalAboveCents ?? current.requireApprovalAboveCents)),
      autoFollowUpHours: Math.max(1, Math.min(168, Math.round(patch.autoFollowUpHours ?? current.autoFollowUpHours))),
      updatedAt: Date.now()
    };
    if (this.promptVersions) {
      // #459 shim: sales text edits become campaign drafts; the row keeps the
      // published text until the draft passes the gate and its pointer moves.
      const nextText = serializeSalesPrompt(next);
      if (nextText !== serializeSalesPrompt(current)) {
        const versions = this.promptVersions.listVersions(brandId, 'campaign');
        const newest = versions[versions.length - 1];
        try {
          const draft = this.promptVersions.createDraft({
            scopeId: brandId,
            layer: 'campaign',
            content: nextText,
            ...(newest ? { baseVersionId: newest.id } : {}),
          });
          this.lastCampaignDraftId = draft.id;
        } catch (error) {
          if (newest && newest.content === nextText) this.lastCampaignDraftId = newest.id;
          else throw error;
        }
      }
      next.personaStyle = current.personaStyle;
      next.dialect = current.dialect;
      next.valueProposition = current.valueProposition;
      next.guaranteeStatement = current.guaranteeStatement;
    }
    this.db
      .query(
        `INSERT INTO sales_configs (
          brand_id, enabled, persona_style, dialect, max_discount_pct,
          require_approval_above_cents, auto_followup_hours, followup_template, value_proposition, guarantee_statement,
          delivery_estimate_min_days, delivery_estimate_max_days, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
          delivery_estimate_min_days=excluded.delivery_estimate_min_days,
          delivery_estimate_max_days=excluded.delivery_estimate_max_days,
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
        deliveryEstimateDays?.minDays ?? null,
        deliveryEstimateDays?.maxDays ?? null,
        next.updatedAt
      );
    // #509: log warning transitions at the single write path, so the API,
    // MCP and fable-patch saves all surface the same raised/cleared events.
    const previousWarning = resolveFollowUpConfigWarning(current);
    const followUpConfigWarning = resolveFollowUpConfigWarning(next);
    if (followUpConfigWarning && followUpConfigWarning.code !== previousWarning?.code) {
      logEvent('warn', 'sales_followup_config_warning_raised', {
        brand: brandId,
        code: followUpConfigWarning.code,
        reason: followUpConfigWarning.reason,
        field: followUpConfigWarning.field
      });
    } else if (!followUpConfigWarning && previousWarning) {
      logEvent('warn', 'sales_followup_config_warning_cleared', {
        brand: brandId,
        code: previousWarning.code,
        reason: previousWarning.reason,
        field: previousWarning.field
      });
    }
    return { ...next, followUpConfigWarning };
  }

  // ---------------------------------------------------------- pipeline settings

  getPipelineSettings(brandId: string): PipelineSettings {
    const row = this.db
      .query<{ settings_json: string }, [string]>('SELECT settings_json FROM sales_pipeline_settings WHERE brand_id=? LIMIT 1')
      .get(brandId);
    const defaults = defaultPipelineSettings(brandId);
    if (!row) return defaults;
    const parsed = safeParseJson(row.settings_json);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return defaults;
    const raw = parsed as Partial<PipelineSettings>;
    return {
      ...defaults,
      ...raw,
      brandId,
      stageProbabilities: { ...defaults.stageProbabilities, ...raw.stageProbabilities },
      coolingDays: { ...defaults.coolingDays, ...raw.coolingDays },
      stageChecklists: raw.stageChecklists ?? {},
      // Settings written before radar alerts existed carry no radarAlerts
      // key; the quiet defaults fill in instead of failing the load.
      radarAlerts: { ...defaults.radarAlerts, ...raw.radarAlerts }
    };
  }

  savePipelineSettings(brandId: string, patch: PipelineSettingsPatch): PipelineSettings {
    const current = this.getPipelineSettings(brandId);
    const next: PipelineSettings = {
      ...current,
      ...patch,
      brandId,
      stageProbabilities: { ...current.stageProbabilities, ...patch.stageProbabilities },
      coolingDays: { ...current.coolingDays, ...patch.coolingDays },
      stageChecklists: patch.stageChecklists ?? current.stageChecklists,
      radarAlerts: { ...current.radarAlerts, ...patch.radarAlerts },
      monthlyGoalCurrency: patch.monthlyGoalCurrency ? normalizeCurrency(patch.monthlyGoalCurrency) : patch.monthlyGoalCurrency === undefined ? current.monthlyGoalCurrency : undefined,
      updatedAt: Date.now()
    };
    if (patch.monthlyGoalCurrency && next.monthlyGoalCurrency === 'UNKNOWN') {
      throw new InvalidPipelineSettingsError('monthlyGoalCurrency', 'must be a 3-letter currency code');
    }
    for (const [stage, pct] of Object.entries(next.stageProbabilities)) {
      if (!isSalesStage(stage) || typeof pct !== 'number' || !Number.isSafeInteger(pct) || pct < 0 || pct > 100) {
        throw new InvalidPipelineSettingsError(`stageProbabilities.${stage}`, 'must be an integer 0-100');
      }
    }
    for (const [stage, days] of Object.entries(next.coolingDays)) {
      if (!isSalesStage(stage) || typeof days !== 'number' || !Number.isSafeInteger(days) || days < 1 || days > 365) {
        throw new InvalidPipelineSettingsError(`coolingDays.${stage}`, 'must be an integer 1-365');
      }
    }
    if (!Number.isSafeInteger(next.calibrationSampleFloor) || next.calibrationSampleFloor < 1 || next.calibrationSampleFloor > 1000) {
      throw new InvalidPipelineSettingsError('calibrationSampleFloor', 'must be an integer 1-1000');
    }
    if (!Number.isSafeInteger(next.calibrationWindowDays) || next.calibrationWindowDays < 7 || next.calibrationWindowDays > 730) {
      throw new InvalidPipelineSettingsError('calibrationWindowDays', 'must be an integer 7-730');
    }
    if (next.monthlyGoalCents !== undefined && (!Number.isSafeInteger(next.monthlyGoalCents) || next.monthlyGoalCents < 0)) {
      throw new InvalidPipelineSettingsError('monthlyGoalCents', 'must be a non-negative integer');
    }
    if (!Number.isSafeInteger(next.quoteValidityDays) || next.quoteValidityDays < 1 || next.quoteValidityDays > 90) {
      throw new InvalidPipelineSettingsError('quoteValidityDays', 'must be an integer 1-90');
    }
    for (const [stage, items] of Object.entries(next.stageChecklists)) {
      if (!isSalesStage(stage) || !Array.isArray(items) || items.length > 20 || items.some((i) => typeof i !== 'string' || !i.trim() || i.length > 120)) {
        throw new InvalidPipelineSettingsError(`stageChecklists.${stage}`, 'must be up to 20 items of 1-120 chars');
      }
    }
    if (typeof next.radarAlerts.enabled !== 'boolean') {
      throw new InvalidPipelineSettingsError('radarAlerts.enabled', 'must be a boolean');
    }
    if (typeof next.radarAlerts.minSeverityScore !== 'number' || !Number.isFinite(next.radarAlerts.minSeverityScore) ||
        next.radarAlerts.minSeverityScore < 0 || next.radarAlerts.minSeverityScore > 30) {
      throw new InvalidPipelineSettingsError('radarAlerts.minSeverityScore', 'must be a number 0-30');
    }
    next.radarAlerts.minSeverityScore = Math.round(next.radarAlerts.minSeverityScore * 10) / 10;
    if (!Number.isSafeInteger(next.radarAlerts.cooldownMinutes) || next.radarAlerts.cooldownMinutes < 15 || next.radarAlerts.cooldownMinutes > 10_080) {
      throw new InvalidPipelineSettingsError('radarAlerts.cooldownMinutes', 'must be an integer 15-10080');
    }
    this.db
      .query('INSERT INTO sales_pipeline_settings (brand_id, settings_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(brand_id) DO UPDATE SET settings_json=excluded.settings_json, updated_at=excluded.updated_at')
      .run(brandId, JSON.stringify(next), next.updatedAt);
    return next;
  }

  // ---------------------------------------------------------- radar alerts

  /** Every brand the radar evaluation must visit: brands with deals, plus brands holding alert state. */
  listRadarBrandIds(): string[] {
    return this.db
      .query<{ brand_id: string }, []>(
        `SELECT brand_id FROM (
           SELECT DISTINCT brand_id FROM sales_deals
           UNION
           SELECT DISTINCT brand_id FROM sales_radar_alerts
         ) ORDER BY brand_id`
      )
      .all()
      .map((row) => row.brand_id);
  }

  getRadarAlert(brandId: string, chatId: string): RadarAlertRecord | null {
    const row = this.db
      .query<RawRadarAlertRow, [string, string]>('SELECT * FROM sales_radar_alerts WHERE brand_id=? AND chat_id=? LIMIT 1')
      .get(brandId, chatId);
    return row ? rowToRadarAlert(row) : null;
  }

  listRadarAlerts(brandId: string): RadarAlertRecord[] {
    return this.db
      .query<RawRadarAlertRow, [string]>('SELECT * FROM sales_radar_alerts WHERE brand_id=? ORDER BY severity_score DESC, chat_id')
      .all(brandId)
      .map(rowToRadarAlert);
  }

  /** Active alerts whose deal is still open; a just-closed deal drops out at read time, before the next evaluation writes its resolution. */
  listActiveRadarAlerts(brandId: string): RadarAlertRecord[] {
    return this.db
      .query<RawRadarAlertRow, [string]>(
        `SELECT a.* FROM sales_radar_alerts a
         JOIN sales_deals d ON d.brand_id = a.brand_id AND d.chat_id = a.chat_id
         WHERE a.brand_id=? AND a.status='active' AND d.stage IN ('discovery', 'value_framing', 'objection_handling', 'closing')
         ORDER BY a.severity_score DESC, a.chat_id`
      )
      .all(brandId)
      .map(rowToRadarAlert);
  }

  listRadarAlertEvents(brandId: string, chatId?: string, limit = 50): RadarAlertEventRecord[] {
    const bounded = Math.max(1, Math.min(200, Math.floor(limit)));
    const rows = chatId
      ? this.db.query<RawRadarAlertEventRow, [string, string, number]>(
          'SELECT * FROM sales_radar_alert_events WHERE brand_id=? AND chat_id=? ORDER BY at DESC, id DESC LIMIT ?'
        ).all(brandId, chatId, bounded)
      : this.db.query<RawRadarAlertEventRow, [string, number]>(
          'SELECT * FROM sales_radar_alert_events WHERE brand_id=? ORDER BY at DESC, id DESC LIMIT ?'
        ).all(brandId, bounded);
    return rows.map(rowToRadarAlertEvent);
  }

  /** Alerts resolved inside (sinceMs, untilMs]; the CEO digest reports these as closed. */
  resolvedRadarAlertsSince(brandId: string, sinceMs: number, untilMs: number): RadarAlertRecord[] {
    return this.db
      .query<RawRadarAlertRow, [string, number, number]>(
        `SELECT * FROM sales_radar_alerts
         WHERE brand_id=? AND status='resolved' AND resolved_at > ? AND resolved_at <= ?
         ORDER BY resolved_at DESC, chat_id`
      )
      .all(brandId, sinceMs, untilMs)
      .map(rowToRadarAlert);
  }

  /**
   * Persist one alert decision: the deal's alert state and its audit event
   * commit together, so a crash never leaves state without its reason.
   */
  commitRadarAlert(
    alert: RadarAlertRecord,
    event: { kind: RadarAlertEventKind; severity: RadarAlertSeverity; severityScore: number; rules: AtRiskCode[]; reason: string; at: number }
  ): void {
    sqliteTransaction(this.db, 'immediate', () => {
      this.db
        .query(
          `INSERT INTO sales_radar_alerts (
            brand_id, chat_id, status, severity, severity_score, peak_severity_score, risks_json, stage,
            first_raised_at, last_evaluated_at, last_alerted_at, alert_count, next_due_at, resolved_at, resolved_reason
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(brand_id, chat_id) DO UPDATE SET
            status=excluded.status, severity=excluded.severity, severity_score=excluded.severity_score,
            peak_severity_score=excluded.peak_severity_score, risks_json=excluded.risks_json, stage=excluded.stage,
            first_raised_at=excluded.first_raised_at, last_evaluated_at=excluded.last_evaluated_at,
            last_alerted_at=excluded.last_alerted_at, alert_count=excluded.alert_count, next_due_at=excluded.next_due_at,
            resolved_at=excluded.resolved_at, resolved_reason=excluded.resolved_reason`
        )
        .run(
          alert.brandId,
          alert.chatId,
          alert.status,
          alert.severity,
          alert.severityScore,
          alert.peakSeverityScore,
          JSON.stringify(alert.risks),
          alert.stage,
          alert.firstRaisedAt,
          alert.lastEvaluatedAt,
          alert.lastAlertedAt ?? null,
          alert.alertCount,
          alert.nextDueAt ?? null,
          alert.resolvedAt ?? null,
          alert.resolvedReason ?? null
        );
      this.db
        .query('INSERT INTO sales_radar_alert_events (brand_id, chat_id, kind, severity, severity_score, rules_json, reason, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(alert.brandId, alert.chatId, event.kind, event.severity, event.severityScore, JSON.stringify(event.rules), event.reason.slice(0, 200), event.at);
    });
  }

  /** Refresh an active alert's observed score without recording a decision (cooldown evaluations). */
  refreshRadarAlert(alert: RadarAlertRecord): void {
    this.db
      .query(
        `UPDATE sales_radar_alerts
         SET severity=?, severity_score=?, peak_severity_score=?, risks_json=?, stage=?, last_evaluated_at=?
         WHERE brand_id=? AND chat_id=? AND status='active'`
      )
      .run(
        alert.severity,
        alert.severityScore,
        alert.peakSeverityScore,
        JSON.stringify(alert.risks),
        alert.stage,
        alert.lastEvaluatedAt,
        alert.brandId,
        alert.chatId
      );
  }

  // -------------------------------------------------------------- loss taxonomy

  listLossReasons(brandId: string): LossReason[] {
    const rows = this.db
      .query<{ code: string; category: string; label: string; active: number }, [string]>(
        'SELECT code, category, label, active FROM sales_loss_reasons WHERE brand_id=? ORDER BY code'
      )
      .all(brandId);
    const merged = new Map<string, LossReason>(DEFAULT_LOSS_REASONS.map((r) => [r.code, { ...r }]));
    for (const row of rows) {
      merged.set(row.code, {
        code: row.code,
        category: isLossCategory(row.category) ? row.category : 'other',
        label: row.label,
        active: row.active === 1
      });
    }
    return [...merged.values()].toSorted((a, b) => a.code.localeCompare(b.code));
  }

  upsertLossReason(brandId: string, reason: LossReason): LossReason {
    if (!/^[a-z0-9_]{2,40}$/.test(reason.code)) throw new InvalidDealFieldError('lostReason', 'code must be 2-40 chars of a-z, 0-9, _');
    if (!isLossCategory(reason.category)) throw new InvalidDealFieldError('lostReason', 'unknown loss category');
    const label = reason.label.trim().slice(0, 120);
    if (!label) throw new InvalidDealFieldError('lostReason', 'label is required');
    this.db
      .query('INSERT INTO sales_loss_reasons (brand_id, code, category, label, active) VALUES (?, ?, ?, ?, ?) ON CONFLICT(brand_id, code) DO UPDATE SET category=excluded.category, label=excluded.label, active=excluded.active')
      .run(brandId, reason.code, reason.category, label, reason.active ? 1 : 0);
    return { ...reason, label };
  }

  protected activeLossReason(brandId: string, code: string | undefined): LossReason | undefined {
    if (!code) return undefined;
    return this.listLossReasons(brandId).find((r) => r.code === code && r.active);
  }
}
