import { createSign } from 'node:crypto';
import { isRecord } from '../../domain/sqlite-values';

/**
 * #258 slice 6: the trusted-host Google access-token supplier behind the
 * production Vertex draft mount.
 *
 * Two token sources, both fail-closed and secret-safe:
 * - `service_account`: a Google service-account JSON credential (supplied by
 *   the host through an env-var name or a credential file path, never logged
 *   or persisted) is exchanged for an OAuth2 access token through a signed
 *   RS256 JWT bearer assertion against the credential's own token endpoint.
 * - `metadata`: the GCE/ADC-style instance metadata token endpoint.
 *
 * Tokens are cached until an expiry margin before their stated lifetime and
 * concurrent callers share one in-flight exchange (single-flight). A caller
 * abort rejects only that caller; the shared exchange continues for others.
 * Every failure is a typed `GoogleAccessTokenError` whose message is its
 * code alone — upstream bodies, assertions, and credential material never
 * reach an error, a log, or the health surface.
 */

export type GoogleAccessTokenErrorCode =
  | 'invalid_config'
  | 'token_exchange_failed'
  | 'token_response_invalid'
  | 'deadline';

export class GoogleAccessTokenError extends Error {
  constructor(readonly code: GoogleAccessTokenErrorCode) {
    super(code);
    this.name = 'GoogleAccessTokenError';
  }
}

function fail(code: GoogleAccessTokenErrorCode): never {
  throw new GoogleAccessTokenError(code);
}

export interface ServiceAccountCredential {
  readonly clientEmail: string;
  readonly privateKeyId: string;
  readonly privateKeyPem: string;
  readonly tokenUri: string;
}

export type GoogleTokenSource =
  | { readonly kind: 'service_account'; readonly serviceAccount: ServiceAccountCredential }
  | { readonly kind: 'metadata' };

export interface GoogleAccessTokenHealth {
  readonly source: GoogleTokenSource['kind'];
  readonly tokenCached: boolean;
  /** Seconds until the cached token leaves its usable window; absent when nothing is cached. */
  readonly tokenExpiresInSec?: number;
}

export interface GoogleAccessTokenSupplier {
  getAccessToken(signal: AbortSignal): Promise<string>;
  health(): GoogleAccessTokenHealth;
}

export type GoogleTokenFetch = (url: string, init: RequestInit) => Promise<Response>;

const TOKEN_SCOPE = 'https://www.googleapis.com/auth/cloud-platform';
const METADATA_TOKEN_URL = 'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';
const TRUSTED_TOKEN_HOSTS: ReadonlySet<string> = new Set(['oauth2.googleapis.com']);
const MAX_TOKEN_RESPONSE_BYTES = 64_000;
const MAX_TOKEN_BYTES = 8192;
const EXCHANGE_TIMEOUT_MS = 10_000;
const EXPIRY_MARGIN_MS = 60_000;
const JWT_LIFETIME_SEC = 3600;
const BEARER = /^[a-zA-Z0-9._~+/-]+={0,2}$/;
const CLIENT_EMAIL = /^[a-z0-9][a-z0-9._-]{0,63}@[a-z0-9][a-z0-9.-]{0,120}\.iam\.gserviceaccount\.com$/;
const PEM_PRIVATE_KEY = /^-----BEGIN (?:RSA )?PRIVATE KEY-----\n[a-zA-Z0-9+/=\n\r-]{100,}-----END (?:RSA )?PRIVATE KEY-----\n?$/;

function credentialText(value: unknown, maxBytes: number): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxBytes || value.trim() !== value) {
    fail('invalid_config');
  }
  return value;
}

/**
 * Parses a Google service-account JSON credential. The token endpoint is
 * pinned to Google's OAuth2 host over https: a credential pointing anywhere
 * else is a misconfiguration, never a redirect to follow with a signed JWT.
 */
export function parseServiceAccountJson(json: string): ServiceAccountCredential {
  if (typeof json !== 'string' || json.length === 0 || json.length > 64_000) fail('invalid_config');
  let parsed: unknown;
  try {
    parsed = JSON.parse(json) as unknown;
  } catch {
    fail('invalid_config');
  }
  if (!isRecord(parsed) || parsed.type !== 'service_account') fail('invalid_config');
  const clientEmail = credentialText(parsed.client_email, 320);
  const privateKeyId = credentialText(parsed.private_key_id, 256);
  // A PEM block legitimately ends with a newline; only its shape is checked below.
  if (typeof parsed.private_key !== 'string' || parsed.private_key.length === 0 || parsed.private_key.length > 8192) fail('invalid_config');
  const privateKeyPem = parsed.private_key;
  const tokenUri = credentialText(parsed.token_uri ?? 'https://oauth2.googleapis.com/token', 256);
  if (!CLIENT_EMAIL.test(clientEmail) || !PEM_PRIVATE_KEY.test(privateKeyPem)) fail('invalid_config');
  let endpoint: URL;
  try {
    endpoint = new URL(tokenUri);
  } catch {
    fail('invalid_config');
  }
  if (endpoint.protocol !== 'https:' || !TRUSTED_TOKEN_HOSTS.has(endpoint.hostname) || endpoint.username || endpoint.password) {
    fail('invalid_config');
  }
  return Object.freeze({ clientEmail, privateKeyId, privateKeyPem, tokenUri: endpoint.toString() });
}

function base64url(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64url');
}

function signServiceAccountJwt(credential: ServiceAccountCredential, nowMs: number): string {
  const issuedAt = Math.floor(nowMs / 1000);
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: credential.privateKeyId }));
  const claims = base64url(JSON.stringify({
    iss: credential.clientEmail,
    scope: TOKEN_SCOPE,
    aud: credential.tokenUri,
    iat: issuedAt,
    exp: issuedAt + JWT_LIFETIME_SEC,
  }));
  const signingInput = `${header}.${claims}`;
  let signature: Buffer;
  try {
    signature = createSign('RSA-SHA256').update(signingInput).sign(credential.privateKeyPem);
  } catch {
    fail('invalid_config');
  }
  return `${signingInput}.${signature.toString('base64url')}`;
}

async function readTokenEnvelope(response: Response): Promise<{ token: string; expiresInSec: number }> {
  if (!response.ok || response.redirected || !response.body) fail('token_exchange_failed');
  const contentLength = response.headers.get('content-length');
  if (contentLength !== null && (!/^\d+$/.test(contentLength) || Number(contentLength) > MAX_TOKEN_RESPONSE_BYTES)) {
    fail('token_response_invalid');
  }
  const reader = response.body.getReader();
  const bytes = new Uint8Array(MAX_TOKEN_RESPONSE_BYTES);
  let offset = 0;
  let completed = false;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) { completed = true; break; }
      if (chunk.value.byteLength > bytes.length - offset) fail('token_response_invalid');
      bytes.set(chunk.value, offset);
      offset += chunk.value.byteLength;
    }
  } finally {
    if (!completed) void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  let envelope: unknown;
  try {
    envelope = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, offset))) as unknown;
  } catch {
    fail('token_response_invalid');
  }
  if (!isRecord(envelope)) fail('token_response_invalid');
  const token = envelope.access_token;
  const expiresIn = envelope.expires_in;
  const tokenType = envelope.token_type;
  if (typeof token !== 'string' || token.length === 0 || token.length > MAX_TOKEN_BYTES || token.trim() !== token || !BEARER.test(token)
    || typeof expiresIn !== 'number' || !Number.isFinite(expiresIn) || expiresIn <= 0 || expiresIn > 86_400
    || (tokenType !== undefined && (typeof tokenType !== 'string' || tokenType.toLowerCase() !== 'bearer'))) {
    fail('token_response_invalid');
  }
  return { token, expiresInSec: expiresIn };
}

export interface GoogleAccessTokenSupplierOptions {
  readonly source: GoogleTokenSource;
  readonly fetch?: GoogleTokenFetch;
  readonly now?: () => number;
}

export function createGoogleAccessTokenSupplier(options: GoogleAccessTokenSupplierOptions): GoogleAccessTokenSupplier {
  const fetchImpl: GoogleTokenFetch = options.fetch ?? ((url, init) => fetch(url, init));
  const now = options.now ?? (() => Date.now());
  const source = options.source;
  let cached: { token: string; usableUntilMs: number } | undefined;
  let flight: Promise<string> | undefined;

  async function exchange(): Promise<string> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), EXCHANGE_TIMEOUT_MS);
    try {
      let response: Response;
      try {
        if (source.kind === 'metadata') {
          response = await fetchImpl(METADATA_TOKEN_URL, {
            method: 'GET', redirect: 'error', credentials: 'omit', cache: 'no-store', signal: controller.signal,
            headers: { 'Metadata-Flavor': 'Google', Accept: 'application/json' },
          });
        } else {
          const assertion = signServiceAccountJwt(source.serviceAccount, now());
          response = await fetchImpl(source.serviceAccount.tokenUri, {
            method: 'POST', redirect: 'error', credentials: 'omit', cache: 'no-store', signal: controller.signal,
            headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
            body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }).toString(),
          });
        }
      } catch (error) {
        if (error instanceof GoogleAccessTokenError) throw error;
        fail(controller.signal.aborted ? 'deadline' : 'token_exchange_failed');
      }
      let envelope: { token: string; expiresInSec: number };
      try {
        envelope = await readTokenEnvelope(response);
      } catch (error) {
        if (error instanceof GoogleAccessTokenError) throw error;
        fail(controller.signal.aborted ? 'deadline' : 'token_exchange_failed');
      }
      const ttlMs = envelope.expiresInSec * 1000;
      const marginMs = Math.min(EXPIRY_MARGIN_MS, Math.floor(ttlMs / 4));
      cached = { token: envelope.token, usableUntilMs: now() + ttlMs - marginMs };
      return envelope.token;
    } finally {
      clearTimeout(timer);
    }
  }

  function startFlight(): Promise<string> {
    flight ??= exchange().finally(() => { flight = undefined; });
    return flight;
  }

  return {
    async getAccessToken(signal: AbortSignal): Promise<string> {
      if (signal.aborted) fail('deadline');
      if (cached && now() < cached.usableUntilMs) return cached.token;
      const shared = startFlight();
      let rejectOnAbort: ((error: GoogleAccessTokenError) => void) | undefined;
      const aborted = new Promise<never>((_resolve, reject) => { rejectOnAbort = reject; });
      const listener = () => rejectOnAbort?.(new GoogleAccessTokenError('deadline'));
      signal.addEventListener('abort', listener, { once: true });
      try {
        return await Promise.race([shared, aborted]);
      } catch (error) {
        if (signal.aborted) fail('deadline');
        throw error instanceof GoogleAccessTokenError ? error : new GoogleAccessTokenError('token_exchange_failed');
      } finally {
        signal.removeEventListener('abort', listener);
      }
    },
    health(): GoogleAccessTokenHealth {
      if (!cached) return { source: source.kind, tokenCached: false };
      return {
        source: source.kind,
        tokenCached: now() < cached.usableUntilMs,
        tokenExpiresInSec: Math.max(0, Math.floor((cached.usableUntilMs - now()) / 1000)),
      };
    },
  };
}
