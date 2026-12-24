import { isRecord as isRecordValue, sqliteTransaction } from '../domain/sqlite-values';
import {
  isNextActionState,
  isRecurringPeriod,
  isSalesStage,
  type DealEventType,
  type SalesDealEvent,
  type SalesDealState,
  type SalesStage
} from './types';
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
import type { SalesStageTransition } from './types';


import {
  timeInStage,
  type TimeInStageResult
} from './pipeline-intelligence';
import {
  DEAL_EVENT_TYPES,
  type DealWriteInput,
  InvalidDealFieldError,
  LossReasonRequiredError,
  type RawDealRow,
  type RawEventRow,
  type RawTransitionRow,
  checkCentsField,
  checkedStage,
  rowToDeal,
  safeParseJson,
} from './pipeline-rows';
import { SalesPipelineCore } from './pipeline-core';

/** Deal writes, stage transitions, outcomes and the deal event log of the sales pipeline. */
export class SalesPipelineDeals extends SalesPipelineCore {
  // -------------------------------------------------------------------- deals

  getDeal(brandId: string, chatId: string): SalesDealState | null {
    const row = this.db
      .query<RawDealRow, [string, string]>('SELECT * FROM sales_deals WHERE brand_id=? AND chat_id=? LIMIT 1')
      .get(brandId, chatId);
    return row ? rowToDeal(row) : null;
  }

  protected validateDealFields(deal: DealWriteInput): void {
    checkCentsField('valueCents', deal.valueCents);
    checkCentsField('quotedTotalCents', deal.quotedTotalCents);
    checkCentsField('recurringValueCents', deal.recurringValueCents);
    if (deal.currency !== undefined && !/^[A-Za-z]{3}$/.test(deal.currency.trim())) {
      throw new InvalidDealFieldError('currency', 'must be a 3-letter currency code');
    }
    if (deal.probabilityPct !== undefined && (!Number.isSafeInteger(deal.probabilityPct) || deal.probabilityPct < 0 || deal.probabilityPct > 100)) {
      throw new InvalidDealFieldError('probabilityPct', 'must be an integer 0-100');
    }
    for (const [field, value] of [
      ['expectedCloseAt', deal.expectedCloseAt],
      ['nextActionDueAt', deal.nextActionDueAt],
      ['quoteExpiresAt', deal.quoteExpiresAt],
      ['outcomeAt', deal.outcomeAt]
    ] as const) {
      if (value !== undefined && (!Number.isFinite(value) || value < 0)) {
        throw new InvalidDealFieldError(field, 'must be a non-negative epoch-ms timestamp');
      }
    }
    if (deal.recurringValueCents !== undefined && deal.recurringPeriod !== undefined && !isRecurringPeriod(deal.recurringPeriod)) {
      throw new InvalidDealFieldError('recurringPeriod', 'must be weekly, monthly, quarterly or yearly');
    }
    if (deal.nextActionState !== undefined && !isNextActionState(deal.nextActionState)) {
      throw new InvalidDealFieldError('nextActionState', 'must be none, open, done or proposed');
    }
  }

  /**
   * The only deal writer. #465: validates forecast fields, requires a
   * taxonomy loss reason on the transition into `lost`, stamps
   * stageEnteredAt/outcomeAt, appends deal events, and auto-applies the
   * stage checklist on entry — all in one transaction.
   */
  upsertDeal(deal: DealWriteInput, opts: { actor?: string; reason?: string } = {}): SalesDealState {
    this.validateDealFields(deal);
    assertConcreteNextAction(deal.nextBestAction);
    const qualificationPatch = parseQualification(deal.qualification);
    if (qualificationPatch === null) throw new InvalidQualificationError();
    return sqliteTransaction(this.db, 'immediate', () => {
      const existing = this.getDeal(deal.brandId, deal.chatId);
      const fromStage = existing?.stage ?? INITIAL_STAGE;
      if (!isLegalTransition(fromStage, deal.stage)) throw new StageTransitionError(fromStage, deal.stage);
      const qualification = mergeQualification(existing?.qualification ?? {}, qualificationPatch);
      const enteringLost = deal.stage === 'lost' && existing?.stage !== 'lost';
      const lostReason = deal.lostReason ?? (existing?.stage === 'lost' ? existing.lostReason : undefined);
      if (enteringLost || (deal.stage === 'lost' && deal.lostReason !== undefined)) {
        if (!this.activeLossReason(deal.brandId, lostReason)) {
          throw new LossReasonRequiredError(this.listLossReasons(deal.brandId).filter((r) => r.active).map((r) => r.code));
        }
      }
      const now = Date.now();
      const stageChanged = !existing || existing.stage !== deal.stage;
      const next: SalesDealState = {
        ...deal,
        qualification,
        qualified: isQualified(qualification),
        currency: deal.currency ? deal.currency.trim().toUpperCase() : undefined,
        intentScore: Math.max(0, Math.min(100, Math.round(deal.intentScore))),
        lostReason: deal.stage === 'lost' ? lostReason : undefined,
        lostFromStage: deal.stage === 'lost' ? (enteringLost ? existing?.stage ?? 'discovery' : existing?.lostFromStage ?? deal.lostFromStage) : undefined,
        wonReason: deal.stage === 'post_sale' ? deal.wonReason ?? existing?.wonReason : undefined,
        outcomeAt: deal.stage === 'lost' || deal.stage === 'post_sale'
          ? (stageChanged ? now : existing?.outcomeAt ?? deal.outcomeAt ?? now)
          : undefined,
        stageEnteredAt: stageChanged || !existing ? now : existing.stageEnteredAt,
        createdAt: existing?.createdAt ?? now,
        nextActionState: deal.nextActionState ?? existing?.nextActionState ?? (deal.nextActionDueAt !== undefined ? 'open' : 'none'),
        turnCount: deal.turnCount ?? (existing ? existing.turnCount + 1 : 1),
        lastUpdatedAt: now
      };
      this.db
        .query(
          `INSERT INTO sales_deals (
            brand_id, chat_id, stage, intent_score, detected_signals_json, active_objection,
            recommended_skus_json, quoted_total_cents, discount_applied_pct, next_best_action, qualification_json, turn_count, last_updated_at,
            value_cents, currency, expected_close_at, stage_entered_at, created_at, lost_reason, lost_from_stage,
            won_reason, outcome_at, next_action_due_at, next_action_state, recurring_value_cents, recurring_period,
            probability_pct, quote_expires_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
            last_updated_at=excluded.last_updated_at,
            value_cents=excluded.value_cents,
            currency=excluded.currency,
            expected_close_at=excluded.expected_close_at,
            stage_entered_at=excluded.stage_entered_at,
            created_at=excluded.created_at,
            lost_reason=excluded.lost_reason,
            lost_from_stage=excluded.lost_from_stage,
            won_reason=excluded.won_reason,
            outcome_at=excluded.outcome_at,
            next_action_due_at=excluded.next_action_due_at,
            next_action_state=excluded.next_action_state,
            recurring_value_cents=excluded.recurring_value_cents,
            recurring_period=excluded.recurring_period,
            probability_pct=excluded.probability_pct,
            quote_expires_at=excluded.quote_expires_at`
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
          next.lastUpdatedAt,
          next.valueCents ?? null,
          next.currency ?? null,
          next.expectedCloseAt ?? null,
          next.stageEnteredAt,
          next.createdAt,
          next.lostReason ?? null,
          next.lostFromStage ?? null,
          next.wonReason ?? null,
          next.outcomeAt ?? null,
          next.nextActionDueAt ?? null,
          next.nextActionState,
          next.recurringValueCents ?? null,
          next.recurringPeriod ?? null,
          next.probabilityPct ?? null,
          next.quoteExpiresAt ?? null
        );
      if (stageChanged) this.recordTransition(next.brandId, next.chatId, existing?.stage ?? null, next.stage, opts);
      this.recordDealEvents(existing, next, opts.actor ?? 'system', now, false);
      if (stageChanged) this.applyStageChecklist(next, now);
      return next;
    });
  }

  protected recordTransition(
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

  protected recordDealEvents(existing: SalesDealState | null, next: SalesDealState, actor: string, now: number, reopened: boolean): void {
    const snapshot = {
      intentScore: next.intentScore,
      valueCents: next.valueCents ?? next.quotedTotalCents ?? null,
      currency: next.currency ?? null
    };
    const add = (type: DealEventType, payload: Record<string, unknown> = {}) =>
      this.insertEvent(next.brandId, next.chatId, type, existing?.stage ?? null, next.stage, actor, now, { ...snapshot, ...payload });
    if (!existing) {
      add('created');
      add('stage_changed');
      return;
    }
    if (reopened) add('reopened', { previousOutcome: existing.stage });
    if (existing.stage !== next.stage) {
      add('stage_changed');
      if (next.stage === 'lost') add('outcome_lost', { lostReason: next.lostReason, lostFromStage: next.lostFromStage });
      if (next.stage === 'post_sale') add('outcome_won', { wonReason: next.wonReason ?? null });
    }
    if ((existing.valueCents ?? existing.quotedTotalCents) !== (next.valueCents ?? next.quotedTotalCents) || existing.currency !== next.currency) {
      add('value_changed', { from: existing.valueCents ?? existing.quotedTotalCents ?? null, to: next.valueCents ?? next.quotedTotalCents ?? null });
    }
    if (existing.expectedCloseAt !== next.expectedCloseAt) add('expected_close_changed', { from: existing.expectedCloseAt ?? null, to: next.expectedCloseAt ?? null });
    if (existing.probabilityPct !== next.probabilityPct) add('probability_changed', { from: existing.probabilityPct ?? null, to: next.probabilityPct ?? null });
    if (existing.quoteExpiresAt !== next.quoteExpiresAt || existing.quotedTotalCents !== next.quotedTotalCents) {
      add('quote_changed', { quoteExpiresAt: next.quoteExpiresAt ?? null });
    }
    if (existing.nextBestAction !== next.nextBestAction || existing.nextActionDueAt !== next.nextActionDueAt || existing.nextActionState !== next.nextActionState) {
      add('next_action_changed', { text: next.nextBestAction.slice(0, 300), dueAt: next.nextActionDueAt ?? null, state: next.nextActionState });
    }
  }

  protected insertEvent(
    brandId: string,
    chatId: string,
    type: DealEventType,
    fromStage: SalesStage | null,
    toStage: SalesStage | null,
    actor: string,
    at: number,
    payload: Record<string, unknown>
  ): number {
    const info = this.db
      .query('INSERT INTO sales_deal_events (brand_id, chat_id, type, from_stage, to_stage, stage_snapshot, actor, at, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(brandId, chatId, type, fromStage, toStage, toStage ?? fromStage ?? '', actor.slice(0, 64), at, JSON.stringify(payload));
    return Number(info.lastInsertRowid);
  }

  protected applyStageChecklist(deal: SalesDealState, now: number): void {
    const items = this.getPipelineSettings(deal.brandId).stageChecklists[deal.stage] ?? [];
    if (items.length === 0) return;
    const entrySeq = this.insertEvent(deal.brandId, deal.chatId, 'checklist_applied', null, deal.stage, 'system', now, { items: items.length });
    for (const item of items) {
      this.db
        .query('INSERT INTO sales_deal_checklist_items (brand_id, chat_id, stage, item, done, entry_seq, created_at) VALUES (?, ?, ?, ?, 0, ?, ?)')
        .run(deal.brandId, deal.chatId, deal.stage, item, entrySeq, now);
    }
  }

  /** Owner partial update: forecast fields without a stage move or a turn bump. */
  updateDealFields(
    brandId: string,
    chatId: string,
    patch: Partial<Pick<SalesDealState, 'valueCents' | 'currency' | 'expectedCloseAt' | 'probabilityPct' | 'recurringValueCents' | 'recurringPeriod' | 'quoteExpiresAt' | 'nextBestAction' | 'nextActionDueAt' | 'nextActionState' | 'quotedTotalCents' | 'wonReason'>>,
    actor = 'owner'
  ): SalesDealState {
    return sqliteTransaction(this.db, 'immediate', () => {
      const existing = this.getDeal(brandId, chatId);
      if (!existing) throw new Error('Sales deal not found');
      return this.upsertDeal({ ...existing, ...patch, turnCount: existing.turnCount }, { actor });
    });
  }

  confirmLost(brandId: string, chatId: string, reasonCode: string, actor = 'owner'): SalesDealState {
    return sqliteTransaction(this.db, 'immediate', () => {
      const existing = this.getDeal(brandId, chatId);
      if (!existing) throw new Error('Sales deal not found');
      if (!this.activeLossReason(brandId, reasonCode)) {
        throw new InvalidDealFieldError('lostReason', `unknown loss reason: ${reasonCode}`);
      }
      const lost = this.upsertDeal(
        { ...existing, stage: 'lost', lostReason: reasonCode, turnCount: existing.turnCount },
        { actor }
      );
      this.db
        .query("UPDATE sales_next_action_proposals SET status='applied', resolved_at=?, resolved_by=? WHERE brand_id=? AND chat_id=? AND kind='loss_confirmation' AND status='proposed'")
        .run(Date.now(), actor, brandId, chatId);
      return lost;
    });
  }

  confirmWon(brandId: string, chatId: string, wonReason?: string, actor = 'owner'): SalesDealState {
    return sqliteTransaction(this.db, 'immediate', () => {
      const existing = this.getDeal(brandId, chatId);
      if (!existing) throw new Error('Sales deal not found');
      return this.upsertDeal(
        { ...existing, stage: 'post_sale', wonReason: wonReason?.slice(0, 200), turnCount: existing.turnCount },
        { actor }
      );
    });
  }

  /** Only the owner-facing reopen command may leave a terminal stage. */
  reopenDeal(brandId: string, chatId: string, reason: string, actor = 'owner'): SalesDealState {
    return sqliteTransaction(this.db, 'immediate', () => {
      const existing = this.getDeal(brandId, chatId);
      if (!existing) throw new Error('Sales deal not found');
      if (!isTerminalStage(existing.stage)) throw new StageTransitionError(existing.stage, INITIAL_STAGE);
      const now = Date.now();
      this.db.query(
        `UPDATE sales_deals SET stage=?, stage_entered_at=?, last_updated_at=?, lost_reason=NULL,
         lost_from_stage=NULL, won_reason=NULL, outcome_at=NULL WHERE brand_id=? AND chat_id=?`
      ).run(INITIAL_STAGE, now, now, brandId, chatId);
      const next = this.getDeal(brandId, chatId);
      if (!next) throw new Error('Sales deal disappeared during reopen');
      this.recordTransition(brandId, chatId, existing.stage, INITIAL_STAGE, { actor, reason });
      this.recordDealEvents(existing, next, actor, now, true);
      this.applyStageChecklist(next, now);
      return next;
    });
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

  listDealEvents(brandId: string, chatId: string, limit = 200): SalesDealEvent[] {
    const bounded = Math.max(1, Math.min(limit, 1000));
    const rows = this.db
      .query<RawEventRow, [string, string, number]>(
        'SELECT * FROM sales_deal_events WHERE brand_id=? AND chat_id=? ORDER BY at ASC, id ASC LIMIT ?'
      )
      .all(brandId, chatId, bounded);
    return rows.map((row) => {
      const payload = safeParseJson(row.payload_json);
      return {
        id: row.id,
        seq: row.id,
        brandId: row.brand_id,
        chatId: row.chat_id,
        type: DEAL_EVENT_TYPES.find((t) => t === row.type) ?? 'stage_changed',
        fromStage: row.from_stage && isSalesStage(row.from_stage) ? row.from_stage : null,
        toStage: row.to_stage && isSalesStage(row.to_stage) ? row.to_stage : null,
        stageSnapshot: row.stage_snapshot,
        actor: row.actor,
        at: row.at,
        payload: isRecordValue(payload) ? payload : {}
      };
    });
  }

  protected stageTimeline(brandId: string, chatId: string): { fromStage: SalesStage | null; toStage: SalesStage; at: number }[] {
    // The v2 transition ledger is already authoritative; the CRM event stream mirrors moves.
    return this.db.query<{ from_stage: string | null; to_stage: string; at: number }, [string, string]>(
      'SELECT from_stage, to_stage, at FROM sales_stage_transitions WHERE brand_id=? AND chat_id=? ORDER BY at ASC, id ASC'
    ).all(brandId, chatId).flatMap(row => isSalesStage(row.to_stage) ? [{
      fromStage: isSalesStage(row.from_stage) ? row.from_stage : null,
      toStage: row.to_stage,
      at: row.at
    }] : []);
  }

  getTimeInStage(brandId: string, chatId: string, now = Date.now()): TimeInStageResult {
    return timeInStage(this.stageTimeline(brandId, chatId), now);
  }
}
