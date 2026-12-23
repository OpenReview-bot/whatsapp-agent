import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { Hono } from 'hono';
import { OwnerAgenda } from '../src/agenda/owner-agenda';
import { registerOwnerAgendaRoutes } from '../src/agenda/owner-agenda-routes';
import { parseCalendarBinding } from '../src/agenda/calendar-binding';
import {
  OAuthAcquisition, OAuthAcquisitionError, pkceChallenge, validRedirectUri,
  validateMicrosoftTenant,
} from '../src/agenda/oauth-acquisition';
import { OAuthTokenProvider } from '../src/agenda/oauth-token';
import { AGENDA_SCHEDULE } from './helpers/agenda-fakes';
import { isRecord } from '../src/domain/sqlite-values';

// #461 remainder: OAuth authorization-code acquisition + Microsoft tenant
// picker. Fake transports only; dummy secrets built dynamically (BK-AI-SEC-001).

const NOW = Date.parse('2026-12-21T08:00:00Z');
const KNOWN = '201111222333@s.whatsapp.net';
const ACCESS = ['ya29', 'dummy', 'access'].join('-');
const REFRESH = ['1//0', 'dummy', 'refresh'].join('-');
const CLIENT_ID = ['dummy', 'client', 'id'].join('-');
const CLIENT_SECRET = ['GOCSPX', 'dummy', 'secret'].join('-');
const CODE = ['4/0', 'dummy', 'authcode'].join('-');
const REDIRECT = 'https://owner.example.com/agenda';
const GUID = '123e4567-e89b-12d3-a456-426614174000';
const ENV = { WA_CAL_CLIENT_ID: CLIENT_ID, WA_CAL_CLIENT_SECRET: CLIENT_SECRET };

type FakeResponse = { ok: boolean; status: number; json(): Promise<unknown> };
const jsonResponse = (status: number, payload: unknown): FakeResponse =>
  ({ ok: status >= 200 && status < 300, status, json: async () => payload });

function googleBinding() {
  const binding = parseCalendarBinding({
    providerId: 'p1', kind: 'google', calendarId: 'owner@example.com', tokenEnv: 'WA_CAL_TOKEN',
    refreshTokenEnv: 'WA_CAL_REFRESH', clientIdEnv: 'WA_CAL_CLIENT_ID', clientSecretEnv: 'WA_CAL_CLIENT_SECRET',
  });
  if (!binding) throw new Error('binding parse failed');
  return binding;
}

function microsoftBinding(tenant?: string) {
  const binding = parseCalendarBinding({
    providerId: 'p1', kind: 'microsoft', calendarId: '', tokenEnv: 'WA_CAL_TOKEN',
    refreshTokenEnv: 'WA_CAL_REFRESH', clientIdEnv: 'WA_CAL_CLIENT_ID', clientSecretEnv: 'WA_CAL_CLIENT_SECRET',
    ...(tenant === undefined ? {} : { microsoftTenant: tenant }),
  });
  if (!binding) throw new Error('binding parse failed');
  return binding;
}

test('microsoft tenant validation accepts named tenants and GUIDs, rejects everything else', () => {
  expect(validateMicrosoftTenant('common')).toBe('common');
  expect(validateMicrosoftTenant('organizations')).toBe('organizations');
  expect(validateMicrosoftTenant('consumers')).toBe('consumers');
  expect(validateMicrosoftTenant(GUID)).toBe(GUID);
  expect(validateMicrosoftTenant(GUID.toUpperCase())).toBe(GUID);
  expect(validateMicrosoftTenant(undefined)).toBe('common');
  expect(validateMicrosoftTenant('')).toBe('common');
  expect(validateMicrosoftTenant('evil.example.com')).toBeNull();
  expect(validateMicrosoftTenant('../common')).toBeNull();
  expect(validateMicrosoftTenant('123e4567-e89b-12d3-a456')).toBeNull();
  expect(validateMicrosoftTenant(42)).toBeNull();
});

test('binding parse carries the tenant for microsoft and refuses it for google', () => {
  expect(microsoftBinding().microsoftTenant).toBe('common');
  expect(microsoftBinding('organizations').microsoftTenant).toBe('organizations');
  expect(microsoftBinding(GUID).microsoftTenant).toBe(GUID);
  expect(parseCalendarBinding({
    providerId: 'p1', kind: 'microsoft', calendarId: '', tokenEnv: 'WA_CAL_TOKEN', microsoftTenant: 'not a tenant',
  })).toBeNull();
  expect(parseCalendarBinding({
    providerId: 'p1', kind: 'google', calendarId: 'owner@example.com', tokenEnv: 'WA_CAL_TOKEN',
    microsoftTenant: 'common',
  })).toBeNull();
  expect(googleBinding().microsoftTenant).toBeNull();
});

test('redirect uri validation requires https (or loopback http) without credentials or fragments', () => {
  expect(validRedirectUri(REDIRECT)).toBe(REDIRECT);
  expect(validRedirectUri('http://localhost:3000/agenda')).toBe('http://localhost:3000/agenda');
  expect(validRedirectUri('http://127.0.0.1:3000/agenda')).toBe('http://127.0.0.1:3000/agenda');
  expect(validRedirectUri('http://owner.example.com/agenda')).toBeNull();
  expect(validRedirectUri('https://user:pass@owner.example.com/agenda')).toBeNull();
  expect(validRedirectUri('https://owner.example.com/agenda#frag')).toBeNull();
  expect(validRedirectUri('not a url')).toBeNull();
  expect(validRedirectUri(42)).toBeNull();
});

test('acquisition start builds a PKCE authorize URL bound to a single-use state nonce', async () => {
  const acquisition = new OAuthAcquisition({ env: ENV, fetchFn: async () => jsonResponse(200, {}), now: () => NOW });
  const start = acquisition.start(googleBinding(), REDIRECT);
  const url = new URL(start.authorizeUrl);
  expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
  expect(url.searchParams.get('response_type')).toBe('code');
  expect(url.searchParams.get('client_id')).toBe(CLIENT_ID);
  expect(url.searchParams.get('redirect_uri')).toBe(REDIRECT);
  expect(url.searchParams.get('access_type')).toBe('offline');
  expect(url.searchParams.get('code_challenge_method')).toBe('S256');
  const challenge = url.searchParams.get('code_challenge') ?? '';
  expect(challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(url.searchParams.get('scope')).toContain('calendar');
  const state = url.searchParams.get('state') ?? '';
  expect(state.length).toBeGreaterThanOrEqual(32);
  expect(start.expiresAtMs).toBeGreaterThan(NOW);
  // A second start mints a fresh nonce and challenge.
  const again = new URL(acquisition.start(googleBinding(), REDIRECT).authorizeUrl);
  expect(again.searchParams.get('state')).not.toBe(state);
  expect(again.searchParams.get('code_challenge')).not.toBe(challenge);
});

test('pkce challenge is the base64url SHA-256 of the verifier', () => {
  const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
  const expected = createHash('sha256').update(verifier).digest('base64url');
  expect(pkceChallenge(verifier)).toBe(expected);
});

test('microsoft authorize and token endpoints follow the picked tenant', async () => {
  const tokenUrls: string[] = [];
  const acquisition = new OAuthAcquisition({
    env: ENV, now: () => NOW,
    fetchFn: async (url, init) => {
      tokenUrls.push(url);
      const form = new URLSearchParams(init.body ?? '');
      return form.get('grant_type') === 'authorization_code'
        ? jsonResponse(200, { access_token: ACCESS, refresh_token: REFRESH, expires_in: 3600 })
        : jsonResponse(200, { access_token: ACCESS, expires_in: 3600 });
    },
  });
  const start = acquisition.start(microsoftBinding(GUID), REDIRECT);
  const url = new URL(start.authorizeUrl);
  expect(url.origin + url.pathname).toBe(`https://login.microsoftonline.com/${GUID}/oauth2/v2.0/authorize`);
  expect(url.searchParams.get('scope')).toContain('offline_access');
  const result = await acquisition.complete({
    state: url.searchParams.get('state') ?? '', code: CODE,
  });
  expect(result.refreshToken).toBe(REFRESH);
  expect(result.tenant).toBe(GUID);
  expect(tokenUrls[0]).toBe(`https://login.microsoftonline.com/${GUID}/oauth2/v2.0/token`);
  expect(result.health.state).toBe('ok');
  expect(result.health.tenant).toBe(GUID);
});

test('refresh exchange uses the tenant endpoint after acquisition', async () => {
  const urls: string[] = [];
  const provider = new OAuthTokenProvider({
    kind: 'microsoft', microsoftTenant: 'organizations',
    refreshTokenEnv: 'WA_CAL_REFRESH', clientIdEnv: 'WA_CAL_CLIENT_ID', clientSecretEnv: 'WA_CAL_CLIENT_SECRET',
    env: { WA_CAL_REFRESH: REFRESH, ...ENV }, now: () => NOW,
    fetchFn: async (url) => {
      urls.push(url);
      return jsonResponse(200, { access_token: ACCESS, expires_in: 3600 });
    },
  });
  await provider.getAccessToken();
  expect(urls[0]).toBe('https://login.microsoftonline.com/organizations/oauth2/v2.0/token');
  expect((await provider.health()).tenant).toBe('organizations');
});

test('code exchange sends the PKCE verifier and returns the refresh token exactly once', async () => {
  const forms: URLSearchParams[] = [];
  const acquisition = new OAuthAcquisition({
    env: ENV, now: () => NOW,
    fetchFn: async (_url, init) => {
      const form = new URLSearchParams(init.body ?? '');
      forms.push(form);
      return form.get('grant_type') === 'authorization_code'
        ? jsonResponse(200, { access_token: ACCESS, refresh_token: REFRESH, expires_in: 3600, token_type: 'Bearer' })
        : jsonResponse(200, { access_token: ACCESS, expires_in: 3600 });
    },
  });
  const start = acquisition.start(googleBinding(), REDIRECT);
  const url = new URL(start.authorizeUrl);
  const state = url.searchParams.get('state') ?? '';
  const result = await acquisition.complete({ state, code: CODE });
  expect(result.refreshToken).toBe(REFRESH);
  expect(result.refreshTokenEnv).toBe('WA_CAL_REFRESH');
  expect(result.health.state).toBe('ok');
  expect(JSON.stringify(result.health)).not.toContain(REFRESH);
  const exchange = forms[0];
  expect(exchange?.get('grant_type')).toBe('authorization_code');
  expect(exchange?.get('code')).toBe(CODE);
  expect(exchange?.get('redirect_uri')).toBe(REDIRECT);
  const verifier = exchange?.get('code_verifier') ?? '';
  expect(pkceChallenge(verifier)).toBe(url.searchParams.get('code_challenge') ?? '');
  // The state is consumed: a second completion with it fails closed.
  const replay = await acquisition.complete({ state, code: CODE }).catch((err: unknown) => err);
  expect(replay).toBeInstanceOf(OAuthAcquisitionError);
  if (!(replay instanceof OAuthAcquisitionError)) throw new Error('wrong failure');
  expect(replay.code).toBe('invalid_state');
});

test('tampered or unknown state fails closed without any token exchange', async () => {
  let exchanges = 0;
  const acquisition = new OAuthAcquisition({
    env: ENV, now: () => NOW,
    fetchFn: async () => {
      exchanges++;
      return jsonResponse(200, { access_token: ACCESS, refresh_token: REFRESH, expires_in: 3600 });
    },
  });
  const start = acquisition.start(googleBinding(), REDIRECT);
  const state = new URL(start.authorizeUrl).searchParams.get('state') ?? '';
  const tampered = `${state.slice(0, -1)}${state.endsWith('A') ? 'B' : 'A'}`;
  for (const bad of [tampered, 'totally-unknown-state-value-000000', '']) {
    const failure = await acquisition.complete({ state: bad, code: CODE }).catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(OAuthAcquisitionError);
    if (!(failure instanceof OAuthAcquisitionError)) throw new Error('wrong failure');
    expect(failure.code).toBe('invalid_state');
  }
  expect(exchanges).toBe(0);
  // The genuine state still works after tamper attempts.
  const ok = await acquisition.complete({ state, code: CODE });
  expect(ok.refreshToken).toBe(REFRESH);
});

test('expired state and provider error callbacks fail closed', async () => {
  let clock = NOW;
  let exchanges = 0;
  const acquisition = new OAuthAcquisition({
    env: ENV, now: () => clock,
    fetchFn: async () => {
      exchanges++;
      return jsonResponse(200, { access_token: ACCESS, refresh_token: REFRESH, expires_in: 3600 });
    },
  });
  const first = new URL(acquisition.start(googleBinding(), REDIRECT).authorizeUrl);
  clock = NOW + 11 * 60_000; // past the 10-minute acquisition window
  const expired = await acquisition.complete({ state: first.searchParams.get('state') ?? '', code: CODE })
    .catch((err: unknown) => err);
  if (!(expired instanceof OAuthAcquisitionError)) throw new Error('wrong failure');
  expect(expired.code).toBe('expired_state');

  clock = NOW;
  const second = new URL(acquisition.start(googleBinding(), REDIRECT).authorizeUrl);
  const refused = await acquisition.complete({ state: second.searchParams.get('state') ?? '', error: 'access_denied' })
    .catch((err: unknown) => err);
  if (!(refused instanceof OAuthAcquisitionError)) throw new Error('wrong failure');
  expect(refused.code).toBe('provider_error');
  expect(exchanges).toBe(0);
});

test('a replayed authorization code is refused before a second exchange', async () => {
  let codeExchanges = 0;
  const acquisition = new OAuthAcquisition({
    env: ENV, now: () => NOW,
    fetchFn: async (_url, init) => {
      const form = new URLSearchParams(init.body ?? '');
      if (form.get('grant_type') === 'authorization_code') codeExchanges++;
      return jsonResponse(200, { access_token: ACCESS, refresh_token: REFRESH, expires_in: 3600 });
    },
  });
  const first = new URL(acquisition.start(googleBinding(), REDIRECT).authorizeUrl);
  await acquisition.complete({ state: first.searchParams.get('state') ?? '', code: CODE });
  // Fresh state, same code: replay must be caught locally, not by the provider.
  const second = new URL(acquisition.start(googleBinding(), REDIRECT).authorizeUrl);
  const replay = await acquisition.complete({ state: second.searchParams.get('state') ?? '', code: CODE })
    .catch((err: unknown) => err);
  if (!(replay instanceof OAuthAcquisitionError)) throw new Error('wrong failure');
  expect(replay.code).toBe('code_replay');
  expect(codeExchanges).toBe(1);
});

test('exchange without a refresh token, or with a provider refusal, fails closed', async () => {
  let mode: 'no-refresh' | 'refused' | 'missing-env' = 'no-refresh';
  const acquisition = new OAuthAcquisition({
    env: ENV, now: () => NOW,
    fetchFn: async () => mode === 'refused'
      ? jsonResponse(400, { error: 'invalid_grant' })
      : jsonResponse(200, { access_token: ACCESS, expires_in: 3600 }),
  });
  const attempt = async () => {
    const url = new URL(acquisition.start(googleBinding(), REDIRECT).authorizeUrl);
    return acquisition.complete({ state: url.searchParams.get('state') ?? '', code: `${CODE}-${mode}` })
      .catch((err: unknown) => err);
  };
  const noRefresh = await attempt();
  if (!(noRefresh instanceof OAuthAcquisitionError)) throw new Error('wrong failure');
  expect(noRefresh.code).toBe('no_refresh_token');
  mode = 'refused';
  const refused = await attempt();
  if (!(refused instanceof OAuthAcquisitionError)) throw new Error('wrong failure');
  expect(refused.code).toBe('exchange_failed');
  expect(JSON.stringify(refused)).not.toContain(CLIENT_SECRET);

  // Credentials present at start, gone by callback: complete fails closed.
  const vanishingEnv: Record<string, string | undefined> = { ...ENV };
  const bare = new OAuthAcquisition({ env: vanishingEnv, now: () => NOW, fetchFn: async () => jsonResponse(200, {}) });
  const url = new URL(bare.start(googleBinding(), REDIRECT).authorizeUrl);
  delete vanishingEnv.WA_CAL_CLIENT_SECRET;
  const missing = await bare.complete({ state: url.searchParams.get('state') ?? '', code: CODE })
    .catch((err: unknown) => err);
  if (!(missing instanceof OAuthAcquisitionError)) throw new Error('wrong failure');
  expect(missing.code).toBe('missing_credentials');
});

test('acquisition routes are owner-only, show the refresh token once, and never persist it', async () => {
  const db = new Database(':memory:');
  const agenda = new OwnerAgenda(db, 'owner-brand', id => id === KNOWN, () => NOW, {
    oauth: {
      env: ENV,
      fetchFn: async (_url, init) => {
        const form = new URLSearchParams(init.body ?? '');
        return form.get('grant_type') === 'authorization_code'
          ? jsonResponse(200, { access_token: ACCESS, refresh_token: REFRESH, expires_in: 3600 })
          : jsonResponse(200, { access_token: ACCESS, expires_in: 3600 });
      },
    },
  });
  expect(agenda.configure(AGENDA_SCHEDULE)).toBe(true);
  expect(agenda.configureCalendar({
    providerId: 'p1', kind: 'microsoft', calendarId: '', tokenEnv: 'WA_CAL_TOKEN',
    refreshTokenEnv: 'WA_CAL_REFRESH', clientIdEnv: 'WA_CAL_CLIENT_ID', clientSecretEnv: 'WA_CAL_CLIENT_SECRET',
    microsoftTenant: 'organizations',
  })).toBe(true);
  expect(agenda.calendarBinding('p1')?.microsoftTenant).toBe('organizations');

  const app = new Hono();
  registerOwnerAgendaRoutes(app, agenda, c => c.req.header('x-owner') === 'yes');
  const call = async (path: string, body: unknown, owner: boolean) => {
    const res = await app.request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(owner ? { 'x-owner': 'yes' } : {}) },
      body: JSON.stringify(body),
    });
    const parsed: unknown = await res.json().catch(() => null);
    return { status: res.status, body: isRecord(parsed) ? parsed : null };
  };

  const refused = await call('/api/agenda/calendar/oauth/start', { providerId: 'p1', redirectUri: REDIRECT }, false);
  expect(refused.status).toBe(403);

  const started = await call('/api/agenda/calendar/oauth/start', { providerId: 'p1', redirectUri: REDIRECT }, true);
  expect(started.status).toBe(200);
  const authorizeUrl = typeof started.body?.authorizeUrl === 'string' ? started.body.authorizeUrl : '';
  expect(authorizeUrl).toContain('login.microsoftonline.com/organizations/oauth2/v2.0/authorize');
  const state = new URL(authorizeUrl).searchParams.get('state') ?? '';

  const completed = await call('/api/agenda/calendar/oauth/complete', { state, code: CODE }, true);
  expect(completed.status).toBe(200);
  expect(completed.body?.refreshToken).toBe(REFRESH);
  expect(completed.body?.refreshTokenEnv).toBe('WA_CAL_REFRESH');
  const health = isRecord(completed.body?.health) ? completed.body.health : undefined;
  expect(health?.state).toBe('ok');
  expect(health?.tenant).toBe('organizations');

  // Shown once: the consumed state cannot fetch it again.
  const again = await call('/api/agenda/calendar/oauth/complete', { state, code: CODE }, true);
  expect(again.status).toBe(400);
  expect(JSON.stringify(again.body)).not.toContain(REFRESH);

  // Nothing token-shaped reached the database.
  const dump = JSON.stringify(db.query("SELECT * FROM agenda_calendar_bindings").all());
  expect(dump).not.toContain(REFRESH);
  expect(dump).not.toContain(ACCESS);
  expect(dump).not.toContain(CODE);
  expect(dump).toContain('organizations');
});
