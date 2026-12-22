import { describe, expect, test } from 'bun:test';
import { generateKeyPairSync, verify } from 'node:crypto';
import {
  createGoogleAccessTokenSupplier,
  GoogleAccessTokenError,
  parseServiceAccountJson,
} from '../src/ai/providers/google-access-token';

const accessToken = ['synthetic', 'access', 'token', 'never-live'].join('-');

function serviceAccountJson(patch: Record<string, unknown> = {}): { json: string; publicKeyPem: string } {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const json = JSON.stringify({
    type: 'service_account',
    project_id: 'synthetic-project',
    private_key_id: 'synthetic-key-id',
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    client_email: 'draft@synthetic-project.iam.gserviceaccount.com',
    token_uri: 'https://oauth2.googleapis.com/token',
    ...patch,
  });
  return { json, publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }) };
}

function tokenResponse(body: unknown = { access_token: accessToken, expires_in: 3600, token_type: 'Bearer' }, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function decodeJwt(jwt: string): { header: Record<string, unknown>; claims: Record<string, unknown>; signingInput: string; signature: Buffer } {
  const [header, claims, signature] = jwt.split('.');
  if (!header || !claims || !signature) throw new Error('Expected a three-part JWT');
  return {
    header: JSON.parse(Buffer.from(header, 'base64url').toString('utf8')),
    claims: JSON.parse(Buffer.from(claims, 'base64url').toString('utf8')),
    signingInput: `${header}.${claims}`,
    signature: Buffer.from(signature, 'base64url'),
  };
}

describe('Google access-token supplier (#258 slice 6)', () => {
  test('exchanges a verifiable RS256 service-account JWT for an access token', async () => {
    const { json, publicKeyPem } = serviceAccountJson();
    const calls: { url: string; init: RequestInit }[] = [];
    const supplier = createGoogleAccessTokenSupplier({
      source: { kind: 'service_account', serviceAccount: parseServiceAccountJson(json) },
      fetch: (url, init) => { calls.push({ url, init }); return Promise.resolve(tokenResponse()); },
      now: () => 1_700_000_000_000,
    });
    expect(await supplier.getAccessToken(new AbortController().signal)).toBe(accessToken);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://oauth2.googleapis.com/token');
    const body = calls[0]?.init.body;
    if (typeof body !== 'string') throw new Error('Expected a form-encoded exchange body');
    const form = new URLSearchParams(body);
    expect(form.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
    const jwt = decodeJwt(form.get('assertion') ?? '');
    expect(jwt.header).toMatchObject({ alg: 'RS256', typ: 'JWT', kid: 'synthetic-key-id' });
    expect(jwt.claims).toMatchObject({
      iss: 'draft@synthetic-project.iam.gserviceaccount.com',
      scope: 'https://www.googleapis.com/auth/cloud-platform',
      aud: 'https://oauth2.googleapis.com/token',
      iat: 1_700_000_000,
      exp: 1_700_000_000 + 3600,
    });
    expect(verify('RSA-SHA256', Buffer.from(jwt.signingInput), publicKeyPem, jwt.signature)).toBe(true);
    expect(supplier.health()).toMatchObject({ source: 'service_account', tokenCached: true });
    expect(JSON.stringify(supplier.health())).not.toContain(accessToken);
  });

  test('caches within the expiry margin, refreshes an expired token, and single-flights concurrent callers', async () => {
    const { json } = serviceAccountJson();
    let exchanges = 0;
    let clock = 1_000_000;
    const supplier = createGoogleAccessTokenSupplier({
      source: { kind: 'service_account', serviceAccount: parseServiceAccountJson(json) },
      fetch: () => {
        exchanges++;
        return Promise.resolve(tokenResponse({ access_token: `${accessToken}-${exchanges}`, expires_in: 120, token_type: 'Bearer' }));
      },
      now: () => clock,
    });
    const [a, b] = await Promise.all([
      supplier.getAccessToken(new AbortController().signal),
      supplier.getAccessToken(new AbortController().signal),
    ]);
    expect(a).toBe(b);
    expect(exchanges).toBe(1);
    clock += 30_000; // still inside the 120s TTL minus the margin
    expect(await supplier.getAccessToken(new AbortController().signal)).toBe(a);
    expect(exchanges).toBe(1);
    clock += 100_000; // past expiry margin: refresh
    const refreshed = await supplier.getAccessToken(new AbortController().signal);
    expect(refreshed).not.toBe(a);
    expect(exchanges).toBe(2);
  });

  test('exchange failure is a typed refusal that never leaks the upstream body or credentials', async () => {
    const { json } = serviceAccountJson();
    for (const fetchImpl of [
      () => Promise.resolve(new Response(`${accessToken} private upstream prose`, { status: 400 })),
      () => Promise.resolve(tokenResponse({ error: 'invalid_grant', error_description: accessToken }, 400)),
      () => Promise.resolve(tokenResponse({ access_token: 42, expires_in: 3600 })),
      () => Promise.reject(new Error(accessToken)),
    ]) {
      const supplier = createGoogleAccessTokenSupplier({
        source: { kind: 'service_account', serviceAccount: parseServiceAccountJson(json) },
        fetch: fetchImpl,
      });
      const error = await supplier.getAccessToken(new AbortController().signal).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(GoogleAccessTokenError);
      expect(String(error)).not.toContain(accessToken);
      expect(String(error)).not.toContain('private upstream prose');
      expect(supplier.health().tokenCached).toBe(false);
    }
  });

  test('a caller abort does not cancel the shared flight for other callers', async () => {
    const { json } = serviceAccountJson();
    let release: ((r: Response) => void) | undefined;
    const supplier = createGoogleAccessTokenSupplier({
      source: { kind: 'service_account', serviceAccount: parseServiceAccountJson(json) },
      fetch: () => new Promise<Response>((resolve) => { release = resolve; }),
    });
    const aborted = new AbortController();
    const first = supplier.getAccessToken(aborted.signal).catch((e: unknown) => e);
    const second = supplier.getAccessToken(new AbortController().signal);
    aborted.abort();
    expect(await first).toBeInstanceOf(GoogleAccessTokenError);
    if (!release) throw new Error('Expected the exchange to start');
    release(tokenResponse());
    expect(await second).toBe(accessToken);
  });

  test('metadata source reads the fixed GCE token endpoint with the flavor header', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const supplier = createGoogleAccessTokenSupplier({
      source: { kind: 'metadata' },
      fetch: (url, init) => { calls.push({ url, init }); return Promise.resolve(tokenResponse()); },
    });
    expect(await supplier.getAccessToken(new AbortController().signal)).toBe(accessToken);
    expect(calls[0]?.url).toBe('http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token');
    expect(new Headers(calls[0]?.init.headers).get('Metadata-Flavor')).toBe('Google');
    expect(supplier.health()).toMatchObject({ source: 'metadata', tokenCached: true });
  });

  test('service-account parsing fails closed on malformed or untrusted credential shapes', () => {
    for (const bad of [
      'not json',
      JSON.stringify({ type: 'authorized_user' }),
      serviceAccountJson({ private_key: 'not a pem' }).json,
      serviceAccountJson({ token_uri: 'https://evil.example/token' }).json,
      serviceAccountJson({ token_uri: 'http://oauth2.googleapis.com/token' }).json,
      serviceAccountJson({ client_email: 'not-an-email' }).json,
      serviceAccountJson({ private_key_id: '' }).json,
    ]) {
      expect(() => parseServiceAccountJson(bad)).toThrow(GoogleAccessTokenError);
    }
  });
});
