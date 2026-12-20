import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { registerOwnerAttributionReport } from '../src/attribution/owner-report';
import { campaignRevenue } from '../src/attribution';
import {
  AttributionStore, CONVERSION_RETRY_LADDER_MS, MAX_CONVERSION_ATTEMPTS, flushConversions, metaSenderFromEnv,
  planConversion, syncConversions, type AttributionOrigin, type ConversionSender, type PlannedConversion,
} from '../src/attribution';

const BRAND = 'brand-1';
const CHAT = '201112223333@s.whatsapp.net';

function origin(overrides: Partial<AttributionOrigin> = {}): AttributionOrigin {
  // A fresh click by default: planning judges the click against its platform window at the
  // current time, so a fixture captured at the epoch would plan nothing.
  return { platform: 'meta', clickId: 'clid-1', sourceId: '1202', sourceType: 'ad', capturedAt: Date.now() - 60_000, proofHash: 'x'.repeat(64), ...overrides };
}

function store(): AttributionStore {
  return new AttributionStore({ dbPath: ':memory:' });
}

describe('#463 stage to conversion rules', () => {
  test('maps the three stages that count and sends nothing for the others', () => {
    expect(planConversion({ brandId: BRAND, chatId: CHAT, stage: 'value_framing', origin: origin() }))
      .toMatchObject({ plan: { eventName: 'QualifiedLead', platform: 'meta', clickId: 'clid-1' } });
    expect(planConversion({ brandId: BRAND, chatId: CHAT, stage: 'closing', origin: origin() }))
      .toMatchObject({ plan: { eventName: 'InitiateCheckout' } });
    expect(planConversion({ brandId: BRAND, chatId: CHAT, stage: 'post_sale', origin: origin(), valueCents: 250_000, currency: 'egp' }))
      .toMatchObject({ plan: { eventName: 'Purchase', valueCents: 250_000, currency: 'EGP' } });
    expect(planConversion({ brandId: BRAND, chatId: CHAT, stage: 'discovery', origin: origin() })).toEqual({ skipped: 'stage_not_mapped' });
    expect(planConversion({ brandId: BRAND, chatId: CHAT, stage: 'lost', origin: origin() })).toEqual({ skipped: 'stage_not_mapped' });
  });

  test('refuses an event it will not send, and Lead on a click-to-WhatsApp click', () => {
    expect(planConversion({ brandId: BRAND, chatId: CHAT, stage: 'closing', origin: origin(), rules: { closing: 'PageView' } }))
      .toEqual({ skipped: 'event_not_allowed' });
    expect(planConversion({ brandId: BRAND, chatId: CHAT, stage: 'closing', origin: origin(), rules: { closing: 'Lead' } }))
      .toEqual({ skipped: 'lead_on_click_to_whatsapp' });
  });

  test('an organic conversation or a missing origin sends nothing', () => {
    expect(planConversion({ brandId: BRAND, chatId: CHAT, stage: 'closing', origin: origin({ platform: 'organic', clickId: undefined }) }))
      .toEqual({ skipped: 'no_click_id' });
    expect(planConversion({ brandId: BRAND, chatId: CHAT, stage: 'closing', origin: undefined })).toEqual({ skipped: 'no_origin' });
  });
});

describe('#463 the conversion outbox', () => {
  test('the same conversation, stage and event is recorded once', () => {
    const s = store();
    try {
      const planned = planConversion({ brandId: BRAND, chatId: CHAT, stage: 'post_sale', origin: origin() });
      if (!('plan' in planned)) throw new Error('expected a plan');
      expect(s.enqueueConversion(planned.plan, 1_000)).toBe(true);
      expect(s.enqueueConversion(planned.plan, 2_000)).toBe(false);
      expect(s.listConversions(BRAND)).toHaveLength(1);
    } finally {
      s.close();
    }
  });

  test('a delivered conversion is marked sent and is not offered again', async () => {
    const s = store();
    try {
      const planned = planConversion({ brandId: BRAND, chatId: CHAT, stage: 'post_sale', origin: origin() });
      if (!('plan' in planned)) throw new Error('expected a plan');
      s.enqueueConversion(planned.plan, 1_000);
      const sent: PlannedConversion[] = [];
      const sender: ConversionSender = { send: async (conversion) => { sent.push(conversion); return { ok: true }; } };
      expect(await flushConversions(s, sender, 1_000)).toEqual({ sent: 1, failed: 0, dead: 0, suppressed: 0, expired: 0, deferred: 0 });
      expect(sent[0]?.eventName).toBe('Purchase');
      expect(s.dueConversions(999_999)).toEqual([]);
      expect(s.listConversions(BRAND)[0]).toMatchObject({ state: 'sent', attempts: 0 });
    } finally {
      s.close();
    }
  });

  test('a retryable failure backs off along the ladder, a permanent one dies at once', async () => {
    const s = store();
    try {
      const retryable = planConversion({ brandId: BRAND, chatId: 'a@s.whatsapp.net', stage: 'post_sale', origin: origin() });
      const permanent = planConversion({ brandId: BRAND, chatId: 'b@s.whatsapp.net', stage: 'post_sale', origin: origin() });
      if (!('plan' in retryable) || !('plan' in permanent)) throw new Error('expected plans');
      s.enqueueConversion(retryable.plan, 1_000);
      s.enqueueConversion(permanent.plan, 1_000);
      const sender: ConversionSender = {
        send: async (conversion) => conversion.chatId === 'a@s.whatsapp.net'
          ? { ok: false, retryable: true, error: 'platform 503' }
          : { ok: false, retryable: false, error: 'platform 400: bad click id' },
      };
      expect(await flushConversions(s, sender, 1_000)).toEqual({ sent: 0, failed: 1, dead: 1, suppressed: 0, expired: 0, deferred: 0 });
      const states = s.listConversions(BRAND).map((row) => row.state).toSorted();
      expect(states).toEqual(['dead', 'pending']);
      // The retryable one is not due until the first ladder step has passed.
      const firstStep = CONVERSION_RETRY_LADDER_MS[0] ?? 60_000;
      expect(s.dueConversions(1_000 + firstStep - 1)).toHaveLength(0);
      expect(s.dueConversions(1_000 + firstStep)).toHaveLength(1);
    } finally {
      s.close();
    }
  });

  test('a conversion that keeps failing stops at the attempt cap instead of retrying forever', async () => {
    const s = store();
    try {
      const planned = planConversion({ brandId: BRAND, chatId: CHAT, stage: 'post_sale', origin: origin() });
      if (!('plan' in planned)) throw new Error('expected a plan');
      s.enqueueConversion(planned.plan, 1_000);
      const sender: ConversionSender = { send: async () => ({ ok: false, retryable: true, error: 'platform 503' }) };
      let now = 1_000;
      for (let attempt = 1; attempt <= MAX_CONVERSION_ATTEMPTS; attempt += 1) {
        await flushConversions(s, sender, now);
        now += 24 * 60 * 60_000;
      }
      const [row] = s.listConversions(BRAND);
      expect(row?.state).toBe('dead');
      expect(row?.attempts).toBe(MAX_CONVERSION_ATTEMPTS);
    } finally {
      s.close();
    }
  });
});

describe('#463 the stage-to-outbox sync', () => {
  test('enqueues a conversion for a deal whose stage maps, and is a no-op when run again', () => {
    const s = store();
    try {
      const now = Date.now();
      s.recordTouch({ brandId: BRAND, chatId: CHAT, platform: 'meta', clickId: 'clid-1', capturedAt: now - 60_000 });
      const deals = [{ brandId: BRAND, chatId: CHAT, stage: 'post_sale', valueCents: 250_000, currency: 'EGP' }];
      expect(syncConversions(s, deals, undefined, { now })).toMatchObject({ planned: 1 });
      expect(syncConversions(s, deals, undefined, { now })).toMatchObject({ planned: 0 });
      expect(s.listConversions(BRAND)).toHaveLength(1);
    } finally {
      s.close();
    }
  });

  test('counts why a deal produced nothing instead of failing the whole sync', () => {
    const s = store();
    try {
      const now = Date.now();
      s.recordTouch({ brandId: BRAND, chatId: CHAT, platform: 'meta', clickId: 'clid-1', capturedAt: now - 60_000 });
      const result = syncConversions(s, [
        { brandId: BRAND, chatId: CHAT, stage: 'discovery' },
        { brandId: BRAND, chatId: 'organic@s.whatsapp.net', stage: 'post_sale' },
      ], undefined, { now });
      expect(result.planned).toBe(0);
      expect(result.skipped.stage_not_mapped).toBe(1);
      expect(result.skipped.no_origin).toBe(1);
      expect(s.listConversions(BRAND)).toEqual([]);
    } finally {
      s.close();
    }
  });
});

describe('#463 the sender only exists when it is configured', () => {
  test('builds a sender from complete values and nothing from an incomplete set', () => {
    const complete = {
      WA_META_CAPI_DATASET_ID: 'DS-1', WA_META_CAPI_ACCESS_TOKEN: 'tok', WA_META_CAPI_WABA_ID: 'WABA-1',
    };
    expect(metaSenderFromEnv(complete)).toBeDefined();
    expect(metaSenderFromEnv({ ...complete, WA_META_CAPI_ACCESS_TOKEN: undefined })).toBeUndefined();
    expect(metaSenderFromEnv({ ...complete, WA_META_CAPI_WABA_ID: '   ' })).toBeUndefined();
    expect(metaSenderFromEnv({})).toBeUndefined();
  });
});

describe('#463 the owner report shows the conversion ledger', () => {
  test('includes the ledger when one is provided, and stays unchanged when it is not', async () => {
    const app = new Hono();
    const report = campaignRevenue([], () => undefined);
    registerOwnerAttributionReport(app, {
      brandId: 'brand-1',
      read: () => report,
      ledger: () => [{ idempotencyKey: 'meta:Purchase:brand-1:chat', eventName: 'Purchase', state: 'pending', attempts: 0 }],
    }, () => true);
    const withLedger = await app.request('/api/sales/attribution/brand-1');
    expect(withLedger.status).toBe(200);
    const body: unknown = await withLedger.json();
    expect(JSON.stringify(body)).toContain('"conversions"');

    const plain = new Hono();
    registerOwnerAttributionReport(plain, { brandId: 'brand-1', read: () => report }, () => true);
    const withoutLedger: unknown = await (await plain.request('/api/sales/attribution/brand-1')).json();
    expect(JSON.stringify(withoutLedger)).not.toContain('"conversions"');
  });
});
