import { decideDueNudge } from '../agent/team-coordinator/executive/nudge-disposition';
import type { ExecutiveMessages } from '../agent/team-coordinator/executive/message-templates';
import {
  mapRadarAlertRaised,
  mapRadarAlertResolved,
  type CatalogEmission
} from '../domain/event-catalog';
import { describeError, hashChatId, logEvent } from '../observability/safe-log';
import {
  atRiskRadar,
  normalizeCurrency,
  radarSeverityBand,
  radarSeverityRank,
  OPEN_STAGES,
  type AtRiskEntry
} from './pipeline-intelligence';
import type {
  RadarAlertEventKind,
  RadarAlertRecord,
  SalesPipelineStore
} from './pipeline-store';
import type { SalesDealState } from './types';

/**
 * #465 remainder: executive-path alert routing for at-risk radar hits.
 *
 * A radar hit is not a timer. Each due alert is decided through #428's
 * decideDueNudge — send, wait, revise or withdraw — from the deal's fresh
 * state and the conversation's recent activity, and every decision lands
 * in the durable audit ledger before anything reaches the CEO. The engine
 * runs inside the FollowUpAutopilot tick (no parallel timer), delivers to
 * the CEO chat with a deterministic logical id, and emits the versioned
 * catalog events so webhooks and SSE see the same alert lifecycle.
 *
 * Privacy: decisions read message timestamps only, never text. Alerts,
 * audit rows and catalog payloads carry deal metadata — chat id, stage,
 * risk codes, days, score — and nothing a customer wrote.
 */

/** Mirrors #289's NUDGE_QUIET_WINDOW_MINUTES: a live conversation is not interrupted. */
export const RADAR_QUIET_WINDOW_MS = 30 * 60_000;
/** Mirrors the nudge delivery retry backoff: a failed CEO send retries without counting as an alert. */
export const RADAR_DELIVERY_RETRY_MS = 15 * 60_000;

export interface RadarExecutiveContext {
  /** The CEO chat alerts go to; null when no CEO phone is configured (state and catalog still flow). */
  ceoChatId: string | null;
  /** End of the current quiet window in epoch ms, or null outside quiet hours. */
  quietUntilMs: number | null;
  messages: ExecutiveMessages;
}

export interface RadarTickResult {
  raised: number;
  reminded: number;
  escalated: number;
  resolved: number;
  waited: number;
  suppressed: number;
  /** CEO WhatsApp deliveries that actually went out. */
  sent: number;
}

export interface RadarDigestData {
  active: RadarAlertRecord[];
  resolved: RadarAlertRecord[];
}

export interface RadarAlertEngineDeps {
  pipeline: SalesPipelineStore;
  /** Message timestamps per side of the deal chat; text is never read. */
  recentChatActivity: (chatId: string) => { customerAt: readonly number[]; ownerAt: readonly number[] };
  deliverCeoAlert: (chatId: string, text: string, logicalId: string) => Promise<void>;
  emitCatalog: (emission: CatalogEmission) => void;
}

/** The label executive surfaces use for a deal chat: the phone number, like escalation briefs. */
export function radarDealLabel(chatId: string): string {
  return chatId.endsWith('@s.whatsapp.net') ? `+${chatId.replace(/@.*/, '')}` : chatId;
}

function valueLabel(deal: SalesDealState): string | undefined {
  const value = deal.valueCents ?? deal.quotedTotalCents;
  if (value === undefined) return undefined;
  return `${(value / 100).toFixed(2)} ${normalizeCurrency(deal.currency)}`;
}

/**
 * The agreed-time input for the nudge decision. An expired proposal is an
 * already-missed external deadline, so a future next action does not defer
 * its alert; cooling-only risk with a planned next step waits for it.
 */
function etaFor(deal: SalesDealState, entry: AtRiskEntry): number | null {
  if (deal.nextActionState !== 'open' || deal.nextActionDueAt === undefined) return null;
  if (entry.risks.some((risk) => risk.code === 'proposal_expired')) return null;
  return deal.nextActionDueAt;
}

export class RadarAlertEngine {
  constructor(private readonly deps: RadarAlertEngineDeps) {}

  digestData(windowStart: number, nowMs: number): RadarDigestData {
    const active: RadarAlertRecord[] = [];
    const resolved: RadarAlertRecord[] = [];
    for (const brandId of this.deps.pipeline.listRadarBrandIds()) {
      active.push(...this.deps.pipeline.listActiveRadarAlerts(brandId));
      resolved.push(...this.deps.pipeline.resolvedRadarAlertsSince(brandId, windowStart, nowMs));
    }
    active.sort((a, b) => b.severityScore - a.severityScore || a.chatId.localeCompare(b.chatId));
    resolved.sort((a, b) => (b.resolvedAt ?? 0) - (a.resolvedAt ?? 0) || a.chatId.localeCompare(b.chatId));
    return { active, resolved };
  }

  async evaluate(nowMs: number, ctx: RadarExecutiveContext): Promise<RadarTickResult> {
    const result: RadarTickResult = { raised: 0, reminded: 0, escalated: 0, resolved: 0, waited: 0, suppressed: 0, sent: 0 };
    for (const brandId of this.deps.pipeline.listRadarBrandIds()) {
      await this.evaluateBrand(brandId, nowMs, ctx, result);
    }
    return result;
  }

  private async evaluateBrand(
    brandId: string,
    nowMs: number,
    ctx: RadarExecutiveContext,
    result: RadarTickResult
  ): Promise<void> {
    const { pipeline } = this.deps;
    const settings = pipeline.getPipelineSettings(brandId);
    const alerts = pipeline.listRadarAlerts(brandId);
    const alertByChat = new Map(alerts.map((alert) => [alert.chatId, alert]));

    if (!settings.radarAlerts.enabled) {
      for (const alert of alerts) {
        if (alert.status !== 'active') continue;
        this.resolveAlert(alert, 'alerts_disabled', 'alerts_disabled', alert.severityScore, alert.stage, nowMs, result);
      }
      return;
    }

    const deals = pipeline.listPipeline(brandId, 500);
    const dealByChat = new Map(deals.map((deal) => [deal.chatId, deal]));
    const radar = atRiskRadar(deals, settings, nowMs);
    const radarByChat = new Map(radar.map((entry) => [entry.chatId, entry]));
    const pendingLossChats = new Set(
      pipeline.listNextActionInbox(brandId).flatMap((proposal) =>
        proposal.kind === 'loss_confirmation' && proposal.chatId !== null ? [proposal.chatId] : []
      )
    );
    const threshold = settings.radarAlerts.minSeverityScore;
    const cooldownMs = settings.radarAlerts.cooldownMinutes * 60_000;

    for (const entry of radar) {
      const deal = dealByChat.get(entry.chatId);
      if (!deal) continue;
      const existing = alertByChat.get(entry.chatId);
      const active = existing?.status === 'active' ? existing : undefined;
      const band = radarSeverityBand(entry.severityScore);

      if (entry.severityScore < threshold) {
        if (active) this.resolveAlert(active, 'below_threshold', 'risk_cleared', entry.severityScore, entry.stage, nowMs, result);
        continue;
      }

      const isNew = active === undefined;
      const bandUp = active !== undefined && radarSeverityRank(band) > radarSeverityRank(active.severity);
      const due = isNew || bandUp || active.nextDueAt === undefined || nowMs >= active.nextDueAt;
      const snapshot: RadarAlertRecord = {
        brandId,
        chatId: entry.chatId,
        status: 'active',
        severity: band,
        severityScore: entry.severityScore,
        peakSeverityScore: Math.max(active?.peakSeverityScore ?? 0, entry.severityScore),
        risks: entry.risks,
        stage: entry.stage,
        firstRaisedAt: active?.firstRaisedAt ?? nowMs,
        lastEvaluatedAt: nowMs,
        ...(active?.lastAlertedAt !== undefined ? { lastAlertedAt: active.lastAlertedAt } : {}),
        alertCount: active?.alertCount ?? 0,
        ...(active?.nextDueAt !== undefined ? { nextDueAt: active.nextDueAt } : {})
      };
      if (!due) {
        pipeline.refreshRadarAlert(snapshot);
        continue;
      }

      // Quiet hours gate CEO delivery exactly as they gate nudges.
      if (ctx.quietUntilMs !== null && nowMs < ctx.quietUntilMs) {
        snapshot.nextDueAt = ctx.quietUntilMs;
        this.commit(snapshot, 'waited', 'quiet_hours', entry, nowMs);
        result.waited++;
        continue;
      }

      const activity = this.deps.recentChatActivity(entry.chatId);
      const fresh = pipeline.getDeal(brandId, entry.chatId);
      if (!fresh) {
        if (active) this.resolveAlert(active, 'deal_closed', 'deal_closed', 0, entry.stage, nowMs, result);
        continue;
      }
      const pendingDecision = pendingLossChats.has(entry.chatId);
      const disposition = decideDueNudge({
        thread: {
          status: OPEN_STAGES.includes(fresh.stage) ? 'active' : 'completed',
          state: pendingDecision ? 'blocked' : 'pending',
          blockerReason: pendingDecision ? 'loss confirmation pending' : null,
          etaAt: etaFor(fresh, entry),
          updatedAt: fresh.lastUpdatedAt,
          snoozedUntil: null,
          taskSummary: `deal:${entry.chatId}`
        },
        scanRevision: deal.lastUpdatedAt,
        now: nowMs,
        recentEmployeeMessages: activity.customerAt.map((at) => ({ at, text: '' })),
        recentCeoMessages: activity.ownerAt.map((at) => ({ at })),
        quietWindowMs: RADAR_QUIET_WINDOW_MS
      });

      if (disposition.kind === 'wait') {
        const lastActivity = Math.max(0, ...activity.customerAt, ...activity.ownerAt);
        const reason = lastActivity > 0 && nowMs - lastActivity < RADAR_QUIET_WINDOW_MS
          ? 'conversation_active'
          : 'agreed_time_pending';
        snapshot.nextDueAt = disposition.until;
        this.commit(snapshot, 'waited', reason, entry, nowMs);
        result.waited++;
        continue;
      }

      if (disposition.kind === 'withdraw') {
        if (!OPEN_STAGES.includes(fresh.stage)) {
          if (active) this.resolveAlert(active, 'deal_closed', 'deal_closed', 0, fresh.stage, nowMs, result);
          continue;
        }
        // The deal changed after the scan: nothing goes out on a stale plan.
        snapshot.nextDueAt = nowMs;
        this.commit(snapshot, 'suppressed', 'stale_scan', entry, nowMs);
        result.suppressed++;
        continue;
      }

      // An alert row created by a wait or a failed delivery has never
      // notified: its first successful notification is the raise.
      const neverAlerted = active === undefined || active.alertCount === 0;
      const kind = neverAlerted ? 'raised' : bandUp ? 'escalated' : 'reminded';
      const nextCount = snapshot.alertCount + 1;
      const text = ctx.messages.radarAlert({
        label: radarDealLabel(entry.chatId),
        stage: fresh.stage,
        severity: band,
        severityScore: entry.severityScore,
        risks: entry.risks,
        valueLabel: valueLabel(fresh),
        kind,
        pendingDecision: disposition.kind === 'revise',
        alertCount: nextCount
      });
      if (ctx.ceoChatId) {
        try {
          await this.deps.deliverCeoAlert(ctx.ceoChatId, text, `radar_alert:${brandId}:${entry.chatId}:${nextCount}`);
          result.sent++;
        } catch (err: unknown) {
          snapshot.nextDueAt = nowMs + RADAR_DELIVERY_RETRY_MS;
          this.commit(snapshot, 'suppressed', 'delivery_failed', entry, nowMs);
          logEvent('warn', 'radar_alert_delivery_failed', {
            chat: hashChatId(entry.chatId),
            severity: band,
            severityScore: entry.severityScore,
            error: describeError(err)
          });
          result.suppressed++;
          continue;
        }
      }
      snapshot.alertCount = nextCount;
      snapshot.lastAlertedAt = nowMs;
      snapshot.nextDueAt = nowMs + cooldownMs;
      const reason = !ctx.ceoChatId
        ? 'no_ceo_channel'
        : disposition.kind === 'revise'
          ? 'blocker_pending_decision'
          : kind === 'escalated'
            ? 'severity_escalated'
            : kind === 'reminded'
              ? 'cooldown_reminder'
              : 'threshold_crossed';
      this.commit(snapshot, kind, reason, entry, nowMs);
      this.deps.emitCatalog(mapRadarAlertRaised({
        chatId: entry.chatId,
        stage: fresh.stage,
        severity: band,
        severityScore: entry.severityScore,
        alertKind: kind,
        alertSeq: nextCount,
        risks: entry.risks.map((risk) => risk.code)
      }));
      logEvent('info', 'radar_alert_raised', {
        chat: hashChatId(entry.chatId),
        kind,
        severity: band,
        severityScore: entry.severityScore,
        alertSeq: nextCount
      });
      result[kind]++;
    }

    for (const alert of alerts) {
      if (alert.status !== 'active' || radarByChat.has(alert.chatId)) continue;
      const deal = dealByChat.get(alert.chatId);
      const closed = !deal || !OPEN_STAGES.includes(deal.stage);
      this.resolveAlert(
        alert,
        closed ? 'deal_closed' : 'risk_cleared',
        closed ? 'deal_closed' : 'risk_cleared',
        0,
        deal?.stage ?? alert.stage,
        nowMs,
        result
      );
    }
  }

  private commit(
    snapshot: RadarAlertRecord,
    kind: RadarAlertEventKind,
    reason: string,
    entry: AtRiskEntry,
    nowMs: number
  ): void {
    this.deps.pipeline.commitRadarAlert(snapshot, {
      kind,
      severity: snapshot.severity,
      severityScore: entry.severityScore,
      rules: entry.risks.map((risk) => risk.code),
      reason,
      at: nowMs
    });
  }

  private resolveAlert(
    alert: RadarAlertRecord,
    reason: string,
    catalogReason: 'risk_cleared' | 'deal_closed' | 'alerts_disabled',
    severityScore: number,
    stage: RadarAlertRecord['stage'],
    nowMs: number,
    result: RadarTickResult
  ): void {
    const resolved: RadarAlertRecord = {
      ...alert,
      status: 'resolved',
      stage,
      lastEvaluatedAt: nowMs,
      nextDueAt: undefined,
      resolvedAt: nowMs,
      resolvedReason: reason
    };
    this.deps.pipeline.commitRadarAlert(resolved, {
      kind: 'resolved',
      severity: alert.severity,
      severityScore,
      rules: alert.risks.map((risk) => risk.code),
      reason,
      at: nowMs
    });
    this.deps.emitCatalog(mapRadarAlertResolved({
      chatId: alert.chatId,
      stage,
      severityScore,
      reason: catalogReason
    }));
    logEvent('info', 'radar_alert_resolved', {
      chat: hashChatId(alert.chatId),
      reason,
      severityScore
    });
    result.resolved++;
  }
}
