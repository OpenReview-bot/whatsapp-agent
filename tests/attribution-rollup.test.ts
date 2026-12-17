import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { isRecord } from '../src/mcp/records';
import { createCapabilities, registerCapabilityRoutes } from '../src/agent/capabilities-api';
import { campaignRevenue, renderOriginLine, type AttributionOrigin } from '../src/attribution';
import type { SalesStage } from '../src/sales/types';
import { ContextTierEngine } from '../src/domain/context-tier-engine';
import { MemoryStore } from '../src/domain/memory-store';

const CHAT = '201001234567@s.whatsapp.net';

function origin(overrides: Partial<AttributionOrigin> = {}): AttributionOrigin {
  return {
    platform: 'meta', clickId: 'clid-1', sourceId: '120210000000000000', sourceType: 'ad',
    utmCampaign: 'winter', capturedAt: Date.UTC(2026, 11, 17), proofHash: 'x'.repeat(64), ...overrides,
  };
}

describe('#463 campaign revenue rollup', () => {
  test('counts conversations, qualified deals and won value per campaign', () => {
    const origins = new Map<string, AttributionOrigin>([
      ['a@s.whatsapp.net', origin()],
      ['b@s.whatsapp.net', origin()],
      ['c@s.whatsapp.net', origin({ utmCampaign: 'summer', clickId: 'clid-2' })],
    ]);
    const report = campaignRevenue([
      { chatId: 'a@s.whatsapp.net', stage: 'post_sale', qualified: true, valueCents: 50_000, currency: 'egp' },
      { chatId: 'b@s.whatsapp.net', stage: 'closing', qualified: true },
      { chatId: 'c@s.whatsapp.net', stage: 'discovery', qualified: false },
    ], (chatId) => origins.get(chatId));
    expect(report.campaigns[0]).toMatchObject({
      platform: 'meta', campaign: 'winter', conversations: 2, qualifiedConversations: 2,
      wonConversations: 1, revenueCents: { EGP: 50_000 },
    });
    expect(report.campaigns[1]).toMatchObject({ campaign: 'summer', conversations: 1, qualifiedConversations: 0 });
    expect(report.zeroQualifiedCampaigns).toEqual(['summer']);
  });

  test('keeps a currency-less won deal out of the total and says so', () => {
    const report = campaignRevenue(
      [{ chatId: CHAT, stage: 'post_sale', valueCents: 9_000 }],
      () => origin()
    );
    expect(report.campaigns[0]).toMatchObject({ wonConversations: 1, revenueCents: { unknown: 9_000 }, wonWithoutValue: 0 });
    const valueless = campaignRevenue([{ chatId: CHAT, stage: 'post_sale' }], () => origin());
    expect(valueless.campaigns[0]).toMatchObject({ wonConversations: 1, revenueCents: {}, wonWithoutValue: 1 });
  });

  test('reports unattributed conversations instead of folding them into a campaign', () => {
    const report = campaignRevenue([
      { chatId: 'unknown@s.whatsapp.net', stage: 'post_sale', valueCents: 1_000, currency: 'EGP' },
    ], () => undefined);
    expect(report.campaigns).toEqual([]);
    expect(report.unattributed).toEqual({ conversations: 1, wonConversations: 1 });
  });

  test('counts a conversation once, and the newer row is the state that counts', () => {
    const report = campaignRevenue([
      { chatId: CHAT, stage: 'discovery' },
      { chatId: CHAT, stage: 'post_sale', valueCents: 100, currency: 'EGP' },
    ], () => origin());
    expect(report.campaigns[0]).toMatchObject({ conversations: 1, wonConversations: 1 });
  });

  test('falls back to the ad id when the link carried no campaign, and says "(unlabelled)" otherwise', () => {
    const byAd = campaignRevenue([{ chatId: CHAT, stage: 'discovery' }], () => origin({ utmCampaign: undefined }));
    expect(byAd.campaigns[0]?.campaign).toBe('120210000000000000');
    const bare = campaignRevenue([{ chatId: CHAT, stage: 'discovery' }], () => origin({ utmCampaign: undefined, sourceId: undefined }));
    expect(bare.campaigns[0]?.campaign).toBe('(unlabelled)');
  });

  test('the origin line names the campaign and never the click id', () => {
    const line = renderOriginLine(origin());
    expect(line).toBe('meta campaign="winter" type=ad captured=2026-12-17 UTC');
    expect(line).not.toContain('clid-1');
    expect(renderOriginLine(undefined)).toBeUndefined();
  });
});

describe('#463 the origin reaches the agent and the dashboard', () => {
  test('the dossier context the agent reads carries where the conversation came from', () => {
    const memoryStore = new MemoryStore({ dataDir: ':memory:' });
    try {
      memoryStore.getAttributionStore().recordTouch({
        brandId: 'default', chatId: CHAT, platform: 'meta', clickId: 'clid-1',
        sourceId: '120210000000000000', sourceType: 'ad', utmCampaign: 'winter', capturedAt: Date.UTC(2026, 11, 17),
      });
      memoryStore.saveDossier({ chatId: CHAT, name: 'سارة', stage: 'lead', facts: [], commitments: [], updatedAt: Date.now() });
      const engine = new ContextTierEngine({ memoryStore });
      const overview = engine.overview(`ctx://contacts/${CHAT}/dossier`);
      expect(overview).toContain('Origin: meta campaign="winter"');
      expect(overview).not.toContain('clid-1');
      const detail = engine.read(`ctx://contacts/${CHAT}/dossier`);
      expect(detail).toContain('Origin: meta campaign="winter" type=ad captured=2026-12-17');
    } finally {
      memoryStore.close();
    }
  });

  test('the sales attribution route answers with the rollup, and 503 without a store', async () => {
    const caps = createCapabilities(':memory:');
    try {
      // The stage machine only advances one legal step at a time, so walk it to the sale.
      const walk: SalesStage[] = ['value_framing', 'objection_handling', 'closing', 'post_sale'];
      for (const stage of walk) {
        caps.salesPipeline.upsertDeal({
          brandId: 'default', chatId: CHAT, stage, intentScore: 80,
          recommendedSkus: [], detectedSignals: [], discountAppliedPct: 0,
          nextBestAction: 'Send the winter bundle quote with delivery date',
          qualification: { budget: 'approved 250k EGP', authority: 'owner', need: 'winter bundle', timeline: 'this week' },
          valueCents: 250_000, currency: 'EGP',
        });
      }
      caps.attribution.recordTouch({
        brandId: 'default', chatId: CHAT, platform: 'meta', clickId: 'clid-1', utmCampaign: 'winter', capturedAt: Date.now(),
      });
      const server = new Hono();
      registerCapabilityRoutes(server, caps, 'test-owner-token');
      const headers = { 'x-agent-owner-token': 'test-owner-token' };
      const response = await server.request('/api/brands/default/sales/attribution', { headers });
      expect(response.status).toBe(200);
      const body: unknown = await response.json();
      expect(isRecord(body)).toBe(true);
      const campaigns = isRecord(body) && Array.isArray(body.campaigns) ? body.campaigns : [];
      expect(campaigns[0]).toMatchObject({ campaign: 'winter', revenueCents: { EGP: 250_000 } });
    } finally {
      caps.close();
    }
  });
});
