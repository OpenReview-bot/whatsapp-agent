import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { isRecord } from '../domain/sqlite-values';
import type { CalendarBinding } from './calendar-binding';
import {
  microsoftTokenEndpoint, OAuthTokenProvider, type CalendarBindingHealth,
} from './oauth-token';

/**
 * OAuth authorization-code acquisition for calendar bindings (#461 remainder).
 *
 * The owner mints the first refresh token through a browser consent flow
 * instead of out-of-band tooling. Every step fails closed:
 *
 * - PKCE (S256) plus a single-use state nonce bind the callback to the
 *   request the owner started; pending acquisitions live in memory only and
 *   expire after ten minutes.
 * - The state is consumed before the code exchange, and the authorization
 *   code's hash is burned before exchange too, so neither a replayed
 *   callback nor a replayed code can mint a second token here.
 * - The code exchange runs over an injectable transport against the
 *   provider token endpoint (Microsoft under the binding's tenant).
 * - The refresh token is returned to the owner exactly once, with the
 *   env-var name to store it under. It is never written to the database,
 *   never logged, and never appears in errors; a health re-check with the
 *   new token (in-memory env override) proves the grant before the owner
 *   persists it.
 */

export type OAuthAcquisitionCode =
  | 'invalid_state' | 'expired_state' | 'provider_error' | 'invalid_code'
  | 'code_replay' | 'missing_credentials' | 'exchange_failed' | 'no_refresh_token';

export class OAuthAcquisitionError extends Error {
  constructor(readonly code: OAuthAcquisitionCode, message: string) {
    super(message);
    this.name = 'OAuthAcquisitionError';
  }
}

type FetchFn = (url: string, init: {
  method: string; headers: Record<string, string>; body?: string; redirect: 'error'; signal?: AbortSignal;
}) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export interface OAuthAcquisitionDeps {
  env: Record<string, string | undefined>;
  fetchFn: FetchFn;
  now?: () => number;
  /** Injectable entropy for tests; defaults to crypto.randomBytes. */
  random?: (bytes: number) => Buffer;
}

export interface AcquisitionStart {
  authorizeUrl: string;
  expiresAtMs: number;
  tenant: string | null;
}

export interface AcquisitionResult {
  providerId: string;
  kind: 'google' | 'microsoft';
  tenant: string | null;
  /** Env-var name the owner stores the refresh token under. */
  refreshTokenEnv: string;
  /** Shown to the owner exactly once; never persisted or logged. */
  refreshToken: string;
  /** Health re-check performed with the new token before hand-off. */
  health: CalendarBindingHealth;
}

const NAMED_TENANTS = new Set(['common', 'organizations', 'consumers']);
const TENANT_GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PENDING_TTL_MS = 10 * 60_000;
const MAX_PENDING = 16;
const MAX_CODE_LENGTH = 2_048;
const MAX_REFRESH_LENGTH = 4_096;

/**
 * Validate a Microsoft tenant segment: a named tenant or a tenant GUID.
 * Absent means the historical default (`common`); anything else is refused
 * so the segment can never smuggle a path or host into provider URLs.
 */
export function validateMicrosoftTenant(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return 'common';
  if (typeof value !== 'string') return null;
  if (NAMED_TENANTS.has(value)) return value;
  return TENANT_GUID.test(value) ? value.toLowerCase() : null;
}

/**
 * The provider redirects the owner's browser here with the code, so the URI
 * must be https (loopback http allowed for local development), with no
 * embedded credentials and no fragment.
 */
export function validRedirectUri(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 512) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.username || url.password || url.hash) return null;
  const loopback = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]';
  if (url.protocol === 'https:') return url.toString();
  if (url.protocol === 'http:' && loopback) return url.toString();
  return null;
}

/** PKCE S256 challenge for a verifier (RFC 7636). */
export function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** Linear scan: authorization codes never contain whitespace or control characters. */
function hasControlOrSpace(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return false;
}

function microsoftAuthorizeEndpoint(tenant: string): string {
  return `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/authorize`;
}

interface PendingAcquisition {
  stateHash: Buffer;
  providerId: string;
  kind: 'google' | 'microsoft';
  tenant: string | null;
  redirectUri: string;
  codeVerifier: string;
  refreshTokenEnv: string;
  clientIdEnv: string;
  clientSecretEnv: string;
  expiresAtMs: number;
}

export class OAuthAcquisition {
  private readonly pending = new Map<string, PendingAcquisition>();
  private readonly burnedCodes = new Map<string, number>();

  constructor(private readonly deps: OAuthAcquisitionDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private randomToken(bytes: number): string {
    return (this.deps.random ?? randomBytes)(bytes).toString('base64url');
  }

  private prune(): void {
    const now = this.now();
    for (const [key, entry] of this.pending) {
      if (entry.expiresAtMs <= now) this.pending.delete(key);
    }
    for (const [key, expiresAtMs] of this.burnedCodes) {
      if (expiresAtMs <= now) this.burnedCodes.delete(key);
    }
  }

  /**
   * Begin an acquisition for a binding with a refresh trio. Returns the
   * provider authorize URL the owner's browser visits; the state nonce and
   * PKCE verifier stay server-side.
   */
  start(
    binding: Pick<CalendarBinding, 'providerId' | 'kind' | 'microsoftTenant' |
      'refreshTokenEnv' | 'clientIdEnv' | 'clientSecretEnv'>,
    redirectUri: string,
  ): AcquisitionStart {
    if (!binding.refreshTokenEnv || !binding.clientIdEnv || !binding.clientSecretEnv) {
      throw new OAuthAcquisitionError('missing_credentials', 'Calendar binding has no OAuth client configured');
    }
    const clientId = (this.deps.env[binding.clientIdEnv] ?? '').trim();
    if (!clientId) {
      throw new OAuthAcquisitionError('missing_credentials', 'Calendar OAuth client id is not set');
    }
    this.prune();
    if (this.pending.size >= MAX_PENDING) {
      throw new OAuthAcquisitionError('exchange_failed', 'Too many pending OAuth acquisitions');
    }
    const tenant = binding.kind === 'microsoft' ? (binding.microsoftTenant ?? 'common') : null;
    const state = this.randomToken(32);
    const codeVerifier = this.randomToken(48);
    const expiresAtMs = this.now() + PENDING_TTL_MS;
    const stateHash = createHash('sha256').update(state).digest();
    this.pending.set(stateHash.toString('hex'), {
      stateHash, providerId: binding.providerId, kind: binding.kind, tenant,
      redirectUri, codeVerifier,
      refreshTokenEnv: binding.refreshTokenEnv,
      clientIdEnv: binding.clientIdEnv, clientSecretEnv: binding.clientSecretEnv,
      expiresAtMs,
    });
    const params = new URLSearchParams({
      client_id: clientId,
      response_type: 'code',
      redirect_uri: redirectUri,
      state,
      code_challenge: pkceChallenge(codeVerifier),
      code_challenge_method: 'S256',
    });
    let authorizeUrl: string;
    if (binding.kind === 'google') {
      params.set('scope', 'https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/calendar.freebusy');
      params.set('access_type', 'offline');
      params.set('prompt', 'consent');
      authorizeUrl = `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
    } else {
      params.set('scope', 'https://graph.microsoft.com/Calendars.ReadWrite offline_access');
      params.set('response_mode', 'query');
      params.set('prompt', 'consent');
      authorizeUrl = `${microsoftAuthorizeEndpoint(tenant ?? 'common')}?${params.toString()}`;
    }
    return { authorizeUrl, expiresAtMs, tenant };
  }

  /**
   * Complete an acquisition from the provider callback. Fails closed on an
   * unknown/tampered/expired state, a provider error, a malformed or
   * replayed code, and any exchange that does not yield a refresh token.
   */
  async complete(input: { state: string; code?: string; error?: string }): Promise<AcquisitionResult> {
    // No prune before lookup: an expired entry must report expired_state,
    // not vanish into invalid_state. start() prunes stale entries.
    const state = typeof input.state === 'string' ? input.state : '';
    const stateHash = createHash('sha256').update(state).digest();
    const pending = this.pending.get(stateHash.toString('hex'));
    if (!pending || !timingSafeEqual(pending.stateHash, stateHash)) {
      throw new OAuthAcquisitionError('invalid_state', 'OAuth acquisition state is unknown');
    }
    // Single-use: the state dies here whatever happens next.
    this.pending.delete(stateHash.toString('hex'));
    if (pending.expiresAtMs <= this.now()) {
      throw new OAuthAcquisitionError('expired_state', 'OAuth acquisition state expired; start again');
    }
    if (input.error !== undefined) {
      throw new OAuthAcquisitionError('provider_error', 'OAuth provider refused the authorization');
    }
    const code = typeof input.code === 'string' ? input.code.trim() : '';
    if (!code || code.length > MAX_CODE_LENGTH || hasControlOrSpace(code)) {
      throw new OAuthAcquisitionError('invalid_code', 'OAuth authorization code is malformed');
    }
    const codeHash = sha256Hex(code);
    if (this.burnedCodes.has(codeHash)) {
      throw new OAuthAcquisitionError('code_replay', 'OAuth authorization code was already used');
    }
    // Burn before exchange: a failed exchange must not make the code reusable.
    this.burnedCodes.set(codeHash, this.now() + PENDING_TTL_MS);

    const clientId = (this.deps.env[pending.clientIdEnv] ?? '').trim();
    const clientSecret = (this.deps.env[pending.clientSecretEnv] ?? '').trim();
    if (!clientId || !clientSecret) {
      throw new OAuthAcquisitionError('missing_credentials', 'Calendar OAuth client credentials are not set');
    }
    const tokenEndpoint = pending.kind === 'microsoft'
      ? microsoftTokenEndpoint(pending.tenant ?? 'common')
      : 'https://oauth2.googleapis.com/token';
    const form = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: pending.redirectUri,
      code_verifier: pending.codeVerifier,
      client_id: clientId,
      client_secret: clientSecret,
    });
    if (pending.kind === 'microsoft') {
      form.set('scope', 'https://graph.microsoft.com/Calendars.ReadWrite offline_access');
    }
    let response: { ok: boolean; status: number; json(): Promise<unknown> };
    try {
      response = await this.deps.fetchFn(tokenEndpoint, {
        method: 'POST', redirect: 'error',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: form.toString(),
      });
    } catch {
      throw new OAuthAcquisitionError('exchange_failed', 'OAuth code exchange unreachable');
    }
    const payload: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      throw new OAuthAcquisitionError('exchange_failed', 'OAuth code exchange refused');
    }
    const refreshToken = isRecord(payload) && typeof payload.refresh_token === 'string'
      ? payload.refresh_token.trim() : '';
    const accessToken = isRecord(payload) && typeof payload.access_token === 'string'
      ? payload.access_token.trim() : '';
    const expiresIn = isRecord(payload) && typeof payload.expires_in === 'number' ? payload.expires_in : Number.NaN;
    if (!accessToken || !Number.isSafeInteger(expiresIn) || expiresIn <= 0 || expiresIn > 86_400) {
      throw new OAuthAcquisitionError('exchange_failed', 'OAuth code exchange returned a malformed grant');
    }
    if (!refreshToken || refreshToken.length > MAX_REFRESH_LENGTH) {
      throw new OAuthAcquisitionError('no_refresh_token',
        'OAuth grant carried no refresh token; re-authorize with consent so offline access is granted');
    }
    // Prove the grant before hand-off: one refresh exchange with the new
    // token held only in an in-memory env override.
    const probe = new OAuthTokenProvider({
      kind: pending.kind,
      refreshTokenEnv: pending.refreshTokenEnv,
      clientIdEnv: pending.clientIdEnv,
      clientSecretEnv: pending.clientSecretEnv,
      microsoftTenant: pending.tenant ?? undefined,
      env: { ...this.deps.env, [pending.refreshTokenEnv]: refreshToken },
      fetchFn: this.deps.fetchFn,
      now: this.deps.now,
    });
    const health = await probe.health(pending.providerId);
    return {
      providerId: pending.providerId, kind: pending.kind, tenant: pending.tenant,
      refreshTokenEnv: pending.refreshTokenEnv, refreshToken, health,
    };
  }
}
