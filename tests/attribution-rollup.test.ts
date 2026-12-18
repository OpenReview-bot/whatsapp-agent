import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { campaignRevenue, type AttributionOrigin } from '../src/attribution';
import { registerOwnerAttributionReport } from '../src/attribution/owner-report';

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

  test('rejects overflow rather than reporting an imprecise won-deal value', () => {
    expect(() => campaignRevenue([
      { chatId: CHAT, stage: 'post_sale', valueCents: Number.MAX_SAFE_INTEGER, currency: 'egp' },
      { chatId: 'second', stage: 'post_sale', valueCents: 2, currency: 'EGP' },
    ], () => origin())).toThrow(RangeError);
  });
});

test('the aggregate report is restricted to the verified owner and configured brand', async () => {
  const server = new Hono();
  let calls = 0;
  registerOwnerAttributionReport(server, {
    brandId: 'default',
    read: () => {
      calls++;
      return campaignRevenue([{ chatId: CHAT, stage: 'post_sale', currency: 'constructor', valueCents: 100 }], () => origin());
    }
  }, c => c.req.header('authorization') === 'owner-fixture');
  const route = '/api/sales/attribution/default';
  const headers = { authorization: 'owner-fixture' };
  expect((await server.request(route)).status).toBe(403);
  expect((await server.request('/api/sales/attribution/other', { headers })).status).toBe(404);
  expect(calls).toBe(0);
  const response = await server.request(route, { headers });
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  const body = await response.text();
  expect(JSON.parse(body)).toMatchObject({ valueBasis: 'reported_deal_value_not_payments',
    campaigns: [{ platform: 'meta', campaign: 'winter', revenueCents: { unknown: 100 } }] });
  expect(body).not.toContain(CHAT);
  expect(body).not.toContain('clid-1');
  expect(calls).toBe(1);
});
