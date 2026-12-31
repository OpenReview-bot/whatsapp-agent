import { describe, expect, test } from 'bun:test';
import type { EmbeddedSignupConfig } from '../src/transport/meta-embedded-signup-config';
import {
  completeEmbeddedSignup,
  EmbeddedSignupError,
  registerEmbeddedSignupNumber,
} from '../src/transport/meta-embedded-signup';

// #901: placeholder Meta values only. No real Meta app exists for this project yet, and CI
// never calls graph.facebook.com: every Graph answer below comes from the fake fetch.
const APP_ID = '100000000000001';
const CONFIG_ID = '200000000000002';
const WABA_ID = '300000000000003';
const PHONE_ID = '400000000000004';
const APP_SECRET = ['placeholder', 'app', 'secret', 'value'].join('-');
const CODE = 'placeholder-signup-code-123';
const TOKEN = ['placeholder', 'business', 'token', 'value'].join('-');

const config: EmbeddedSignupConfig = { appId: APP_ID, configId: CONFIG_ID, appSecret: APP_SECRET, graphVersion: 'v21.0' };

interface Call { url: string; method: string; auth?: string; body?: string }

function graphFake(answers: { coexistence?: boolean; fail?: string; subscribed?: boolean } = {}) {
  const calls: Call[] = [];
  const fetcher = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : input instanceof URL ? input.href : input;
    const headers = new Headers(init?.headers);
    calls.push({ url, method: init?.method ?? 'GET', auth: headers.get('Authorization') ?? undefined, body: typeof init?.body === 'string' ? init.body : undefined });
    const path = new URL(url).pathname;
    const step = path.endsWith('/oauth/access_token') ? 'exchange'
      : path.endsWith('/subscribed_apps') ? 'subscribe'
        : path.endsWith('/register') ? 'register' : 'lookup';
    if (answers.fail === step) return Response.json({ error: { message: 'denied', code: 190, fbtrace_id: 'trace' } }, { status: 400 });
    if (step === 'exchange') return Response.json({ access_token: TOKEN, token_type: 'bearer' });
    if (step === 'lookup') return Response.json({ is_on_biz_app: answers.coexistence === true, platform_type: 'CLOUD_API', display_phone_number: '+20 100 000 0000', id: PHONE_ID });
    if (step === 'subscribe') return Response.json({ success: answers.subscribed !== false });
    return Response.json({ success: true });
  };
  return { calls, fetch: fetcher };
}

describe('completing Embedded Signup', () => {
  test('a new number: exchange, lookup, subscribe, then register with the PIN', async () => {
    const graph = graphFake();
    const result = await completeEmbeddedSignup(config, { code: CODE, wabaId: WABA_ID, phoneNumberId: PHONE_ID, pin: '123456' }, graph);
    expect(result).toEqual({ wabaId: WABA_ID, phoneNumberId: PHONE_ID, coexistence: false, registration: 'registered', displayPhoneNumber: '+20 100 000 0000', accessToken: TOKEN });
    expect(graph.calls.map((call) => `${call.method} ${new URL(call.url).pathname}`)).toEqual([
      'GET /v21.0/oauth/access_token',
      `GET /v21.0/${PHONE_ID}`,
      `POST /v21.0/${WABA_ID}/subscribed_apps`,
      `POST /v21.0/${PHONE_ID}/register`,
    ]);
    expect(graph.calls[0]?.auth).toBeUndefined();
    expect(graph.calls.slice(1).every((call) => call.auth === `Bearer ${TOKEN}`)).toBe(true);
    expect(JSON.parse(graph.calls[3]?.body ?? '{}')).toEqual({ messaging_product: 'whatsapp', pin: '123456' });
  });

  test('a coexistence number is subscribed but never re-registered', async () => {
    const graph = graphFake({ coexistence: true });
    const result = await completeEmbeddedSignup(config, { code: CODE, wabaId: WABA_ID, phoneNumberId: PHONE_ID, pin: '123456' }, graph);
    expect(result.coexistence).toBe(true);
    expect(result.registration).toBe('skipped_coexistence');
    expect(graph.calls.some((call) => call.url.endsWith('/register'))).toBe(false);
  });

  test('without a PIN the token is kept and the result asks for one, so the popup need not be repeated', async () => {
    const graph = graphFake();
    const result = await completeEmbeddedSignup(config, { code: CODE, wabaId: WABA_ID, phoneNumberId: PHONE_ID }, graph);
    expect(result.registration).toBe('needs_pin');
    expect(graph.calls.some((call) => call.url.endsWith('/register'))).toBe(false);
    await registerEmbeddedSignupNumber(config, { phoneNumberId: PHONE_ID, pin: '654321', accessToken: TOKEN }, graph);
    expect(graph.calls.at(-1)?.url.endsWith(`/${PHONE_ID}/register`)).toBe(true);
  });

  test('malformed input is refused before Meta is called', async () => {
    for (const input of [
      { code: 'x', wabaId: WABA_ID, phoneNumberId: PHONE_ID },
      { code: CODE, wabaId: 'waba', phoneNumberId: PHONE_ID },
      { code: CODE, wabaId: WABA_ID, phoneNumberId: '../me' },
      { code: CODE, wabaId: WABA_ID, phoneNumberId: PHONE_ID, pin: '12' },
    ]) {
      const graph = graphFake();
      const failure = await completeEmbeddedSignup(config, input, graph).catch((err: unknown) => err);
      expect(failure).toBeInstanceOf(EmbeddedSignupError);
      expect(graph.calls).toHaveLength(0);
    }
  });

  for (const step of ['exchange', 'lookup', 'subscribe', 'register'] as const) {
    test(`a refusal at the ${step} step stops there and leaks no secret`, async () => {
      const graph = graphFake({ fail: step });
      const failure = await completeEmbeddedSignup(config, { code: CODE, wabaId: WABA_ID, phoneNumberId: PHONE_ID, pin: '123456' }, graph).catch((err: unknown) => err);
      if (!(failure instanceof EmbeddedSignupError)) throw new Error('expected an EmbeddedSignupError');
      expect(failure.step).toBe(step);
      expect(failure.code).toBe('meta_failed');
      const shown = `${failure.message} ${JSON.stringify(failure.metaError ?? {})}`;
      for (const secret of [APP_SECRET, CODE, TOKEN]) expect(shown).not.toContain(secret);
    });
  }

  test('a subscription Meta does not confirm fails closed', async () => {
    const graph = graphFake({ subscribed: false });
    const failure = await completeEmbeddedSignup(config, { code: CODE, wabaId: WABA_ID, phoneNumberId: PHONE_ID, pin: '123456' }, graph).catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(EmbeddedSignupError);
    expect(graph.calls.some((call) => call.url.endsWith('/register'))).toBe(false);
  });
});
