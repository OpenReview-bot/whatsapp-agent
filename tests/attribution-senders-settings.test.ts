import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  AttributionStore, buildGoogleConversionPayload, buildMetaEventPayload,
  classifyGoogleResponse, createConversionSenderRouter, createGoogleConversionsSender,
  flushConversions, googleSenderFromEnv, hashEmailForGoogle, hashPhoneForGoogle,
  parseFunnelParams, planConversion,
  type PlannedConversion,
} from '../src/attribution';
import {
  DEFAULT_ATTRIBUTION_SETTINGS, attributionSettingsWarnings, effectiveWindows,
  parseAttributionSettingsPatch,
} from '../src/attribution/settings';
import { PLATFORM_WINDOW_MAXIMA } from '../src/attribution/sender-config';

const sha = (value: string): string => createHash('sha256').update(value).digest('hex');
const NOW = Date.UTC(2026, 11, 19, 9, 0);

function googleConversion(overrides: Partial<PlannedConversion> = {}): PlannedConversion {
  return {
    brandId: 'brand-1',
    chatId: '201112223333@s.whatsapp.net',
    platform: 'google',
    eventName: 'Purchase',
    clickId: 'gclid-1',
    clickCapturedAt: NOW - 86_400_000,
    idempotencyKey: 'google:Purchase:brand-1:201112223333@s.whatsapp.net',
    valueCents: 25_000,
    currency: 'EGP',
    ...overrides,
  };
}

const GOOGLE_CONFIG = {
  customerId: '1234567890',
  developerToken: 'dev-token',
  accessToken: 'access-token',
  conversionActions: { Purchase: '98765', QualifiedLead: 'customers/1234567890/conversionActions/555' },
};

describe('#463 Google offline conversion sender', () => {
  test('hashes identifiers the Google way: normalized email, E.164 phone, never raw', () => {
    expect(hashEmailForGoogle('  Person@Example.COM ')).toBe(sha('person@example.com'));
    expect(hashEmailForGoogle('not-an-email')).toBeUndefined();
    expect(hashPhoneForGoogle('201112223333@s.whatsapp.net')).toBe(sha('+201112223333'));
    expect(hashPhoneForGoogle('+20 111 222 3333')).toBe(sha('+201112223333'));
    expect(hashPhoneForGoogle('123')).toBeUndefined();
  });

  test('builds the uploadClickConversions shape with dedup order id and hashed identifiers', () => {
    const payload = buildGoogleConversionPayload(googleConversion(), GOOGLE_CONFIG, NOW);
    expect(payload).toEqual({
      conversions: [{
        gclid: 'gclid-1',
        conversionAction: 'customers/1234567890/conversionActions/98765',
        conversionDateTime: '2026-12-19 09:00:00+00:00',
        conversionValue: 250,
        currencyCode: 'EGP',
        orderId: sha('google:Purchase:brand-1:201112223333@s.whatsapp.net'),
        userIdentifiers: [{ hashedPhoneNumber: sha('+201112223333') }],
      }],
      partialFailure: true,
    });
    const serialized = JSON.stringify(payload);
    expect(serialized).not.toContain('201112223333@');
    expect(serialized).not.toContain('+201112223333');
  });

  test('uses the gbraid/wbraid field for iOS click kinds and accepts full resource names', () => {
    const payload = buildGoogleConversionPayload(
      googleConversion({ clickId: 'braid-1', clickIdKind: 'gbraid', eventName: 'QualifiedLead' }),
      GOOGLE_CONFIG, NOW,
    );
    expect(payload?.conversions[0]).toMatchObject({
      gbraid: 'braid-1',
      conversionAction: 'customers/1234567890/conversionActions/555',
    });
    expect(payload?.conversions[0]).not.toHaveProperty('gclid');
  });

  test('refuses to build a payload without a configured conversion action', () => {
    expect(buildGoogleConversionPayload(googleConversion({ eventName: 'Lead' }), GOOGLE_CONFIG, NOW)).toBeUndefined();
  });

  test('classifies 4xx permanent, 429/5xx retryable, and reads partial failures', () => {
    expect(classifyGoogleResponse(200, '{}')).toEqual({ ok: true, retryable: false, error: '' });
    expect(classifyGoogleResponse(400, '{}').retryable).toBe(false);
    expect(classifyGoogleResponse(429, '{}').retryable).toBe(true);
    expect(classifyGoogleResponse(503, '{}').retryable).toBe(true);
    const partial = JSON.stringify({ partialFailureError: { code: 3, message: 'invalid gclid', status: 'INVALID_ARGUMENT' } });
    expect(classifyGoogleResponse(200, partial)).toEqual({ ok: false, retryable: false, error: 'google partial failure INVALID_ARGUMENT' });
    const exhausted = JSON.stringify({ partialFailureError: { code: 8, message: 'quota', status: 'RESOURCE_EXHAUSTED' } });
    expect(classifyGoogleResponse(200, exhausted).retryable).toBe(true);
  });

  test('sends to the customer upload endpoint with developer token and never leaks it on failure', async () => {
    const captured: { url: string; headers: Record<string, string>; body: string }[] = [];
    const sender = createGoogleConversionsSender({
      ...GOOGLE_CONFIG,
      loginCustomerId: '9998887776',
      fetchImpl: async (url, init) => {
        captured.push({ url, headers: init.headers, body: init.body });
        return { ok: true, status: 200, text: async () => '{}' };
      },
    });
    expect(await sender.send(googleConversion())).toEqual({ ok: true });
    expect(captured[0]?.url).toBe('https://googleads.googleapis.com/v19/customers/1234567890:uploadClickConversions');
    expect(captured[0]?.headers['developer-token']).toBe('dev-token');
    expect(captured[0]?.headers.authorization).toBe('Bearer access-token');
    expect(captured[0]?.headers['login-customer-id']).toBe('9998887776');

    const failing = createGoogleConversionsSender({
      ...GOOGLE_CONFIG,
      fetchImpl: async () => { throw new Error('socket https://googleads.googleapis.com/?token=access-token'); },
    });
    const outcome = await failing.send(googleConversion());
    expect(outcome).toEqual({ ok: false, retryable: true, error: 'google request failed' });

    const wrongPlatform = await sender.send(googleConversion({ platform: 'meta' }));
    expect(wrongPlatform.ok).toBe(false);
  });

  test('builds from env only when fully configured; malformed action map means no sender', () => {
    const env = {
      WA_GOOGLE_ADS_CUSTOMER_ID: '123-456-7890',
      WA_GOOGLE_ADS_DEVELOPER_TOKEN: 'dev',
      WA_GOOGLE_ADS_ACCESS_TOKEN: 'tok',
      WA_GOOGLE_ADS_CONVERSION_ACTIONS: '{"Purchase":"98765"}',
    };
    expect(googleSenderFromEnv(env)).toBeDefined();
    expect(googleSenderFromEnv({ ...env, WA_GOOGLE_ADS_CONVERSION_ACTIONS: 'not json' })).toBeUndefined();
    expect(googleSenderFromEnv({ ...env, WA_GOOGLE_ADS_ACCESS_TOKEN: '' })).toBeUndefined();
    expect(googleSenderFromEnv({})).toBeUndefined();
  });
});

describe('#463 conversion sender router', () => {
  test('routes by platform and defers (never kills) unconfigured or disabled platforms', async () => {
    const sent: string[] = [];
    const router = createConversionSenderRouter({
      google: { send: async () => { sent.push('google'); return { ok: true }; } },
      isEnabled: (platform) => platform === 'google',
    });
    expect(await router.send(googleConversion())).toEqual({ ok: true });
    const metaOutcome = await router.send(googleConversion({ platform: 'meta' }));
    expect(metaOutcome).toMatchObject({ ok: false, retryable: true, defer: true });
    expect(sent).toEqual(['google']);
  });

  test('a deferred conversion keeps its attempts and waits instead of dying', async () => {
    const store = new AttributionStore({ dbPath: ':memory:' });
    try {
      store.enqueueConversion(googleConversion(), NOW);
      const router = createConversionSenderRouter({});
      const result = await flushConversions(store, router, NOW, 25, {});
      expect(result.deferred).toBe(1);
      expect(result.dead).toBe(0);
      const listed = store.listConversions('brand-1');
      expect(listed[0]).toMatchObject({ state: 'pending', attempts: 0, platform: 'google' });
    } finally {
      store.close();
    }
  });
});

describe('#463 funnel gbraid/wbraid capture', () => {
  test('parses gbraid and wbraid as Google click kinds and still refuses conflicts', () => {
    expect(parseFunnelParams({ gbraid: 'braid-9' })).toMatchObject({ gbraid: 'braid-9' });
    expect(parseFunnelParams({ wbraid: 'wbraid-9' })).toMatchObject({ wbraid: 'wbraid-9' });
    expect(parseFunnelParams({ gclid: 'g1', gbraid: 'b1' })).toBeUndefined();
    expect(parseFunnelParams({ gbraid: 'bad id!' })).toBeUndefined();
  });
});

describe('#463 Lead Ads origin conversions', () => {
  test('Lead is allowed on a leadgen (page-origin) origin but still refused on ctwa', () => {
    const leadgen = planConversion({
      brandId: 'brand-1', chatId: '201112223333@s.whatsapp.net', stage: 'value_framing',
      rules: { value_framing: 'Lead' },
      origin: {
        platform: 'meta', clickId: '123456789', clickIdKind: 'leadgen',
        capturedAt: NOW - 1000, proofHash: 'x',
      },
      now: NOW,
    });
    expect(leadgen).toMatchObject({ plan: { eventName: 'Lead', clickIdKind: 'leadgen' } });

    const ctwa = planConversion({
      brandId: 'brand-1', chatId: '201112223333@s.whatsapp.net', stage: 'value_framing',
      rules: { value_framing: 'Lead' },
      origin: {
        platform: 'meta', clickId: 'clid-1', clickIdKind: 'ctwa_clid',
        capturedAt: NOW - 1000, proofHash: 'x',
      },
      now: NOW,
    });
    expect(ctwa).toEqual({ skipped: 'lead_on_click_to_whatsapp' });
  });

  test('the Meta payload for a leadgen conversion carries lead_id, not ctwa_clid', () => {
    const payload = buildMetaEventPayload(
      googleConversion({ platform: 'meta', eventName: 'Lead', clickId: '123456789', clickIdKind: 'leadgen' }),
      { whatsappBusinessAccountId: 'WABA-9' }, NOW / 1000,
    );
    expect(payload.data[0]).toMatchObject({
      event_name: 'Lead', action_source: 'system_generated', user_data: { lead_id: '123456789' },
    });
    expect(JSON.stringify(payload)).not.toContain('ctwa_clid');
  });
});

describe('#463 attribution rules settings', () => {
  test('defaults mirror the stage rules and platform maxima; agent origin stays off', () => {
    expect(DEFAULT_ATTRIBUTION_SETTINGS.stageEvents).toEqual({
      value_framing: 'QualifiedLead', closing: 'InitiateCheckout', post_sale: 'Purchase',
    });
    expect(DEFAULT_ATTRIBUTION_SETTINGS.agentOriginEnabled).toBe(false);
    expect(DEFAULT_ATTRIBUTION_SETTINGS.sendersEnabled).toEqual({ meta: true, google: true });
  });

  test('parses a patch, clamps windows to platform maxima, and refuses unknown events', () => {
    const parsed = parseAttributionSettingsPatch({
      stageEvents: { post_sale: 'Purchase', discovery: 'Lead', closing: '' },
      windowsDays: { googleClick: 365, metaClick: 3 },
      sendersEnabled: { google: false },
      agentOriginEnabled: true,
    });
    expect(parsed).toMatchObject({
      patch: {
        stageEvents: { post_sale: 'Purchase', discovery: 'Lead' },
        windowsDays: { googleClick: 90, metaClick: 3 },
        sendersEnabled: { google: false },
        agentOriginEnabled: true,
      },
    });
    expect(parseAttributionSettingsPatch({ stageEvents: { post_sale: 'Explode' } })).toMatchObject({ error: expect.any(String) });
    expect(parseAttributionSettingsPatch({ windowsDays: { metaClick: -1 } })).toMatchObject({ error: expect.any(String) });
    expect(parseAttributionSettingsPatch('nope')).toMatchObject({ error: expect.any(String) });
  });

  test('warnings name the Lead-on-ctwa guard and disabled or unconfigured senders', () => {
    const settings = {
      ...DEFAULT_ATTRIBUTION_SETTINGS,
      stageEvents: { discovery: 'Lead' },
      sendersEnabled: { meta: true, google: false },
    };
    const warnings = attributionSettingsWarnings(settings, {
      pendingByPlatform: { meta: 0, google: 2 },
      configured: { meta: false, google: true },
    });
    expect(warnings).toContain('lead_on_meta_click_refused');
    expect(warnings).toContain('google_sender_disabled_with_pending');
    expect(warnings).toContain('meta_sender_not_configured');
  });

  test('effective windows are the tightest of settings, env and platform maxima', () => {
    const settings = {
      ...DEFAULT_ATTRIBUTION_SETTINGS,
      windowsDays: { metaClick: 2, metaSend: 7, googleClick: 30, googleSend: 90 },
    };
    const windows = effectiveWindows(settings, PLATFORM_WINDOW_MAXIMA);
    expect(windows.meta.clickWindowMs).toBe(2 * 86_400_000);
    expect(windows.google.clickWindowMs).toBe(30 * 86_400_000);
    expect(windows.google.sendWindowMs).toBe(90 * 86_400_000);
  });

  test('settings round-trip through the store and survive a reopen', () => {
    const store = new AttributionStore({ dbPath: ':memory:' });
    try {
      expect(store.getAttributionSettings('brand-1')).toEqual(DEFAULT_ATTRIBUTION_SETTINGS);
      const saved = store.saveAttributionSettings('brand-1', {
        ...DEFAULT_ATTRIBUTION_SETTINGS, agentOriginEnabled: true,
      }, NOW);
      expect(saved.agentOriginEnabled).toBe(true);
      expect(store.getAttributionSettings('brand-1').agentOriginEnabled).toBe(true);
      expect(store.getAttributionSettings('brand-2').agentOriginEnabled).toBe(false);
    } finally {
      store.close();
    }
  });

  test('sender health counts by platform and retry revives only dead or pending rows', () => {
    const store = new AttributionStore({ dbPath: ':memory:' });
    try {
      const conv = googleConversion();
      store.enqueueConversion(conv, NOW);
      store.markConversionFailed(conv.idempotencyKey, { attempts: 5, nextAttemptAt: NOW, dead: true, error: 'google 400' });
      const health = store.conversionHealth('brand-1');
      expect(health.google).toMatchObject({ pending: 0, sent: 0, dead: 1, suppressed: 0, lastError: 'google 400' });
      expect(health.meta).toMatchObject({ pending: 0, sent: 0, dead: 0, suppressed: 0 });

      expect(store.retryConversion(conv.idempotencyKey, NOW + 1000)).toBe(true);
      expect(store.listConversions('brand-1')[0]).toMatchObject({ state: 'pending', attempts: 0 });
      store.markConversionSent(conv.idempotencyKey, NOW + 2000);
      expect(store.retryConversion(conv.idempotencyKey, NOW + 3000)).toBe(false);
    } finally {
      store.close();
    }
  });
});
