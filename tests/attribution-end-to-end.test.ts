import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { AttributionStore } from '../src/attribution/store';
import { captureMetaReferral } from '../src/attribution/capture';
import { campaignRevenue } from '../src/attribution/rollup';
import { registerOwnerAttributionReport } from '../src/attribution/owner-report';
import { isRecord } from '../src/domain/sqlite-values';

/**
 * #463: the three pieces of attribution were tested apart - capture from a referral, the store's
 * own rules, and the rollup over a map of origins handed to it. Nothing pinned the join between
 * them, which is where a rename or a changed column would break the owner's report silently: every
 * unit still passes while the report counts nothing. This walks one real referral all the way to
 * the route the owner reads.
 */
const BRAND = 'brand-1';
const CHAT = '201001234567@s.whatsapp.net';
const AD_ID = '120210000000000000';
const CAPTURED_AT = Date.UTC(2026, 11, 17, 9, 0);

/** The referral object Meta attaches to a click-to-WhatsApp message, in its own field names. */
const referral = {
  ctwa_clid: 'clid-e2e-1',
  source_id: AD_ID,
  source_type: 'ad',
  source_url: 'https://fb.me/abc',
  headline: 'Winter offer',
};

function store(): AttributionStore {
  return new AttributionStore({ dbPath: ':memory:' });
}

function ownerReport(attribution: AttributionStore, deals: Parameters<typeof campaignRevenue>[0]) {
  const report = campaignRevenue(deals, (chatId) => attribution.getOrigin(BRAND, chatId));
  const app = new Hono();
  registerOwnerAttributionReport(app, { brandId: BRAND, read: () => report }, () => true);
  return { report, app };
}

describe('#463 a referral that lands is the campaign the owner report counts', () => {
  test('capture, store, rollup and the owner route agree on one click-to-WhatsApp referral', async () => {
    const attribution = store();
    try {
      const captured = captureMetaReferral(attribution, { brandId: BRAND, chatId: CHAT, capturedAt: CAPTURED_AT }, referral);
      expect(captured).toEqual({ captured: true, claimedOrigin: true });

      // What the store keeps is what the rollup reads.
      const origin = attribution.getOrigin(BRAND, CHAT);
      expect(origin).toMatchObject({ platform: 'meta', clickId: 'clid-e2e-1', sourceId: AD_ID, sourceType: 'ad', capturedAt: CAPTURED_AT });

      const { report, app } = ownerReport(attribution, [
        { chatId: CHAT, stage: 'post_sale', qualified: true, valueCents: 250_000, currency: 'EGP' },
      ]);
      expect(report.campaigns).toHaveLength(1);
      expect(report.campaigns[0]).toMatchObject({
        platform: 'meta', conversations: 1, qualifiedConversations: 1, wonConversations: 1, revenueCents: { EGP: 250_000 },
      });

      const response = await app.request(`/api/sales/attribution/${BRAND}`);
      expect(response.status).toBe(200);
      const body: unknown = await response.json();
      expect(isRecord(body) && Array.isArray(body.campaigns) ? body.campaigns[0] : undefined)
        .toMatchObject({ platform: 'meta', conversations: 1, wonConversations: 1 });
    } finally {
      attribution.close();
    }
  });

  test('a later click on the same conversation never moves the origin the report counts', () => {
    const attribution = store();
    try {
      captureMetaReferral(attribution, { brandId: BRAND, chatId: CHAT, capturedAt: CAPTURED_AT }, referral);
      const second = captureMetaReferral(attribution, { brandId: BRAND, chatId: CHAT, capturedAt: CAPTURED_AT + 60_000 }, {
        ...referral, ctwa_clid: 'clid-e2e-2', source_id: '120210000000000999',
      });
      // The click is kept as a touch, but the first one still owns the origin.
      expect(second).toEqual({ captured: true, claimedOrigin: false });
      expect(attribution.getOrigin(BRAND, CHAT)).toMatchObject({ clickId: 'clid-e2e-1', sourceId: AD_ID });
      expect(attribution.listTouches(BRAND, CHAT)).toHaveLength(2);

      const { report } = ownerReport(attribution, [{ chatId: CHAT, stage: 'closing', qualified: true }]);
      expect(report.campaigns).toHaveLength(1);
      expect(report.campaigns[0]?.campaign).toBe(AD_ID);
    } finally {
      attribution.close();
    }
  });

  test('a referral with no click id is ad creative, and its deal is reported as unattributed', () => {
    const attribution = store();
    try {
      const captured = captureMetaReferral(attribution, { brandId: BRAND, chatId: CHAT, capturedAt: CAPTURED_AT }, {
        source_id: AD_ID, source_type: 'ad', headline: 'Winter offer',
      });
      expect(captured).toEqual({ captured: false, claimedOrigin: false });
      expect(attribution.getOrigin(BRAND, CHAT)).toBeUndefined();

      const { report } = ownerReport(attribution, [
        { chatId: CHAT, stage: 'post_sale', qualified: true, valueCents: 100_000, currency: 'EGP' },
      ]);
      // The money is never silently folded into a campaign it did not come from.
      expect(report.campaigns).toEqual([]);
      expect(report.unattributed).toEqual({ conversations: 1, wonConversations: 1 });
    } finally {
      attribution.close();
    }
  });
});
