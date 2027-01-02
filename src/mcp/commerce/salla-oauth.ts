/**
 * #1047: Salla access tokens for the built-in connector.
 *
 * A Salla access token lives 14 days and its refresh token works once: every refresh answers a
 * new pair. With the app's client id and secret and the store's refresh token, a fresh access
 * token is minted when the saved one is about to expire or Salla refuses it.
 *
 * Every client built from the same credentials shares one lineage: the live refresh token, the
 * cached access token and the refresh in flight. So a connection test, a reconnect, or a client
 * built from a config that is behind never spends a refresh token another client already spent.
 * Each saved connection registers a persister; a rotated pair is handed to every persister with
 * the refresh token it replaces, and a save that throws is retried on the next call. Nothing here
 * is logged, and failures never echo Salla's answer.
 */
import { isRecord } from '../records';

export const SALLA_TOKEN_URL = 'https://accounts.salla.sa/oauth2/token';
const MINT_TIMEOUT_MS = 10_000;
const EXPIRY_MARGIN_MS = 10 * 60_000;
const DEFAULT_LIFETIME_S = 14 * 24 * 3_600;

/** Salla refused the refresh token or the app credentials (HTTP 400/401): only a reconnect helps. */
export class SallaRefreshRefusedError extends Error {
  constructor(readonly status: number) {
    super(`Salla refused the refresh token or app credentials (HTTP ${status}). Reconnect Salla in Connections.`);
    this.name = 'SallaRefreshRefusedError';
  }
}

export interface SallaOAuthCredentials {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  /** The token saved with the connection, if any, and when it expires (ms epoch; unknown = until refused). */
  accessToken?: string;
  accessTokenExpiresAt?: number;
}

/** The connectorConfig keys a refresh rewrites. */
export interface SallaRotatedConfig extends Record<string, string> {
  accessToken: string;
  refreshToken: string;
  accessTokenExpiresAt: string;
}

/** Saves a rotated pair over `replacedRefreshToken`. Throws when the save should be tried again. */
export type SallaPersist = (config: SallaRotatedConfig, replacedRefreshToken: string) => void;

export interface SallaTokenSource {
  token(): Promise<string>;
  invalidate(): void;
}

interface Lineage {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  issued?: { value: string; expiresAt: number };
  cached?: { value: string; expiresAt: number };
  inflight?: Promise<string>;
  persisters: Map<string, SallaPersist>;
  pending: Map<string, { config: SallaRotatedConfig; replaced: string }>;
}

const lineages = new Map<string, Lineage>();
const lineageKey = (clientId: string, refreshToken: string) => `${clientId}\n${refreshToken}`;

/** Forget every lineage. Tests only. */
export function resetSallaLineagesForTests(): void {
  lineages.clear();
}

function rotatedConfig(lineage: Lineage): SallaRotatedConfig {
  return {
    accessToken: lineage.issued?.value ?? '',
    refreshToken: lineage.refreshToken,
    accessTokenExpiresAt: String(lineage.issued?.expiresAt ?? 0),
  };
}

function save(lineage: Lineage, key: string, replaced: string): void {
  const persist = lineage.persisters.get(key);
  if (!persist) return;
  // An unsaved earlier rotation still has the older token on disk: replace that one.
  const replacedOnDisk = lineage.pending.get(key)?.replaced ?? replaced;
  const config = rotatedConfig(lineage);
  try {
    persist(config, replacedOnDisk);
    lineage.pending.delete(key);
  } catch {
    lineage.pending.set(key, { config, replaced: replacedOnDisk });
  }
}

function flushPending(lineage: Lineage): void {
  for (const [key, entry] of lineage.pending) save(lineage, key, entry.replaced);
}

async function mint(lineage: Lineage, fetcher: typeof fetch, now: () => number): Promise<string> {
  const spent = lineage.refreshToken;
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: spent,
    client_id: lineage.clientId,
    client_secret: lineage.clientSecret,
  });
  let response: Response;
  try {
    response = await fetcher(SALLA_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8', Accept: 'application/json' },
      body: body.toString(),
      redirect: 'error',
      signal: AbortSignal.timeout(MINT_TIMEOUT_MS),
    });
  } catch {
    throw new Error('Salla login service did not answer. Try again shortly.');
  }
  const parsed: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    if (response.status === 400 || response.status === 401) throw new SallaRefreshRefusedError(response.status);
    throw new Error(`Salla login service answered HTTP ${response.status}. Try again shortly.`);
  }
  const record = isRecord(parsed) ? parsed : {};
  const token = typeof record.access_token === 'string' ? record.access_token : '';
  if (!token) throw new Error('Salla login service answered without an access token.');
  if (typeof record.refresh_token === 'string' && record.refresh_token) {
    lineage.refreshToken = record.refresh_token;
    lineages.set(lineageKey(lineage.clientId, lineage.refreshToken), lineage);
  }
  const lifetime = typeof record.expires_in === 'number' && record.expires_in > 0 ? record.expires_in : DEFAULT_LIFETIME_S;
  lineage.issued = { value: token, expiresAt: now() + lifetime * 1000 };
  lineage.cached = lineage.issued;
  // Saved before the token is used: the old refresh token is already spent at Salla.
  for (const key of lineage.persisters.keys()) save(lineage, key, spent);
  return token;
}

export function createSallaTokenSource(
  credentials: SallaOAuthCredentials,
  deps: { fetch: typeof fetch; now?: () => number; persistKey?: string; persist?: SallaPersist },
): SallaTokenSource {
  const now = deps.now ?? Date.now;
  const key = lineageKey(credentials.clientId, credentials.refreshToken);
  let lineage = lineages.get(key);
  if (!lineage || lineage.clientSecret !== credentials.clientSecret) {
    const saved = credentials.accessToken
      ? { value: credentials.accessToken, expiresAt: credentials.accessTokenExpiresAt ?? Number.POSITIVE_INFINITY }
      : undefined;
    lineage = {
      clientId: credentials.clientId,
      clientSecret: credentials.clientSecret,
      refreshToken: credentials.refreshToken,
      issued: saved,
      cached: saved,
      persisters: new Map(),
      pending: new Map(),
    };
    lineages.set(key, lineage);
  }
  const shared = lineage;
  if (deps.persist) {
    const persistKey = deps.persistKey ?? 'default';
    shared.persisters.set(persistKey, deps.persist);
    // This client's config is behind a rotation another client made: bring its saved copy up to date.
    if (shared.refreshToken !== credentials.refreshToken) save(shared, persistKey, credentials.refreshToken);
  }

  return {
    async token() {
      flushPending(shared);
      if (shared.cached && now() < shared.cached.expiresAt - EXPIRY_MARGIN_MS) return shared.cached.value;
      // Parallel calls share one refresh: a second one would spend the rotated token.
      shared.inflight ??= mint(shared, deps.fetch, now).finally(() => { shared.inflight = undefined; });
      return shared.inflight;
    },
    invalidate() {
      shared.cached = undefined;
    },
  };
}
