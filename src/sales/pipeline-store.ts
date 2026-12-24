import { isRecord as isRecordValue, sqliteTransaction } from '../domain/sqlite-values';
import {
  type DealChecklistItem,
  type NextActionProposal,
  type SalesDealState,
  type SalesPipelineMetrics,
  type SalesStage
} from './types';
import {
  isTerminalStage,
} from './stage-machine';

export {
  StageTransitionError,
  VacuousNextActionError,
  InvalidQualificationError,
} from './stage-machine';

import {
  atRiskRadar,
  buildForecast,
  calibrateStages,
  intentCalibration,
  lossAnalytics,
  routeNextAction,
  OPEN_STAGES,
  type DealOutcomeHistory,
} from './pipeline-intelligence';
import {
  type AtRiskEntryWithAlert,
  InvalidDealFieldError,
  type PipelineIntelligence,
  type RawProposalRow,
  checkedStage,
  rowToProposal,
  safeParseJson,
} from './pipeline-rows';
export {
  InvalidDealFieldError,
  InvalidPipelineSettingsError,
  InvalidSalesConfigError,
  LossReasonRequiredError,
  defaultPlaybookConfig,
} from './pipeline-rows';
export type {
  AtRiskEntryWithAlert,
  DealWriteInput,
  PipelineIntelligence,
  PipelineSettingsPatch,
  RadarAlertEventKind,
  RadarAlertEventRecord,
  RadarAlertRecord,
  RadarAlertStatus,
  RadarAlertSummary,
} from './pipeline-rows';
import { SalesPipelineDeals } from './pipeline-deals';

/** The sales pipeline store: deals plus the next-action inbox, checklists and intelligence. */
export class SalesPipelineStore extends SalesPipelineDeals {
  // ------------------------------------------------------- next-action inbox

  proposeNextAction(
    brandId: string,
    input: { candidateChatIds: string[]; text: string; dueAt?: number; actor?: string }
  ): NextActionProposal {
    const text = input.text.trim().slice(0, 300);
    if (!text) throw new InvalidDealFieldError('nextBestAction', 'text is required');
    if (input.dueAt !== undefined && (!Number.isFinite(input.dueAt) || input.dueAt < 0)) {
      throw new InvalidDealFieldError('nextActionDueAt', 'must be a non-negative epoch-ms timestamp');
    }
    return sqliteTransaction(this.db, 'immediate', () => {
      const candidates = input.candidateChatIds
        .slice(0, 50)
        .map((chatId) => this.getDeal(brandId, chatId))
        .filter((d): d is SalesDealState => d !== null)
        .map((d) => ({ chatId: d.chatId, stage: d.stage }));
      const routing = routeNextAction(candidates);
      const now = Date.now();
      const info = this.db
        .query('INSERT INTO sales_next_action_proposals (brand_id, chat_id, kind, text, due_at, proposed_reason, status, inbox_reason, actor, created_at, resolved_at, resolved_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(
          brandId,
          routing.status === 'applied' ? routing.chatId : null,
          'next_action',
          text,
          input.dueAt ?? null,
          null,
          routing.status === 'applied' ? 'applied' : 'proposed',
          routing.status === 'inbox' ? routing.reason : null,
          (input.actor ?? 'agent').slice(0, 64),
          now,
          routing.status === 'applied' ? now : null,
          routing.status === 'applied' ? (input.actor ?? 'agent').slice(0, 64) : null
        );
      const id = Number(info.lastInsertRowid);
      if (routing.status === 'applied') {
        this.updateDealFields(brandId, routing.chatId, {
          nextBestAction: text,
          nextActionDueAt: input.dueAt,
          nextActionState: 'open'
        }, input.actor ?? 'agent');
      }
      return this.requireProposal(brandId, id);
    });
  }

  proposeLossConfirmation(brandId: string, chatId: string, proposedReason: string, actor = 'agent'): NextActionProposal {
    return sqliteTransaction(this.db, 'immediate', () => {
      const existing = this.getDeal(brandId, chatId);
      if (!existing) throw new Error('Sales deal not found');
      if (!OPEN_STAGES.includes(existing.stage)) throw new InvalidDealFieldError('chatId', 'deal is not an open pipeline deal');
      const reason = this.activeLossReason(brandId, proposedReason)?.code ?? 'other';
      const pending = this.db.query<RawProposalRow, [string, string]>(
        "SELECT * FROM sales_next_action_proposals WHERE brand_id=? AND chat_id=? AND kind='loss_confirmation' AND status='proposed' ORDER BY id LIMIT 1"
      ).get(brandId, chatId);
      if (pending) return rowToProposal(pending);
      const now = Date.now();
      const info = this.db
        .query('INSERT INTO sales_next_action_proposals (brand_id, chat_id, kind, text, due_at, proposed_reason, status, inbox_reason, actor, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(brandId, chatId, 'loss_confirmation', `Confirm loss: ${reason}`, null, reason, 'proposed', 'owner_confirmation', actor.slice(0, 64), now);
      return this.requireProposal(brandId, Number(info.lastInsertRowid));
    });
  }

  private requireProposal(brandId: string, id: number): NextActionProposal {
    const proposal = this.getProposal(brandId, id);
    if (!proposal) throw new Error('Proposal not found');
    return proposal;
  }

  private getProposal(brandId: string, id: number): NextActionProposal | null {
    const row = this.db
      .query<RawProposalRow, [string, number]>('SELECT * FROM sales_next_action_proposals WHERE brand_id=? AND id=? LIMIT 1')
      .get(brandId, id);
    return row ? rowToProposal(row) : null;
  }

  listNextActionInbox(brandId: string, limit = 100): NextActionProposal[] {
    const bounded = Math.max(1, Math.min(limit, 500));
    const rows = this.db
      .query<RawProposalRow, [string, number]>(
        "SELECT * FROM sales_next_action_proposals WHERE brand_id=? AND status='proposed' ORDER BY id ASC LIMIT ?"
      )
      .all(brandId, bounded);
    return rows.map(rowToProposal);
  }

  resolveNextAction(
    brandId: string,
    proposalId: number,
    resolution: { chatId?: string; dismiss?: boolean; actor?: string }
  ): NextActionProposal {
    return sqliteTransaction(this.db, 'immediate', () => {
      const proposal = this.getProposal(brandId, proposalId);
      if (!proposal) throw new Error('Proposal not found');
      if (proposal.status !== 'proposed') throw new Error('Proposal already resolved');
      const actor = (resolution.actor ?? 'owner').slice(0, 64);
      const now = Date.now();
      if (resolution.dismiss) {
        this.db.query("UPDATE sales_next_action_proposals SET status='dismissed', resolved_at=?, resolved_by=? WHERE id=?").run(now, actor, proposalId);
        return this.requireProposal(brandId, proposalId);
      }
      if (proposal.kind === 'loss_confirmation') {
        if (!proposal.chatId) throw new Error('Loss proposal has no deal');
        this.confirmLost(brandId, proposal.chatId, proposal.proposedReason ?? 'other', actor);
        return this.requireProposal(brandId, proposalId);
      }
      const chatId = resolution.chatId ?? proposal.chatId;
      if (!chatId) throw new InvalidDealFieldError('chatId', 'choose the deal this next action belongs to');
      const deal = this.getDeal(brandId, chatId);
      if (!deal || !OPEN_STAGES.includes(deal.stage)) throw new InvalidDealFieldError('chatId', 'deal is not an open pipeline deal');
      this.updateDealFields(brandId, chatId, {
        nextBestAction: proposal.text,
        nextActionDueAt: proposal.dueAt,
        nextActionState: 'open'
      }, actor);
      this.db.query("UPDATE sales_next_action_proposals SET status='applied', chat_id=?, resolved_at=?, resolved_by=? WHERE id=?").run(chatId, now, actor, proposalId);
      return this.requireProposal(brandId, proposalId);
    });
  }

  // ---------------------------------------------------------------- checklist

  listChecklist(brandId: string, chatId: string): DealChecklistItem[] {
    const rows = this.db
      .query<{ id: number; stage: string; item: string; done: number; entry_seq: number; created_at: number; done_at: number | null }, [string, string, string, string]>(
        `SELECT id, stage, item, done, entry_seq, created_at, done_at FROM sales_deal_checklist_items
         WHERE brand_id=? AND chat_id=? AND entry_seq = (SELECT MAX(entry_seq) FROM sales_deal_checklist_items WHERE brand_id=? AND chat_id=?)
         ORDER BY id ASC`
      )
      .all(brandId, chatId, brandId, chatId);
    return rows.map((row) => ({
      id: row.id,
      brandId,
      chatId,
      stage: checkedStage(row.stage),
      item: row.item,
      done: row.done === 1,
      entrySeq: row.entry_seq,
      createdAt: row.created_at,
      doneAt: row.done_at ?? undefined
    }));
  }

  toggleChecklistItem(brandId: string, chatId: string, itemId: number, done: boolean): DealChecklistItem {
    return sqliteTransaction(this.db, 'immediate', () => {
      const now = Date.now();
      const info = this.db
        .query(`UPDATE sales_deal_checklist_items SET done=?, done_at=? WHERE brand_id=? AND chat_id=? AND id=?
          AND entry_seq = (SELECT MAX(entry_seq) FROM sales_deal_checklist_items WHERE brand_id=? AND chat_id=?)`)
        .run(done ? 1 : 0, done ? now : null, brandId, chatId, itemId, brandId, chatId);
      if (info.changes === 0) throw new Error('Checklist item not found');
      const item = this.listChecklist(brandId, chatId).find((i) => i.id === itemId);
      if (!item) throw new Error('Checklist item not found');
      return item;
    });
  }

  // -------------------------------------------------------------- intelligence

  private outcomeHistories(brandId: string): { histories: DealOutcomeHistory[]; intentSamples: { intentScore: number; outcome: 'won' | 'lost'; closedAt: number }[] } {
    const deals = this.listPipeline(brandId, 500);
    const histories: DealOutcomeHistory[] = [];
    const intentSamples: { intentScore: number; outcome: 'won' | 'lost'; closedAt: number }[] = [];
    for (const deal of deals) {
      // Only the current, measured episode can train calibration. A legacy
      // terminal row without a recorded outcome or an open reopen is not a label.
      if ((deal.stage !== 'post_sale' && deal.stage !== 'lost') || deal.outcomeAt === undefined) continue;
      const outcome = deal.stage === 'post_sale' ? 'won' : 'lost';
      const event = this.db.query<{ payload_json: string }, [string, string, string, number]>(
        'SELECT payload_json FROM sales_deal_events WHERE brand_id=? AND chat_id=? AND type=? AND at=? ORDER BY id DESC LIMIT 1'
      ).get(brandId, deal.chatId, outcome === 'won' ? 'outcome_won' : 'outcome_lost', deal.outcomeAt);
      if (!event) continue;
      const timeline = this.stageTimeline(brandId, deal.chatId);
      const episode = timeline.findLastIndex(step => step.fromStage !== null && isTerminalStage(step.fromStage) && OPEN_STAGES.includes(step.toStage));
      const visited = [...new Set(timeline.slice(Math.max(episode, 0)).map(step => step.toStage))];
      histories.push({ stagesVisited: visited.length ? visited : [deal.stage], outcome, closedAt: deal.outcomeAt });
      const snapshot = safeParseJson(event.payload_json);
      if (isRecordValue(snapshot) && typeof snapshot.intentScore === 'number') {
        intentSamples.push({ intentScore: snapshot.intentScore, outcome, closedAt: deal.outcomeAt });
      }
    }
    return { histories, intentSamples };
  }

  getIntelligence(brandId: string, now = Date.now()): PipelineIntelligence {
    const settings = this.getPipelineSettings(brandId);
    const deals = this.listPipeline(brandId, 500);
    const { histories, intentSamples } = this.outcomeHistories(brandId);
    const intentReport = intentCalibration(intentSamples, { sampleFloor: settings.calibrationSampleFloor, windowDays: settings.calibrationWindowDays }, now);
    const radarAlerts = this.listActiveRadarAlerts(brandId);
    const alertByChat = new Map(radarAlerts.map((alert) => [alert.chatId, alert]));
    const atRisk: AtRiskEntryWithAlert[] = atRiskRadar(deals, settings, now).map((entry) => {
      const alert = alertByChat.get(entry.chatId);
      if (!alert) return entry;
      return {
        chatId: entry.chatId,
        stage: entry.stage,
        risks: entry.risks,
        severityScore: entry.severityScore,
        alert: {
          severity: alert.severity,
          severityScore: alert.severityScore,
          alertCount: alert.alertCount,
          ...(alert.lastAlertedAt !== undefined ? { lastAlertedAt: alert.lastAlertedAt } : {}),
          ...(alert.nextDueAt !== undefined ? { nextDueAt: alert.nextDueAt } : {})
        }
      };
    });
    return {
      forecast: buildForecast(deals, settings, now, { intentDriftFlagged: intentReport.driftFlagged }),
      calibration: calibrateStages(histories, settings, now),
      intentCalibration: intentReport,
      losses: lossAnalytics(deals.filter((d) => d.stage === 'lost'), this.listLossReasons(brandId)),
      atRisk,
      radarAlerts,
      settings,
      lossReasons: this.listLossReasons(brandId),
      inbox: this.listNextActionInbox(brandId)
    };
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

    const settings = this.getPipelineSettings(brandId);
    const forecast = buildForecast(deals, settings, Date.now());
    const weightedCentsByCurrency: Record<string, number> = {};
    for (const entry of forecast.currencies) weightedCentsByCurrency[entry.currency] = entry.weightedCents;

    return {
      totalDeals: deals.length,
      avgIntentScore: deals.length ? Math.round(scoreSum / deals.length) : 0,
      totalQuotedCents,
      byStage,
      qualifiedDeals,
      qualificationRate: deals.length ? qualifiedDeals / deals.length : 0,
      openDeals: deals.filter((d) => OPEN_STAGES.includes(d.stage)).length,
      atRiskCount: atRiskRadar(deals, settings, Date.now()).length,
      radarAlertCount: this.listActiveRadarAlerts(brandId).length,
      weightedCentsByCurrency
    };
  }

  close(): void {
    this.db.close();
  }
}
