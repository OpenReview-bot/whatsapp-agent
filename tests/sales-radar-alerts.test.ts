import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { Hono } from 'hono';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  defaultPipelineSettings,
  radarSeverityBand
} from '../src/sales/pipeline-intelligence';
import {
  InvalidPipelineSettingsError,
  SalesPipelineStore,
  type DealWriteInput
} from '../src/sales/pipeline-store';
import { RadarAlertEngine, type RadarExecutiveContext } from '../src/sales/radar-alerts';
import { registerSalesRoutes } from '../src/sales/sales-routes';
import { registerCeoExecutiveSettingsRoutes } from '../src/server/team-coordinator-executive-routes';
import { SalesCatalogStore } from '../src/sales/catalog-store';
import { executiveMessages } from '../src/agent/team-coordinator/executive/message-templates';
import { CeoExecutiveSettingsStore } from '../src/agent/team-coordinator/executive/ceo-settings';
import { FollowUpAutopilot } from '../src/agent/team-coordinator/executive/followup-autopilot';
import {
  buildCatalogEnvelope,
  isCatalogEvent,
  validateCatalogData,
  type CatalogEmission
} from '../src/domain/event-catalog';
import { salesTools } from '../src/mcp/tools/sales';
import { isRecord } from '../src/mcp/records';
import type { McpToolContext } from '../src/mcp/tool-registry';
import { createCapabilities } from '../src/agent/capabilities-api';
import { MemoryStore } from '../src/domain/memory-store';
import { GeminiClient } from '../src/ai/gemini-client';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { SendIntentService } from '../src/domain/send-intent-service';
import { WhatsAppSocketClient } from '../src/transport/whatsapp-socket';
import type { SalesDealState } from '../src/sales/types';

// #465 remainder: at-risk radar hits route to the executive path. Alerts are
// decided through #428's decideDueNudge (send / wait / revise / withdraw),
// never a parallel timer: the engine runs inside the FollowUpAutopilot tick.

const DAY = 86_400_000;
const BRAND = 'b1';
const CHAT = '201000000465@s.whatsapp.net';
const CEO_CHAT = '201000000009@s.whatsapp.net';

function baseDeal(over: Partial<SalesDealState> = {}): DealWriteInput {
  return {
    brandId: BRAND,
    chatId: CHAT,
    stage: 'discovery',
    intentScore: 50,
    detectedSignals: [],
    recommendedSkus: [],
    discountAppliedPct: 0,
    nextBestAction: 'ask about budget',
    ...over
  };
}

/** A closing deal that is cooling hard with an overdue next action at T0+10d (score 7.8, critical). */
function hotDeal(store: SalesPipelineStore, t0: number): void {
  store.upsertDeal(baseDeal({ stage: 'discovery' }));
  store.upsertDeal(baseDeal({ stage: 'value_framing' }));
  store.upsertDeal(baseDeal({ stage: 'closing', valueCents: 50_000, currency: 'EGP' }));
  store.updateDealFields(BRAND, CHAT, { nextActionDueAt: t0 + 2 * DAY, nextActionState: 'open' });
}

/** A discovery deal whose only risk at T0+3d is an expired proposal (score 3.2, high). */
function expiredProposalDeal(store: SalesPipelineStore, t0: number): void {
  store.upsertDeal(baseDeal({ stage: 'discovery', valueCents: 20_000, currency: 'EGP' }));
  store.updateDealFields(BRAND, CHAT, {
    quoteExpiresAt: t0 + DAY,
    nextActionDueAt: t0 + 30 * DAY,
    nextActionState: 'open'
  });
}

interface Harness {
  store: SalesPipelineStore;
  engine: RadarAlertEngine;
  sent: Array<{ chatId: string; text: string; logicalId: string }>;
  emissions: CatalogEmission[];
  activity: { customerAt: number[]; ownerAt: number[] };
  onActivity?: () => void;
  failDelivery: boolean;
  ctx: (over?: Partial<RadarExecutiveContext>) => RadarExecutiveContext;
}

function harness(store: SalesPipelineStore): Harness {
  const sent: Harness['sent'] = [];
  const emissions: CatalogEmission[] = [];
  const state: { activity: Harness['activity']; onActivity?: () => void; failDelivery: boolean } = {
    activity: { customerAt: [], ownerAt: [] },
    failDelivery: false
  };
  const engine = new RadarAlertEngine({
    pipeline: store,
    recentChatActivity: () => {
      state.onActivity?.();
      return state.activity;
    },
    deliverCeoAlert: async (chatId, text, logicalId) => {
      if (state.failDelivery) throw new Error('transport down');
      sent.push({ chatId, text, logicalId });
    },
    emitCatalog: (emission) => {
      emissions.push(emission);
    }
  });
  return {
    store,
    engine,
    sent,
    emissions,
    get activity() { return state.activity; },
    set activity(value) { state.activity = value; },
    get onActivity() { return state.onActivity; },
    set onActivity(value) { state.onActivity = value; },
    get failDelivery() { return state.failDelivery; },
    set failDelivery(value) { state.failDelivery = value; },
    ctx: (over = {}) => ({
      ceoChatId: CEO_CHAT,
      quietUntilMs: null,
      messages: executiveMessages('en'),
      ...over
    })
  };
}

function enableAlerts(store: SalesPipelineStore, patch: { minSeverityScore?: number; cooldownMinutes?: number } = {}): void {
  store.savePipelineSettings(BRAND, { radarAlerts: { enabled: true, ...patch } });
}

describe('#465 radar alert settings', () => {
  test('defaults preserve the quiet behaviour: alerts off, threshold 3, cooldown one day', () => {
    expect(defaultPipelineSettings(BRAND).radarAlerts).toEqual({
      enabled: false,
      minSeverityScore: 3,
      cooldownMinutes: 1440
    });
    const store = new SalesPipelineStore({ dbPath: ':memory:' });
    expect(store.getPipelineSettings(BRAND).radarAlerts.enabled).toBe(false);
    store.close();
  });

  test('settings validation bounds the threshold and cooldown, and partial patches merge', () => {
    const store = new SalesPipelineStore({ dbPath: ':memory:' });
    const saved = store.savePipelineSettings(BRAND, { radarAlerts: { enabled: true } });
    expect(saved.radarAlerts).toEqual({ enabled: true, minSeverityScore: 3, cooldownMinutes: 1440 });
    expect(() => store.savePipelineSettings(BRAND, { radarAlerts: { minSeverityScore: -1 } }))
      .toThrow(InvalidPipelineSettingsError);
    expect(() => store.savePipelineSettings(BRAND, { radarAlerts: { minSeverityScore: 31 } }))
      .toThrow(InvalidPipelineSettingsError);
    expect(() => store.savePipelineSettings(BRAND, { radarAlerts: { cooldownMinutes: 5 } }))
      .toThrow(InvalidPipelineSettingsError);
    expect(() => store.savePipelineSettings(BRAND, { radarAlerts: { cooldownMinutes: 60.5 } }))
      .toThrow(InvalidPipelineSettingsError);
    const tuned = store.savePipelineSettings(BRAND, { radarAlerts: { minSeverityScore: 4.5, cooldownMinutes: 120 } });
    expect(tuned.radarAlerts).toEqual({ enabled: true, minSeverityScore: 4.5, cooldownMinutes: 120 });
    store.close();
  });

  test('severity bands come from the radar score', () => {
    expect(radarSeverityBand(0)).toBe('medium');
    expect(radarSeverityBand(2.9)).toBe('medium');
    expect(radarSeverityBand(3)).toBe('high');
    expect(radarSeverityBand(5.9)).toBe('high');
    expect(radarSeverityBand(6)).toBe('critical');
  });
});

describe('#465 radar alert routing through the nudge decision', () => {
  test('a threshold crossing fires once: CEO alert, durable state, audit event, catalog event', async () => {
    const store = new SalesPipelineStore({ dbPath: ':memory:' });
    const t0 = Date.now();
    hotDeal(store, t0);
    enableAlerts(store);
    const h = harness(store);
    // Base the evaluation on the deal's real stage-entry instant so the
    // cooling/overdue day counts land exactly on 10 and 8 (score 7.8).
    const entered = store.getDeal(BRAND, CHAT)?.stageEnteredAt ?? t0;
    const at = entered + 10 * DAY;

    const result = await h.engine.evaluate(at, h.ctx());
    expect(result).toMatchObject({ raised: 1, sent: 1, resolved: 0 });
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]?.chatId).toBe(CEO_CHAT);
    expect(h.sent[0]?.logicalId).toBe(`radar_alert:${BRAND}:${CHAT}:1`);
    expect(h.sent[0]?.text).toContain('critical');
    expect(h.sent[0]?.text).toContain('7.8');

    const alert = store.getRadarAlert(BRAND, CHAT);
    expect(alert).toMatchObject({ status: 'active', severity: 'critical', alertCount: 1, lastAlertedAt: at });
    expect(alert?.nextDueAt).toBe(at + 1440 * 60_000);
    expect(alert?.risks.map((r) => r.code)).toEqual(expect.arrayContaining(['cooling', 'next_action_overdue']));

    const events = store.listRadarAlertEvents(BRAND, CHAT);
    expect(events.map((e) => e.kind)).toEqual(['raised']);
    expect(events[0]).toMatchObject({ severityScore: 7.8, severity: 'critical' });
    expect(events[0]?.rules).toEqual(expect.arrayContaining(['cooling', 'next_action_overdue']));

    expect(h.emissions).toHaveLength(1);
    expect(h.emissions[0]?.event).toBe('deal.at_risk');
    expect(validateCatalogData('deal.at_risk', h.emissions[0]?.data ?? {})).toEqual({ ok: true });

    // Same instant again: cooldown dedupe — no second send, no duplicate audit event.
    const again = await h.engine.evaluate(at, h.ctx());
    expect(again).toMatchObject({ raised: 0, reminded: 0, sent: 0 });
    expect(h.sent).toHaveLength(1);
    expect(store.listRadarAlertEvents(BRAND, CHAT)).toHaveLength(1);
    store.close();
  });

  test('settings off is silent, and a below-threshold deal never alerts', async () => {
    const store = new SalesPipelineStore({ dbPath: ':memory:' });
    const t0 = Date.now();
    hotDeal(store, t0);
    const h = harness(store);
    const off = await h.engine.evaluate(t0 + 10 * DAY, h.ctx());
    expect(off).toMatchObject({ raised: 0, sent: 0 });
    expect(h.sent).toEqual([]);
    expect(h.emissions).toEqual([]);
    expect(store.getRadarAlert(BRAND, CHAT)).toBeNull();

    // Enabled, but the threshold sits above this deal's score.
    enableAlerts(store, { minSeverityScore: 10 });
    const below = await h.engine.evaluate(t0 + 10 * DAY, h.ctx());
    expect(below).toMatchObject({ raised: 0, sent: 0 });
    expect(store.getRadarAlert(BRAND, CHAT)).toBeNull();
    store.close();
  });

  test('cooldown dedupes, then a reminder fires with the next alert sequence', async () => {
    const store = new SalesPipelineStore({ dbPath: ':memory:' });
    const t0 = Date.now();
    hotDeal(store, t0);
    enableAlerts(store, { cooldownMinutes: 120 });
    const h = harness(store);
    const at = t0 + 10 * DAY;
    await h.engine.evaluate(at, h.ctx());

    const duringCooldown = await h.engine.evaluate(at + 60 * 60_000, h.ctx());
    expect(duringCooldown).toMatchObject({ reminded: 0, sent: 0 });
    expect(h.sent).toHaveLength(1);

    const reminded = await h.engine.evaluate(at + 121 * 60_000, h.ctx());
    expect(reminded).toMatchObject({ reminded: 1, sent: 1 });
    expect(h.sent).toHaveLength(2);
    expect(h.sent[1]?.logicalId).toBe(`radar_alert:${BRAND}:${CHAT}:2`);
    expect(store.getRadarAlert(BRAND, CHAT)?.alertCount).toBe(2);
    expect(store.listRadarAlertEvents(BRAND, CHAT).map((e) => e.kind)).toEqual(['reminded', 'raised']);
    expect(h.emissions[1]?.data).toMatchObject({ alertKind: 'reminded', alertSeq: 2 });
    store.close();
  });

  test('a severity-band increase escalates immediately, inside the cooldown', async () => {
    const store = new SalesPipelineStore({ dbPath: ':memory:' });
    const t0 = Date.now();
    expiredProposalDeal(store, t0);
    enableAlerts(store);
    const h = harness(store);
    const at = t0 + 3 * DAY;
    await h.engine.evaluate(at, h.ctx());
    expect(store.getRadarAlert(BRAND, CHAT)?.severity).toBe('high');

    // The proposal turns out to have lapsed long ago: score jumps to critical.
    store.updateDealFields(BRAND, CHAT, { quoteExpiresAt: t0 - 37 * DAY });
    const escalated = await h.engine.evaluate(at + 2 * 3_600_000, h.ctx());
    expect(escalated).toMatchObject({ escalated: 1, sent: 1 });
    expect(store.getRadarAlert(BRAND, CHAT)).toMatchObject({ severity: 'critical', alertCount: 2 });
    expect(store.listRadarAlertEvents(BRAND, CHAT).map((e) => e.kind)).toEqual(['escalated', 'raised']);
    store.close();
  });

  test('risk clearing resolves the alert and emits the resolution event; a later crossing re-raises', async () => {
    const store = new SalesPipelineStore({ dbPath: ':memory:' });
    const t0 = Date.now();
    expiredProposalDeal(store, t0);
    enableAlerts(store);
    const h = harness(store);
    const at = t0 + 3 * DAY;
    await h.engine.evaluate(at, h.ctx());

    store.updateDealFields(BRAND, CHAT, { quoteExpiresAt: t0 + 30 * DAY });
    const resolved = await h.engine.evaluate(at + 3_600_000, h.ctx());
    expect(resolved).toMatchObject({ resolved: 1, sent: 0 });
    expect(store.getRadarAlert(BRAND, CHAT)).toMatchObject({ status: 'resolved', resolvedReason: 'risk_cleared' });
    expect(store.listActiveRadarAlerts(BRAND)).toEqual([]);
    expect(h.emissions.at(-1)).toMatchObject({ event: 'deal.risk_resolved', data: { reason: 'risk_cleared' } });
    expect(store.listRadarAlertEvents(BRAND, CHAT).map((e) => e.kind)).toEqual(['resolved', 'raised']);

    store.updateDealFields(BRAND, CHAT, { quoteExpiresAt: t0 + DAY });
    const reraised = await h.engine.evaluate(at + 2 * 3_600_000, h.ctx());
    expect(reraised).toMatchObject({ raised: 1, sent: 1 });
    expect(store.getRadarAlert(BRAND, CHAT)).toMatchObject({ status: 'active', alertCount: 1 });
    store.close();
  });

  test('closing the deal resolves with deal_closed; disabling alerts resolves with alerts_disabled', async () => {
    const store = new SalesPipelineStore({ dbPath: ':memory:' });
    const t0 = Date.now();
    hotDeal(store, t0);
    enableAlerts(store);
    const h = harness(store);
    const at = t0 + 10 * DAY;
    await h.engine.evaluate(at, h.ctx());
    store.confirmWon(BRAND, CHAT, 'signed', 'owner');
    const closed = await h.engine.evaluate(at + 3_600_000, h.ctx());
    expect(closed).toMatchObject({ resolved: 1 });
    expect(store.getRadarAlert(BRAND, CHAT)?.resolvedReason).toBe('deal_closed');
    expect(h.emissions.at(-1)?.data).toMatchObject({ reason: 'deal_closed' });

    // A fresh at-risk deal, then the owner turns alerts off.
    const chat2 = '201000000466@s.whatsapp.net';
    store.upsertDeal(baseDeal({ chatId: chat2, stage: 'discovery' }));
    store.upsertDeal(baseDeal({ chatId: chat2, stage: 'value_framing' }));
    store.upsertDeal(baseDeal({ chatId: chat2, stage: 'closing' }));
    store.updateDealFields(BRAND, chat2, { nextActionDueAt: t0 + 2 * DAY, nextActionState: 'open' });
    await h.engine.evaluate(at, h.ctx());
    expect(store.getRadarAlert(BRAND, chat2)?.status).toBe('active');
    const sentBefore = h.sent.length;
    store.savePipelineSettings(BRAND, { radarAlerts: { enabled: false } });
    const disabled = await h.engine.evaluate(at + 3_600_000, h.ctx());
    expect(disabled).toMatchObject({ resolved: 1, sent: 0 });
    expect(h.sent).toHaveLength(sentBefore);
    expect(store.getRadarAlert(BRAND, chat2)?.resolvedReason).toBe('alerts_disabled');
    expect(h.emissions.at(-1)?.data).toMatchObject({ reason: 'alerts_disabled' });
    store.close();
  });

  test('raising the threshold above an active alert resolves it as below threshold', async () => {
    const store = new SalesPipelineStore({ dbPath: ':memory:' });
    const t0 = Date.now();
    expiredProposalDeal(store, t0);
    enableAlerts(store);
    const h = harness(store);
    await h.engine.evaluate(t0 + 3 * DAY, h.ctx());
    store.savePipelineSettings(BRAND, { radarAlerts: { minSeverityScore: 10 } });
    const result = await h.engine.evaluate(t0 + 3 * DAY + 3_600_000, h.ctx());
    expect(result).toMatchObject({ resolved: 1, sent: 0 });
    expect(store.getRadarAlert(BRAND, CHAT)?.resolvedReason).toBe('below_threshold');
    expect(h.emissions.at(-1)?.data).toMatchObject({ reason: 'risk_cleared' });
    store.close();
  });
});

describe('#465 radar alerts inherit the nudge disposition semantics', () => {
  test('a live customer conversation waits instead of alerting, then sends after the quiet window', async () => {
    const store = new SalesPipelineStore({ dbPath: ':memory:' });
    const t0 = Date.now();
    hotDeal(store, t0);
    enableAlerts(store);
    const h = harness(store);
    const at = t0 + 10 * DAY;
    h.activity = { customerAt: [at - 5 * 60_000], ownerAt: [] };

    const waited = await h.engine.evaluate(at, h.ctx());
    expect(waited).toMatchObject({ waited: 1, sent: 0 });
    expect(h.sent).toEqual([]);
    const alert = store.getRadarAlert(BRAND, CHAT);
    expect(alert).toMatchObject({ status: 'active', alertCount: 0 });
    expect(alert?.nextDueAt).toBe(at - 5 * 60_000 + 30 * 60_000);
    expect(store.listRadarAlertEvents(BRAND, CHAT).map((e) => e.kind)).toEqual(['waited']);

    h.activity = { customerAt: [], ownerAt: [] };
    const sent = await h.engine.evaluate(at + 26 * 60_000, h.ctx());
    expect(sent).toMatchObject({ raised: 1, sent: 1 });
    expect(store.listRadarAlertEvents(BRAND, CHAT).map((e) => e.kind)).toEqual(['raised', 'waited']);
    store.close();
  });

  test('cooling with a future next action waits for the agreed time; an expired proposal does not', async () => {
    const store = new SalesPipelineStore({ dbPath: ':memory:' });
    const t0 = Date.now();
    store.upsertDeal(baseDeal({ stage: 'discovery' }));
    store.upsertDeal(baseDeal({ stage: 'value_framing' }));
    store.upsertDeal(baseDeal({ stage: 'closing' }));
    store.updateDealFields(BRAND, CHAT, { nextActionDueAt: t0 + 12 * DAY, nextActionState: 'open' });
    enableAlerts(store);
    const h = harness(store);
    const at = t0 + 10 * DAY;

    const waited = await h.engine.evaluate(at, h.ctx());
    expect(waited).toMatchObject({ waited: 1, sent: 0 });
    expect(store.getRadarAlert(BRAND, CHAT)?.nextDueAt).toBe(t0 + 12 * DAY + 30 * 60_000);

    // The proposal deadline passing is already-late: the future next action no longer defers the alert.
    store.updateDealFields(BRAND, CHAT, { quoteExpiresAt: t0 + 9 * DAY });
    const sent = await h.engine.evaluate(at + 3_600_000, h.ctx());
    expect(sent).toMatchObject({ raised: 1, sent: 1 });
    store.close();
  });

  test('a pending loss confirmation revises the alert instead of a generic one', async () => {
    const store = new SalesPipelineStore({ dbPath: ':memory:' });
    const t0 = Date.now();
    hotDeal(store, t0);
    store.proposeLossConfirmation(BRAND, CHAT, 'price_too_high', 'agent');
    enableAlerts(store);
    const h = harness(store);
    const result = await h.engine.evaluate(t0 + 10 * DAY, h.ctx());
    expect(result).toMatchObject({ raised: 1, sent: 1 });
    expect(h.sent[0]?.text).toMatch(/loss confirmation/i);
    const events = store.listRadarAlertEvents(BRAND, CHAT);
    expect(events[0]?.reason).toContain('blocker');
    store.close();
  });

  test('a deal that changed after the scan withdraws as stale and alerts on the next look', async () => {
    const store = new SalesPipelineStore({ dbPath: ':memory:' });
    const t0 = Date.now();
    hotDeal(store, t0);
    enableAlerts(store);
    const h = harness(store);
    const at = t0 + 10 * DAY;
    h.onActivity = () => {
      Bun.sleepSync(2);
      store.updateDealFields(BRAND, CHAT, { valueCents: 51_000 });
      h.onActivity = undefined;
    };
    const stale = await h.engine.evaluate(at, h.ctx());
    expect(stale).toMatchObject({ suppressed: 1, sent: 0 });
    expect(h.sent).toEqual([]);
    expect(store.listRadarAlertEvents(BRAND, CHAT)[0]).toMatchObject({ kind: 'suppressed', reason: 'stale_scan' });

    const fresh = await h.engine.evaluate(at + 3_600_000, h.ctx());
    expect(fresh).toMatchObject({ raised: 1, sent: 1 });
    store.close();
  });

  test('quiet hours defer delivery to the end of the quiet window', async () => {
    const store = new SalesPipelineStore({ dbPath: ':memory:' });
    const t0 = Date.now();
    hotDeal(store, t0);
    enableAlerts(store);
    const h = harness(store);
    const at = t0 + 10 * DAY;
    const quietUntil = at + 2 * 3_600_000;
    const waited = await h.engine.evaluate(at, h.ctx({ quietUntilMs: quietUntil }));
    expect(waited).toMatchObject({ waited: 1, sent: 0 });
    expect(store.getRadarAlert(BRAND, CHAT)?.nextDueAt).toBe(quietUntil);
    expect(store.listRadarAlertEvents(BRAND, CHAT)[0]).toMatchObject({ kind: 'waited', reason: 'quiet_hours' });

    const sent = await h.engine.evaluate(quietUntil, h.ctx());
    expect(sent).toMatchObject({ raised: 1, sent: 1 });
    store.close();
  });

  test('a failed CEO delivery is suppressed with a retry, and the retry reuses the alert sequence', async () => {
    const store = new SalesPipelineStore({ dbPath: ':memory:' });
    const t0 = Date.now();
    hotDeal(store, t0);
    enableAlerts(store);
    const h = harness(store);
    const at = t0 + 10 * DAY;
    h.failDelivery = true;
    const failed = await h.engine.evaluate(at, h.ctx());
    expect(failed).toMatchObject({ suppressed: 1, sent: 0 });
    expect(h.emissions).toEqual([]);
    expect(store.getRadarAlert(BRAND, CHAT)).toMatchObject({ status: 'active', alertCount: 0 });
    expect(store.getRadarAlert(BRAND, CHAT)?.nextDueAt).toBe(at + 15 * 60_000);
    expect(store.listRadarAlertEvents(BRAND, CHAT)[0]).toMatchObject({ kind: 'suppressed', reason: 'delivery_failed' });

    h.failDelivery = false;
    const retried = await h.engine.evaluate(at + 15 * 60_000, h.ctx());
    expect(retried).toMatchObject({ raised: 1, sent: 1 });
    expect(h.sent[0]?.logicalId).toBe(`radar_alert:${BRAND}:${CHAT}:1`);
    store.close();
  });

  test('without a CEO channel the alert still records state and emits the catalog event', async () => {
    const store = new SalesPipelineStore({ dbPath: ':memory:' });
    const t0 = Date.now();
    hotDeal(store, t0);
    enableAlerts(store);
    const h = harness(store);
    const result = await h.engine.evaluate(t0 + 10 * DAY, h.ctx({ ceoChatId: null }));
    expect(result).toMatchObject({ raised: 1, sent: 0 });
    expect(h.sent).toEqual([]);
    expect(h.emissions).toHaveLength(1);
    expect(store.getRadarAlert(BRAND, CHAT)).toMatchObject({ status: 'active', alertCount: 1 });
    expect(store.listRadarAlertEvents(BRAND, CHAT)[0]?.reason).toContain('no_ceo_channel');
    store.close();
  });

  test('audit, alert text and catalog payloads carry deal metadata only, never customer text', async () => {
    const store = new SalesPipelineStore({ dbPath: ':memory:' });
    const t0 = Date.now();
    hotDeal(store, t0);
    store.updateDealFields(BRAND, CHAT, { nextBestAction: 'SECRET-CUSTOMER-TEXT-465' });
    enableAlerts(store);
    const h = harness(store);
    await h.engine.evaluate(t0 + 10 * DAY, h.ctx());
    const surfaces = JSON.stringify({
      sent: h.sent,
      emissions: h.emissions,
      events: store.listRadarAlertEvents(BRAND, CHAT),
      alert: store.getRadarAlert(BRAND, CHAT)
    });
    expect(surfaces).not.toContain('SECRET-CUSTOMER-TEXT-465');
    expect(surfaces).not.toContain('ask about budget');
    expect(h.emissions[0]?.data).toMatchObject({ chatId: CHAT, stage: 'closing', severity: 'critical' });
    store.close();
  });
});

describe('#465 radar alert durability and surfaces', () => {
  test('alert state survives a restart: no duplicate send, reminder still fires after cooldown', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'radar-alerts-'));
    const dbPath = join(dir, 'sales.sqlite');
    try {
      const t0 = Date.now();
      let store = new SalesPipelineStore({ dbPath });
      hotDeal(store, t0);
      enableAlerts(store, { cooldownMinutes: 120 });
      let h = harness(store);
      const at = t0 + 10 * DAY;
      await h.engine.evaluate(at, h.ctx());
      expect(h.sent).toHaveLength(1);
      store.close();

      store = new SalesPipelineStore({ dbPath });
      h = harness(store);
      const afterRestart = await h.engine.evaluate(at + 60_000, h.ctx());
      expect(afterRestart).toMatchObject({ raised: 0, reminded: 0, sent: 0 });
      expect(h.sent).toEqual([]);
      expect(store.getRadarAlert(BRAND, CHAT)).toMatchObject({ status: 'active', alertCount: 1 });

      const reminded = await h.engine.evaluate(at + 121 * 60_000, h.ctx());
      expect(reminded).toMatchObject({ reminded: 1, sent: 1 });
      expect(h.sent[0]?.logicalId).toBe(`radar_alert:${BRAND}:${CHAT}:2`);
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('settings written before radar alerts existed load with the quiet defaults', () => {
    const dir = mkdtempSync(join(tmpdir(), 'radar-settings-'));
    const dbPath = join(dir, 'sales.sqlite');
    try {
      let store = new SalesPipelineStore({ dbPath });
      store.savePipelineSettings(BRAND, { quoteValidityDays: 9 });
      store.close();
      const raw = new Database(dbPath);
      const row = raw.query<{ settings_json: string }, [string]>(
        'SELECT settings_json FROM sales_pipeline_settings WHERE brand_id=?'
      ).get(BRAND);
      const parsed: unknown = JSON.parse(row?.settings_json ?? '{}');
      if (!isRecord(parsed)) throw new Error('expected settings json');
      delete parsed.radarAlerts;
      raw.query('UPDATE sales_pipeline_settings SET settings_json=? WHERE brand_id=?')
        .run(JSON.stringify(parsed), BRAND);
      raw.close();

      store = new SalesPipelineStore({ dbPath });
      expect(store.getPipelineSettings(BRAND).radarAlerts).toEqual({
        enabled: false,
        minSeverityScore: 3,
        cooldownMinutes: 1440
      });
      expect(store.getPipelineSettings(BRAND).quoteValidityDays).toBe(9);
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('intelligence and metrics expose active alerts and per-deal alert state', async () => {
    const store = new SalesPipelineStore({ dbPath: ':memory:' });
    const t0 = Date.now();
    hotDeal(store, t0);
    enableAlerts(store);
    const h = harness(store);
    const at = t0 + 10 * DAY;
    await h.engine.evaluate(at, h.ctx());

    const intel = store.getIntelligence(BRAND, at);
    expect(intel.radarAlerts).toHaveLength(1);
    expect(intel.radarAlerts[0]).toMatchObject({ chatId: CHAT, severity: 'critical', alertCount: 1 });
    const entry = intel.atRisk.find((e) => e.chatId === CHAT);
    expect(entry?.alert).toMatchObject({ severity: 'critical', alertCount: 1, lastAlertedAt: at });
    expect(store.getMetrics(BRAND).radarAlertCount).toBe(1);
    store.close();
  });

  test('owner routes expose radar alerts and accept radar alert settings', async () => {
    const store = new SalesPipelineStore({ dbPath: ':memory:' });
    const catalog = new SalesCatalogStore({ dbPath: ':memory:' });
    const t0 = Date.now();
    hotDeal(store, t0);
    const app = new Hono();
    registerSalesRoutes(app, { catalog, pipeline: store });

    const bad = await app.request(`/api/brands/${BRAND}/sales/pipeline/settings`, {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ radarAlerts: { cooldownMinutes: 5 } })
    });
    expect(bad.status).toBe(400);

    const saved = await app.request(`/api/brands/${BRAND}/sales/pipeline/settings`, {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ radarAlerts: { enabled: true, minSeverityScore: 2.5, cooldownMinutes: 90 } })
    });
    expect(saved.status).toBe(200);
    const savedBody: unknown = await saved.json();
    if (!isRecord(savedBody) || !isRecord(savedBody.settings) || !isRecord(savedBody.settings.radarAlerts)) {
      throw new Error('expected settings body');
    }
    expect(savedBody.settings.radarAlerts).toEqual({ enabled: true, minSeverityScore: 2.5, cooldownMinutes: 90 });

    const h = harness(store);
    await h.engine.evaluate(t0 + 10 * DAY, h.ctx());
    const alertsRes = await app.request(`/api/brands/${BRAND}/sales/pipeline/radar-alerts`);
    expect(alertsRes.status).toBe(200);
    const alertsBody: unknown = await alertsRes.json();
    if (!isRecord(alertsBody) || !Array.isArray(alertsBody.alerts) || !Array.isArray(alertsBody.recentEvents)) {
      throw new Error('expected radar alerts body');
    }
    expect(alertsBody.alerts).toHaveLength(1);
    expect(alertsBody.recentEvents.length).toBeGreaterThan(0);
    store.close();
    catalog.close();
  });

  test('MCP read and settings tools mirror the API surface', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'radar-mcp-'));
    const memoryStore = new MemoryStore({ dataDir: ':memory:' });
    const gemini = new GeminiClient({ apiKey: 'test-key' });
    gemini.generateContent = async () => ({ text: '{}' });
    const provider = llmProviderFromGeminiStub(gemini);
    const moderatorAgent = new ModeratorAgent(provider, memoryStore);
    const capabilities = createCapabilities(dir, provider);
    try {
      const store = capabilities.salesPipeline;
      const t0 = Date.now();
      hotDeal(store, t0);
      const sendIntents = new SendIntentService({
        memoryStore,
        sendText: async () => ({ messageId: 'mcp-test' })
      });
      const ctx: McpToolContext = {
        memoryStore,
        moderatorAgent,
        whatsappClient: new WhatsAppSocketClient(),
        getDelivery: () => sendIntents,
        capabilities
      };
      const update = salesTools.find((t) => t.name === 'whatsapp_update_radar_alert_settings');
      const read = salesTools.find((t) => t.name === 'whatsapp_get_radar_alerts');
      if (!update || !read) throw new Error('expected radar MCP tools');

      const updated: unknown = await update.handler(
        { brandId: BRAND, enabled: true, minSeverityScore: 3, cooldownMinutes: 60 },
        ctx
      );
      expect(updated).toMatchObject({ radarAlerts: { enabled: true, minSeverityScore: 3, cooldownMinutes: 60 } });
      const rejected = await update.handler({ brandId: BRAND, cooldownMinutes: 5 }, ctx).then(
        () => null,
        (err: unknown) => (err instanceof Error ? err.message : '')
      );
      expect(rejected).toMatch(/cooldownMinutes/);

      const h = harness(store);
      await h.engine.evaluate(t0 + 10 * DAY, h.ctx());
      const listed: unknown = await read.handler({ brandId: BRAND }, ctx);
      if (!isRecord(listed) || !Array.isArray(listed.alerts)) throw new Error('expected alerts list');
      expect(listed.alerts).toHaveLength(1);
    } finally {
      capabilities.close();
      memoryStore.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('catalog events are versioned, validated and envelope-shaped', () => {
    expect(isCatalogEvent('deal.at_risk')).toBe(true);
    expect(isCatalogEvent('deal.risk_resolved')).toBe(true);
    const envelope = buildCatalogEnvelope('deal.at_risk', {
      chatId: CHAT,
      stage: 'closing',
      severity: 'critical',
      severityScore: 7.8,
      alertKind: 'raised',
      alertSeq: 1,
      risks: ['cooling', 'next_action_overdue']
    }, { source: 'crm', occurredAtMs: 1_700_000_000_000 });
    expect(envelope).toMatchObject({ event: 'deal.at_risk', version: 1, source: 'crm', chatId: CHAT });
    expect(validateCatalogData('deal.at_risk', { chatId: CHAT })).toEqual({ ok: false, field: 'stage' });
    expect(validateCatalogData('deal.risk_resolved', {
      chatId: CHAT, reason: 'risk_cleared'
    })).toEqual({ ok: true });
  });

  test('CEO alert templates render in every executive locale with metadata only', () => {
    const facts = {
      label: '+201000000465',
      stage: 'closing',
      severity: 'critical' as const,
      severityScore: 7.8,
      risks: [
        { code: 'cooling' as const, days: 10 },
        { code: 'next_action_overdue' as const, days: 8 }
      ],
      valueLabel: '500.00 EGP',
      kind: 'raised' as const,
      pendingDecision: false,
      alertCount: 1
    };
    const en = executiveMessages('en').radarAlert(facts);
    expect(en).toContain('+201000000465');
    expect(en).toContain('7.8');
    expect(en).toContain('500.00 EGP');
    for (const locale of ['ar-EG', 'ar-SA', 'ar'] as const) {
      const text = executiveMessages(locale).radarAlert(facts);
      expect(text).toContain('+201000000465');
      expect(text).toContain('7.8');
      expect(text.length).toBeGreaterThan(20);
    }
    const revised = executiveMessages('en').radarAlert({ ...facts, pendingDecision: true });
    expect(revised).toMatch(/loss confirmation/i);
  });
});

describe('#465 radar alerts on executive surfaces', () => {
  test('the CEO dashboard snapshot carries active radar alerts', async () => {
    const pipeline = new SalesPipelineStore({ dbPath: ':memory:' });
    const ceo = new CeoExecutiveSettingsStore(':memory:');
    const t0 = Date.now();
    hotDeal(pipeline, t0);
    enableAlerts(pipeline);
    const h = harness(pipeline);
    await h.engine.evaluate(t0 + 10 * DAY, h.ctx());

    const app = new Hono();
    registerCeoExecutiveSettingsRoutes(app, () => true, ceo, () =>
      pipeline.listRadarBrandIds().flatMap((brandId) => pipeline.listActiveRadarAlerts(brandId))
    );
    const res = await app.request('/api/team-coordinator/v1/executive/ceo-settings');
    expect(res.status).toBe(200);
    const body: unknown = await res.json();
    if (!isRecord(body) || !Array.isArray(body.radarAlerts)) throw new Error('expected radar alerts in CEO snapshot');
    expect(body.radarAlerts).toHaveLength(1);
    expect(body.radarAlerts[0]).toMatchObject({ chatId: CHAT, severity: 'critical', alertCount: 1 });
    pipeline.close();
    ceo.close();
  });
});

describe('#465 radar alerts ride the executive tick', () => {
  test('the autopilot tick delivers the CEO alert and the digest reports active and resolved alerts', async () => {
    const pipeline = new SalesPipelineStore({ dbPath: ':memory:' });
    const t0 = Date.now();
    hotDeal(pipeline, t0);
    enableAlerts(pipeline);
    const entered = pipeline.getDeal(BRAND, CHAT)?.stageEnteredAt ?? t0;
    const tickNow = entered + 10 * DAY;
    const slot = new Date(tickNow);
    const hhmm = `${String(slot.getHours()).padStart(2, '0')}:${String(slot.getMinutes()).padStart(2, '0')}`;

    const ceo = new CeoExecutiveSettingsStore(':memory:');
    ceo.updateSettings({
      ceoPhone: '201000000009',
      executionMode: 'direct',
      autoFollowUpEnabled: false,
      quietStartHour: 0,
      quietEndHour: 0,
      digestTimes: [hhmm]
    });
    const sent: Array<{ chatId: string; text: string; logicalId: string }> = [];
    const emissions: CatalogEmission[] = [];
    const engine = new RadarAlertEngine({
      pipeline,
      recentChatActivity: () => ({ customerAt: [], ownerAt: [] }),
      deliverCeoAlert: async (chatId, text, logicalId) => {
        sent.push({ chatId, text, logicalId });
      },
      emitCatalog: (emission) => {
        emissions.push(emission);
      }
    });
    const autopilot = new FollowUpAutopilot({
      store: ceo,
      memoryStore: { saveDraft: () => {}, getDraftOutcome: () => 'waiting' as const, getMessages: () => [] },
      sendDirectMessage: async (chatId, text, logicalId) => {
        sent.push({ chatId, text, logicalId });
      },
      publishSse: () => {},
      now: () => tickNow,
      radarAlerts: {
        evaluate: (nowMs, ctx) => engine.evaluate(nowMs, ctx),
        digestData: (windowStart, nowMs) => engine.digestData(windowStart, nowMs)
      }
    });

    const result = await autopilot.tick();
    expect(result.radarAlerted).toBe(1);
    const alertSend = sent.find((s) => s.logicalId.startsWith('radar_alert:'));
    expect(alertSend?.chatId).toBe(CEO_CHAT);
    expect(result.digestSent).toBe(true);
    const digest = sent.find((s) => s.logicalId.startsWith('digest:'));
    expect(digest?.text).toContain('+201000000465');
    expect(digest?.text).toContain('7.8');
    expect(emissions.map((e) => e.event)).toEqual(['deal.at_risk']);
    pipeline.close();
    ceo.close();
  });
});
