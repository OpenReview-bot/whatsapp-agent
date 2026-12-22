import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { AttributionStore, planConversion } from '../src/attribution';
import {
  bindFunnelRef,
  captureFunnelClick,
  extractFunnelRefToken,
  funnelRefLine,
  parseFunnelParams,
} from '../src/attribution/funnel-capture';
import { registerFunnelCaptureRoutes } from '../src/server/funnel-capture-routes';

const BRAND = 'brand-1';
const CHAT = '201112223333@s.whatsapp.net';
const OTHER_CHAT = '201445556666@s.whatsapp.net';
const DAY = 86_400_000;

function store(): AttributionStore {
  return new AttributionStore({ dbPath: ':memory:' });
}

function mustToken(result: { token?: string }): string {
  if (!result.token) throw new Error('expected a funnel ref token');
  return result.token;
}

function appWithCapture() {
  const s = store();
  const app = new Hono();
  registerFunnelCaptureRoutes(app, {
    capture: ({ surface, params, capturedAt }) =>
      captureFunnelClick(s, { brandId: BRAND, surface, params, capturedAt }),
  });
  return { app, s };
}

describe('#463 funnel capture wiring: parameter sanitization', () => {
  test('parses click ids and UTMs from snake_case query params', () => {
    expect(parseFunnelParams({
      gclid: 'g-123', utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'winter',
      utm_term: 'shoes', utm_content: 'banner-a',
    })).toEqual({
      gclid: 'g-123', utmSource: 'google', utmMedium: 'cpc', utmCampaign: 'winter',
      utmTerm: 'shoes', utmContent: 'banner-a',
    });
    expect(parseFunnelParams({ fbclid: 'fb-1' })).toEqual({ fbclid: 'fb-1' });
    expect(parseFunnelParams({ ctwa_clid: 'ctwa-1' })).toEqual({ ctwaClid: 'ctwa-1' });
  });

  test('rejects conflicting click ids and malformed click ids', () => {
    expect(parseFunnelParams({ gclid: 'g-1', fbclid: 'fb-1' })).toBeUndefined();
    expect(parseFunnelParams({ gclid: 'g-1', ctwa_clid: 'c-1' })).toBeUndefined();
    expect(parseFunnelParams({ gclid: 'bad id with spaces' })).toBeUndefined();
    expect(parseFunnelParams({ gclid: 'x'.repeat(2000) })).toBeUndefined();
    expect(parseFunnelParams({ gclid: '<script>' })).toBeUndefined();
  });

  test('bounds UTMs, strips control characters, and drops unusable values', () => {
    const parsed = parseFunnelParams({
      utm_source: '  instagram\u0000\u001f ',
      utm_campaign: 'c'.repeat(300),
      utm_medium: 42,
    });
    expect(parsed?.utmSource).toBe('instagram');
    expect(parsed?.utmCampaign).toBeUndefined();
    expect(parsed?.utmMedium).toBeUndefined();
  });

  test('nothing usable parses to undefined; UTM-only stays usable', () => {
    expect(parseFunnelParams({})).toBeUndefined();
    expect(parseFunnelParams(null)).toBeUndefined();
    expect(parseFunnelParams('gclid=g-1')).toBeUndefined();
    expect(parseFunnelParams({ utm_source: 'instagram' })).toEqual({ utmSource: 'instagram' });
  });
});

describe('#463 funnel capture wiring: pending click to conversation binding', () => {
  test('a funnel click binds at first inbound with the click time, not the bind time', () => {
    const s = store();
    try {
      const captured = captureFunnelClick(s, {
        brandId: BRAND, surface: 'lp', capturedAt: 1_000_000,
        params: { gclid: 'g-9', utm_source: 'google', utm_campaign: 'winter' },
      });
      expect(captured.token).toBeDefined();
      const text = `أهلاً، خلصت التقييم\n${funnelRefLine(mustToken(captured))}`;
      const bound = bindFunnelRef(s, { brandId: BRAND, chatId: CHAT, text, now: 2_000_000 });
      expect(bound).toEqual({ bound: true, claimedOrigin: true });
      expect(s.getOrigin(BRAND, CHAT)).toMatchObject({
        platform: 'google', clickId: 'g-9', utmCampaign: 'winter', capturedAt: 1_000_000,
      });
    } finally {
      s.close();
    }
  });

  test('first touch wins: a funnel bind after a Meta origin is logged, never the origin', () => {
    const s = store();
    try {
      s.recordTouch({ brandId: BRAND, chatId: CHAT, platform: 'meta', clickId: 'ctwa-1', capturedAt: 500 });
      const captured = captureFunnelClick(s, {
        brandId: BRAND, surface: 'start', capturedAt: 900, params: { gclid: 'g-late' },
      });
      const bound = bindFunnelRef(s, {
        brandId: BRAND, chatId: CHAT, text: funnelRefLine(mustToken(captured)), now: 1_000,
      });
      expect(bound).toEqual({ bound: true, claimedOrigin: false });
      expect(s.getOrigin(BRAND, CHAT)).toMatchObject({ platform: 'meta', clickId: 'ctwa-1' });
      expect(s.listTouches(BRAND, CHAT).map((touch) => touch.clickId)).toEqual(['ctwa-1', 'g-late']);
    } finally {
      s.close();
    }
  });

  test('a UTM-only funnel click fills the UTMs of an organic touch the chat already had', () => {
    const s = store();
    try {
      s.recordTouch({ brandId: BRAND, chatId: CHAT, platform: 'organic', capturedAt: 600 });
      const captured = captureFunnelClick(s, {
        brandId: BRAND, surface: 'lp', capturedAt: 700, params: { utm_source: 'instagram', utm_campaign: 'ramadan' },
      });
      const bound = bindFunnelRef(s, { brandId: BRAND, chatId: CHAT, text: funnelRefLine(mustToken(captured)), now: 800 });
      expect(bound.bound).toBe(true);
      const touches = s.listTouches(BRAND, CHAT);
      expect(touches).toHaveLength(1);
      expect(touches[0]).toMatchObject({ platform: 'organic', utmSource: 'instagram', utmCampaign: 'ramadan' });
      // The re-signed row still verifies.
      expect(touches[0] ? s.verifyProof(touches[0]) : false).toBe(true);
    } finally {
      s.close();
    }
  });

  test('a UTM-only funnel click binds as an organic origin carrying its UTMs', () => {
    const s = store();
    try {
      const captured = captureFunnelClick(s, {
        brandId: BRAND, surface: 'lp', capturedAt: 700, params: { utm_source: 'instagram', utm_campaign: 'ramadan' },
      });
      const bound = bindFunnelRef(s, {
        brandId: BRAND, chatId: CHAT, text: funnelRefLine(mustToken(captured)), now: 800,
      });
      expect(bound.bound).toBe(true);
      expect(s.getOrigin(BRAND, CHAT)).toMatchObject({
        platform: 'organic', utmSource: 'instagram', utmCampaign: 'ramadan', capturedAt: 700,
      });
    } finally {
      s.close();
    }
  });

  test('an expired, reused, or foreign-brand token never binds', () => {
    const s = store();
    try {
      const stale = captureFunnelClick(s, {
        brandId: BRAND, surface: 'lp', capturedAt: 1_000, params: { gclid: 'g-stale' },
      });
      expect(bindFunnelRef(s, {
        brandId: BRAND, chatId: CHAT, text: funnelRefLine(mustToken(stale)), now: 1_000 + 31 * DAY,
      }).bound).toBe(false);

      const fresh = captureFunnelClick(s, {
        brandId: BRAND, surface: 'lp', capturedAt: 5_000, params: { gclid: 'g-fresh' },
      });
      expect(bindFunnelRef(s, {
        brandId: 'other-brand', chatId: CHAT, text: funnelRefLine(mustToken(fresh)), now: 6_000,
      }).bound).toBe(false);
      expect(bindFunnelRef(s, {
        brandId: BRAND, chatId: CHAT, text: funnelRefLine(mustToken(fresh)), now: 6_000,
      }).bound).toBe(true);
      // The same token in another chat's message is spent.
      expect(bindFunnelRef(s, {
        brandId: BRAND, chatId: OTHER_CHAT, text: funnelRefLine(mustToken(fresh)), now: 7_000,
      }).bound).toBe(false);
      expect(s.getOrigin(BRAND, OTHER_CHAT)).toBeUndefined();
    } finally {
      s.close();
    }
  });

  test('rejected params capture nothing and issue no token', () => {
    const s = store();
    try {
      expect(captureFunnelClick(s, {
        brandId: BRAND, surface: 'lp', params: { gclid: 'g-1', fbclid: 'fb-1' },
      }).token).toBeUndefined();
      expect(captureFunnelClick(s, { brandId: BRAND, surface: 'lp', params: {} }).token).toBeUndefined();
      expect(s.pendingClickCounts(BRAND, 10_000)).toMatchObject({ pending: 0, bound: 0, expired: 0 });
    } finally {
      s.close();
    }
  });

  test('operator counts separate pending, bound, and expired by platform', () => {
    const s = store();
    try {
      const a = captureFunnelClick(s, { brandId: BRAND, surface: 'lp', capturedAt: 1_000, params: { gclid: 'g-a' } });
      captureFunnelClick(s, { brandId: BRAND, surface: 'start', capturedAt: 1_000, params: { fbclid: 'fb-b' } });
      captureFunnelClick(s, { brandId: BRAND, surface: 'lp', capturedAt: 1_000, params: { utm_source: 'ig' } });
      bindFunnelRef(s, { brandId: BRAND, chatId: CHAT, text: funnelRefLine(mustToken(a)), now: 2_000 });
      const counts = s.pendingClickCounts(BRAND, 1_000 + 31 * DAY);
      expect(counts.bound).toBe(1);
      expect(counts.boundByPlatform).toEqual({ meta: 0, google: 1, organic: 0 });
      expect(counts.expired).toBe(2);
      expect(counts.pending).toBe(0);
    } finally {
      s.close();
    }
  });
});

describe('#463 funnel capture wiring: ref token extraction', () => {
  test('finds the token inside funnel summary text and ignores lookalikes', () => {
    const s = store();
    try {
      const captured = captureFunnelClick(s, {
        brandId: BRAND, surface: 'start', capturedAt: 100, params: { gclid: 'g-1' },
      });
      const token = mustToken(captured);
      expect(extractFunnelRefToken(`summary\n${funnelRefLine(token)}\nthanks`)).toBe(token);
      expect(extractFunnelRefToken('no ref here')).toBeUndefined();
      expect(extractFunnelRefToken('ref:SHORT')).toBeUndefined();
      expect(extractFunnelRefToken(`ref:${'A'.repeat(40)}`)).toBeUndefined();
    } finally {
      s.close();
    }
  });

  test('extraction stays linear on long adversarial text', () => {
    const hostile = 'ref:'.repeat(50_000) + 'A'.repeat(50_000);
    const started = performance.now();
    expect(extractFunnelRefToken(hostile)).toBeUndefined();
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe('#463 funnel capture wiring: handoff composes with conversion planning', () => {
  test('a bound Google click plans a conversion carrying the click time', () => {
    const s = store();
    try {
      const captured = captureFunnelClick(s, {
        brandId: BRAND, surface: 'lp', capturedAt: 3_000_000, params: { gclid: 'g-plan' },
      });
      bindFunnelRef(s, { brandId: BRAND, chatId: CHAT, text: funnelRefLine(mustToken(captured)), now: 4_000_000 });
      const plan = planConversion({
        brandId: BRAND, chatId: CHAT, stage: 'post_sale',
        origin: s.getOrigin(BRAND, CHAT), valueCents: 12_500, currency: 'egp',
        // The click is stamped at 3_000_000; judge expiry at the bind moment,
        // not the wall clock, so the test stays inside the Google window.
        now: 4_000_000,
      });
      expect(plan).toMatchObject({ plan: { platform: 'google', clickId: 'g-plan', eventName: 'Purchase', clickCapturedAt: 3_000_000 } });
    } finally {
      s.close();
    }
  });
});

describe('#463 funnel capture wiring: public capture route', () => {

  test('POST captures a click and returns the ref token', async () => {
    const { app, s } = appWithCapture();
    try {
      const res = await app.request('/api/attribution/funnel-capture', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ surface: 'lp', params: { gclid: 'g-http', utm_campaign: 'winter' } }),
      });
      expect(res.status).toBe(200);
      const body: unknown = await res.json();
      if (!body || typeof body !== 'object' || !('token' in body) || typeof body.token !== 'string') {
        throw new Error('capture route returned no token');
      }
      expect(body).toMatchObject({ captured: true });
      expect(bindFunnelRef(s, {
        brandId: BRAND, chatId: CHAT, text: funnelRefLine(body.token), now: Date.now(),
      }).bound).toBe(true);
    } finally {
      s.close();
    }
  });

  test('POST with unusable params captures nothing; oversized bodies are refused', async () => {
    const { app, s } = appWithCapture();
    try {
      const empty = await app.request('/api/attribution/funnel-capture', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ surface: 'lp', params: {} }),
      });
      expect(await empty.json()).toEqual({ captured: false });
      const oversized = await app.request('/api/attribution/funnel-capture', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ surface: 'lp', params: { gclid: 'g'.repeat(8_000) } }),
      });
      expect(oversized.status).toBe(413);
    } finally {
      s.close();
    }
  });

  test('landing GET with click params sets the first-touch ref cookie once', async () => {
    const { app, s } = appWithCapture();
    try {
      app.get('/lp/:vertical', (c) => c.text('landing'));
      const first = await app.request('/lp/clinics?gclid=g-cookie&utm_source=google');
      expect(first.status).toBe(200);
      const cookie = first.headers.get('set-cookie') ?? '';
      expect(cookie).toContain('wa_attr_ref=');
      const token = /wa_attr_ref=([0-9A-Z]+)/.exec(cookie)?.[1];
      if (!token) throw new Error('landing GET set no ref cookie');
      // A second click must not overwrite the first touch's cookie.
      const second = await app.request('/lp/clinics?gclid=g-second', {
        headers: { cookie: `wa_attr_ref=${token}` },
      });
      expect(second.headers.get('set-cookie') ?? '').not.toContain('wa_attr_ref=');
      expect(bindFunnelRef(s, {
        brandId: BRAND, chatId: CHAT, text: funnelRefLine(token), now: Date.now(),
      }).bound).toBe(true);
      expect(s.getOrigin(BRAND, CHAT)).toMatchObject({ platform: 'google', clickId: 'g-cookie' });
    } finally {
      s.close();
    }
  });

  test('a rotated X-Forwarded-For from an untrusted peer buys no fresh allowance', async () => {
    const { app, s } = appWithCapture();
    try {
      const statuses: number[] = [];
      for (let index = 0; index < 35; index += 1) {
        const res = await app.request('/api/attribution/funnel-capture', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-forwarded-for': `198.51.100.${index}` },
          body: JSON.stringify({ surface: 'lp', params: { gclid: `g-${index}` } }),
        });
        statuses.push(res.status);
      }
      expect(statuses.filter((status) => status === 429).length).toBeGreaterThan(0);
    } finally {
      s.close();
    }
  });

  test('landing GETs share the capture limiter and keep serving the page when throttled', async () => {
    const { app, s } = appWithCapture();
    try {
      app.get('/lp/:vertical', (c) => c.text('landing'));
      let cookies = 0;
      for (let index = 0; index < 40; index += 1) {
        const res = await app.request(`/lp/clinics?gclid=g-flood-${index}`);
        expect(res.status).toBe(200);
        expect(await res.text()).toBe('landing');
        if ((res.headers.get('set-cookie') ?? '').includes('wa_attr_ref=')) cookies += 1;
      }
      // The window allows 30 capture writes; the rest serve the page without writing a row.
      expect(cookies).toBe(30);
      expect(s.pendingClickCounts(BRAND).pending).toBe(30);
    } finally {
      s.close();
    }
  });
});
