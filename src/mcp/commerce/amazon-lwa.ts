/**
 * #1046: Login with Amazon access tokens for the SP-API connector.
 *
 * An SP-API access token lives one hour, so a pasted token stops working an
 * hour after setup. With the app's client id, client secret and the seller's
 * refresh token, a fresh access token is minted when needed, kept in memory
 * until a minute before it expires, and dropped on a 401/403. Nothing here is
 * logged, and failures never echo Amazon's answer.
 */
import { isRecord } from '../records';

export const LWA_TOKEN_URL = 'https://api.amazon.com/auth/o2/token';
const MINT_TIMEOUT_MS = 10_000;
const EXPIRY_MARGIN_MS = 60_000;
const DEFAULT_LIFETIME_S = 3_600;

export interface LwaCredentials {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
}

export interface LwaTokenSource {
  /** A valid access token, minted when none is cached or the cached one is about to expire. */
  token(): Promise<string>;
  /** Forget the cached token, after Amazon refused it. */
  invalidate(): void;
}

export function createLwaTokenSource(
  credentials: LwaCredentials,
  deps: { fetch: typeof fetch; now?: () => number },
): LwaTokenSource {
  const now = deps.now ?? Date.now;
  let cached: { value: string; expiresAt: number } | undefined;
  let inflight: Promise<string> | undefined;

  const mint = async (): Promise<string> => {
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: credentials.refreshToken,
      client_id: credentials.clientId,
      client_secret: credentials.clientSecret,
    });
    let response: Response;
    try {
      response = await deps.fetch(LWA_TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8', Accept: 'application/json' },
        body: body.toString(),
        redirect: 'error',
        signal: AbortSignal.timeout(MINT_TIMEOUT_MS),
      });
    } catch {
      throw new Error('Amazon login service did not answer. Try again shortly.');
    }
    const parsed: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      throw new Error(response.status === 400 || response.status === 401
        ? `Amazon refused the refresh token or app credentials (HTTP ${response.status}). Reconnect Amazon in Connections.`
        : `Amazon login service answered HTTP ${response.status}. Try again shortly.`);
    }
    const record = isRecord(parsed) ? parsed : {};
    const token = typeof record.access_token === 'string' ? record.access_token : '';
    if (!token) throw new Error('Amazon login service answered without an access token.');
    const lifetime = typeof record.expires_in === 'number' && record.expires_in > 0 ? record.expires_in : DEFAULT_LIFETIME_S;
    cached = { value: token, expiresAt: now() + lifetime * 1000 };
    return token;
  };

  return {
    async token() {
      if (cached && now() < cached.expiresAt - EXPIRY_MARGIN_MS) return cached.value;
      // Parallel tool calls share one mint instead of each spending the refresh token.
      inflight ??= mint().finally(() => { inflight = undefined; });
      return inflight;
    },
    invalidate() {
      cached = undefined;
    },
  };
}
