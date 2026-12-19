import { describe, expect, test } from 'bun:test';
import { isRecord } from '../src/mcp/records';
import {
  buildMetaEventPayload, classifyMetaResponse, createMetaConversionsSender, type PlannedConversion,
} from '../src/attribution';

const CONFIG = {
  datasetId: 'DS-123',
  accessToken: 'token-abc',
  whatsappBusinessAccountId: 'WABA-9',
  partnerAgent: 'whatsapp-agent',
};

function conversion(overrides: Partial<PlannedConversion> = {}): PlannedConversion {
  return {
    brandId: 'brand-1',
    chatId: '201112223333@s.whatsapp.net',
    platform: 'meta',
    eventName: 'Purchase',
    clickId: 'clid-1',
    clickCapturedAt: Date.UTC(2026, 11, 19, 9, 0),
    idempotencyKey: 'meta:Purchase:brand-1:201112223333@s.whatsapp.net',
    valueCents: 25_000,
    currency: 'EGP',
    ...overrides,
  };
}

interface Captured { url: string; body: string; headers: Record<string, string> }

function fakeFetch(status: number, captured: Captured[], throwInstead = false) {
  return async (url: string, init: { method: string; headers: Record<string, string>; body: string }) => {
    captured.push({ url, body: init.body, headers: init.headers });
    if (throwInstead) throw new Error('socket hang up https://graph.facebook.com/v27.0/DS-123/events?access_token=token-abc');
    return { ok: status >= 200 && status < 300, status, text: async () => '{}' };
  };
}

describe('#463 Meta Conversions API payload', () => {
  test('matches the documented business_messaging shape, in seconds and decimal money', () => {
    const payload = buildMetaEventPayload(conversion(), CONFIG, 1_700_000_000.9);
    expect(payload).toEqual({
      data: [{
        event_name: 'Purchase',
        event_time: 1_700_000_000,
        action_source: 'business_messaging',
        messaging_channel: 'whatsapp',
        user_data: { whatsapp_business_account_id: 'WABA-9', ctwa_clid: 'clid-1' },
        custom_data: { currency: 'EGP', value: 250 },
      }],
      partner_agent: 'whatsapp-agent',
    });
  });

  test('omits custom_data when the deal carried no value, rather than sending a zero', () => {
    const payload = buildMetaEventPayload(conversion({ valueCents: undefined, currency: undefined }), CONFIG, 1_700_000_000);
    expect(payload.data[0]?.custom_data).toBeUndefined();
  });

  test('classifies a rejection as permanent and a 429 or 5xx as retryable', () => {
    expect(classifyMetaResponse(200)).toMatchObject({ ok: true });
    expect(classifyMetaResponse(400)).toMatchObject({ ok: false, retryable: false });
    expect(classifyMetaResponse(401)).toMatchObject({ ok: false, retryable: false });
    expect(classifyMetaResponse(429)).toMatchObject({ ok: false, retryable: true });
    expect(classifyMetaResponse(503)).toMatchObject({ ok: false, retryable: true });
  });
});

describe('#463 the Meta sender', () => {
  test('posts the documented body to the versioned dataset endpoint with a bearer token', async () => {
    const captured: Captured[] = [];
    const sender = createMetaConversionsSender({ ...CONFIG, fetchImpl: fakeFetch(200, captured) });
    expect(await sender.send(conversion())).toEqual({ ok: true });
    expect(captured).toHaveLength(1);
    expect(captured[0]?.url).toBe('https://graph.facebook.com/v27.0/DS-123/events');
    expect(captured[0]?.headers.authorization).toBe('Bearer token-abc');
    const body: unknown = JSON.parse(captured[0]?.body ?? '{}');
    expect(body).toMatchObject({ data: [{ user_data: { ctwa_clid: 'clid-1' }, event_name: 'Purchase' }] });
  });

  test('a rejected payload is permanent, a 503 is retryable', async () => {
    const rejected = createMetaConversionsSender({ ...CONFIG, fetchImpl: fakeFetch(400, []) });
    expect(await rejected.send(conversion())).toEqual({ ok: false, retryable: false, error: 'graph 400' });
    const unavailable = createMetaConversionsSender({ ...CONFIG, fetchImpl: fakeFetch(503, []) });
    expect(await unavailable.send(conversion())).toEqual({ ok: false, retryable: true, error: 'graph 503' });
  });

  test('a network failure is retryable and never carries the token or the URL', async () => {
    const sender = createMetaConversionsSender({ ...CONFIG, fetchImpl: fakeFetch(0, [], true) });
    const outcome = await sender.send(conversion());
    expect(outcome).toEqual({ ok: false, retryable: true, error: 'graph request failed' });
    expect(JSON.stringify(outcome)).not.toContain('token-abc');
  });

  test('event_time is when the conversion was recorded, not when the retry runs', async () => {
    const captured: Captured[] = [];
    const sender = createMetaConversionsSender({ ...CONFIG, fetchImpl: fakeFetch(200, captured) });
    const recorded = conversion();
    await sender.send(Object.assign(recorded, { attempts: 2, enqueuedAt: 1_700_000_000_000 }));
    const body: unknown = JSON.parse(captured[0]?.body ?? '{}');
    const first = isRecord(body) && Array.isArray(body.data) ? body.data[0] : undefined;
    expect(isRecord(first) ? first.event_time : undefined).toBe(1_700_000_000);
  });

  test('refuses a Google conversion instead of sending it to Meta', async () => {
    const captured: Captured[] = [];
    const sender = createMetaConversionsSender({ ...CONFIG, fetchImpl: fakeFetch(200, captured) });
    expect(await sender.send(conversion({ platform: 'google' })))
      .toEqual({ ok: false, retryable: false, error: 'google conversions have no sender configured' });
    expect(captured).toHaveLength(0);
  });
});
