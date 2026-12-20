import { isRecord } from '../domain/sqlite-values';

/**
 * OAuth refresh-token exchange for calendar bindings (#461 remainder).
 *
 * The binding stores only the NAMES of the env vars holding the refresh
 * token, client id, and client secret — values resolve at call time and are
 * never persisted, logged, or returned. Access tokens live in memory only,
 * cached until shortly before expiry, with single-flight refresh so a burst
 * of calendar calls exchanges once. Every failure fails closed: a revoked
 * grant (`invalid_grant`), a missing env value, or a transient provider
 * error all deny the token, and the booking path surfaces that as
 * calendar_unverified ("owner confirms") — never as a free slot.
 *
 * Microsoft may rotate the refresh token on exchange. A rotated value cannot
 * be persisted under the env-name pattern, so health reports
 * `refreshRotated` and the owner updates the env var; the previous token
 * stays valid for a grace window on Microsoft's side.
 */

export type CalendarCredentialCode = 'missing' | 'revoked' | 'transient';

export class CalendarCredentialError extends Error {
  constructor(readonly code: CalendarCredentialCode, message: string) {
    super(message);
    this.name = 'CalendarCredentialError';
  }
}

export type CalendarBindingHealthState = 'ok' | 'missing' | 'revoked' | 'transient_error';

export interface CalendarBindingHealth {
  providerId: string;
  kind: 'google' | 'microsoft';
  mode: 'static' | 'oauth_refresh';
  state: CalendarBindingHealthState;
  /** Access-token expiry when known; never the token itself. */
  expiresAtMs: number | null;
  refreshRotated: boolean;
  /** Microsoft tenant the endpoints resolve under; null for Google. */
  tenant: string | null;
  detail: string;
}

type FetchFn = (url: string, init: {
  method: string; headers: Record<string, string>; body?: string; redirect: 'error'; signal?: AbortSignal;
}) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export interface OAuthTokenDeps {
  kind: 'google' | 'microsoft';
  refreshTokenEnv: string;
  clientIdEnv: string;
  clientSecretEnv: string;
  /** Microsoft tenant segment (common/organizations/consumers/GUID); defaults to common. */
  microsoftTenant?: string;
  env: Record<string, string | undefined>;
  fetchFn: FetchFn;
  now?: () => number;
}

const GOOGLE_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';

/** Microsoft v2 token endpoint under a validated tenant segment. */
export function microsoftTokenEndpoint(tenant: string): string {
  return `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`;
}

/** Refresh this far before the provider-stated expiry. */
const EXPIRY_SKEW_MS = 60_000;
/** A revoked grant is re-probed at most this often, so an owner fixing the env value recovers without a restart. */
const REVOKED_RECHECK_MS = 60_000;

export class OAuthTokenProvider {
  private cached: { token: string; expiresAtMs: number } | null = null;
  private inFlight: Promise<string> | null = null;
  private lastState: CalendarBindingHealthState = 'missing';
  private lastDetail = 'No token exchange attempted yet';
  private revokedAtMs = 0;
  private refreshRotated = false;

  constructor(private readonly deps: OAuthTokenDeps) {}

  private tenant(): string {
    return this.deps.microsoftTenant ?? 'common';
  }

  private tokenEndpoint(): string {
    return this.deps.kind === 'microsoft' ? microsoftTokenEndpoint(this.tenant()) : GOOGLE_TOKEN_ENDPOINT;
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private credentials(): { refreshToken: string; clientId: string; clientSecret: string } {
    const refreshToken = (this.deps.env[this.deps.refreshTokenEnv] ?? '').trim();
    const clientId = (this.deps.env[this.deps.clientIdEnv] ?? '').trim();
    const clientSecret = (this.deps.env[this.deps.clientSecretEnv] ?? '').trim();
    if (!refreshToken || !clientId || !clientSecret) {
      this.lastState = 'missing';
      this.lastDetail = 'Refresh-token env vars are not all set';
      throw new CalendarCredentialError('missing', 'Calendar OAuth credential unavailable');
    }
    return { refreshToken, clientId, clientSecret };
  }

  async getAccessToken(signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    const now = this.now();
    if (this.cached && now < this.cached.expiresAtMs - EXPIRY_SKEW_MS) return this.cached.token;
    if (this.lastState === 'revoked' && now - this.revokedAtMs < REVOKED_RECHECK_MS) {
      throw new CalendarCredentialError('revoked', 'Calendar OAuth grant revoked');
    }
    this.inFlight ??= this.exchange(signal).finally(() => { this.inFlight = null; });
    return this.inFlight;
  }

  private async exchange(signal?: AbortSignal): Promise<string> {
    const { refreshToken, clientId, clientSecret } = this.credentials();
    const form = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: clientId,
      client_secret: clientSecret,
    });
    if (this.deps.kind === 'microsoft') {
      form.set('scope', 'https://graph.microsoft.com/Calendars.ReadWrite offline_access');
    }
    let response: { ok: boolean; status: number; json(): Promise<unknown> };
    try {
      response = await this.deps.fetchFn(this.tokenEndpoint(), {
        method: 'POST', redirect: 'error', signal,
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: form.toString(),
      });
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') throw err;
      this.lastState = 'transient_error';
      this.lastDetail = 'Token endpoint unreachable';
      throw new CalendarCredentialError('transient', 'Calendar OAuth exchange unreachable');
    }
    const payload: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      const error = isRecord(payload) && typeof payload.error === 'string' ? payload.error : '';
      if (error === 'invalid_grant' || response.status === 401) {
        this.lastState = 'revoked';
        this.lastDetail = 'Refresh grant revoked or expired; re-authorize the calendar binding';
        this.revokedAtMs = this.now();
        this.cached = null;
        throw new CalendarCredentialError('revoked', 'Calendar OAuth grant revoked');
      }
      this.lastState = 'transient_error';
      this.lastDetail = `Token endpoint answered ${response.status}`;
      throw new CalendarCredentialError('transient', 'Calendar OAuth exchange failed');
    }
    const accessToken = isRecord(payload) && typeof payload.access_token === 'string'
      ? payload.access_token.trim() : '';
    const expiresIn = isRecord(payload) && typeof payload.expires_in === 'number'
      ? payload.expires_in : Number.NaN;
    if (!accessToken || !Number.isSafeInteger(expiresIn) || expiresIn <= 0 || expiresIn > 86_400) {
      this.lastState = 'transient_error';
      this.lastDetail = 'Token endpoint returned a malformed grant';
      throw new CalendarCredentialError('transient', 'Calendar OAuth exchange malformed');
    }
    if (isRecord(payload) && typeof payload.refresh_token === 'string' &&
        payload.refresh_token.trim() && payload.refresh_token.trim() !== refreshToken) {
      this.refreshRotated = true;
    }
    this.cached = { token: accessToken, expiresAtMs: this.now() + expiresIn * 1000 };
    this.lastState = 'ok';
    this.lastDetail = this.refreshRotated
      ? 'Refresh token rotated by the provider; update the env var with the new value'
      : 'Refresh exchange healthy';
    return accessToken;
  }

  /** Health probe: forces one exchange when no fresh token is cached. Never returns token material. */
  async health(providerId = ''): Promise<CalendarBindingHealth> {
    try {
      await this.getAccessToken();
    } catch {
      // State and detail were recorded by the exchange path.
    }
    return {
      providerId,
      kind: this.deps.kind,
      mode: 'oauth_refresh',
      state: this.lastState,
      expiresAtMs: this.cached?.expiresAtMs ?? null,
      refreshRotated: this.refreshRotated,
      tenant: this.deps.kind === 'microsoft' ? this.tenant() : null,
      detail: this.lastDetail,
    };
  }
}

/** Health for a static env-token binding: presence only, never the value. */
export function staticTokenHealth(
  providerId: string, kind: 'google' | 'microsoft', tokenEnv: string,
  env: Record<string, string | undefined>, microsoftTenant?: string | null,
): CalendarBindingHealth {
  const present = Boolean((env[tokenEnv] ?? '').trim());
  return {
    providerId,
    kind,
    mode: 'static',
    state: present ? 'ok' : 'missing',
    expiresAtMs: null,
    refreshRotated: false,
    tenant: kind === 'microsoft' ? (microsoftTenant ?? 'common') : null,
    detail: present ? 'Static token env var is set' : 'Static token env var is empty or unset',
  };
}
