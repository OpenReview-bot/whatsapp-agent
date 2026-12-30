/**
 * #464 (decision A): per-brand store API credentials for providers whose
 * webhooks carry only the order id (Nuvemshop/Tiendanube). The access token
 * is sealed with AES-256-GCM under `WA_STORE_CREDENTIAL_KEY` before it
 * touches the database, is never serialized to an API response, and is
 * opened only to fetch an order the store just told us about.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { isRecord } from '../mcp/records';

export const STORE_CREDENTIAL_KEY_ENV = 'WA_STORE_CREDENTIAL_KEY';
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const SEAL_VERSION = 1;
const DEFAULT_FETCH_TIMEOUT_MS = 10_000;

/** Providers whose id-only deliveries can be completed with a store API fetch. */
export const FETCHABLE_STORE_PROVIDERS: ReadonlySet<string> = new Set(['nuvemshop', 'tiendanube']);
const API_BASE: Record<string, string> = {
  nuvemshop: 'https://api.nuvemshop.com.br/v1',
  tiendanube: 'https://api.tiendanube.com/v1',
};

export class StoreCredentialError extends Error {
  constructor(
    readonly code: 'credential_store_unavailable' | 'invalid_credentials' | 'store_api_auth_failed' | 'store_order_not_found' | 'store_api_unavailable' | 'store_api_rate_limited' | 'store_api_bad_response',
    message: string,
  ) {
    super(message);
    this.name = 'StoreCredentialError';
  }
}

/** The sealing key from env (64 hex chars or base64 of 32 bytes); undefined when absent or malformed. */
export function resolveStoreCredentialKey(env: Record<string, string | undefined>): Buffer | undefined {
  const raw = env[STORE_CREDENTIAL_KEY_ENV]?.trim();
  if (!raw) return undefined;
  if (/^[0-9a-fA-F]{64}$/.test(raw)) return Buffer.from(raw, 'hex');
  if (/^[A-Za-z0-9+/]+={0,2}$/.test(raw) && raw.length % 4 === 0) {
    const decoded = Buffer.from(raw, 'base64');
    if (decoded.length === KEY_BYTES) return decoded;
  }
  return undefined;
}

export function sealStoreToken(key: Buffer, token: string): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
  const data = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  return JSON.stringify({ v: SEAL_VERSION, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') });
}

export function openStoreToken(key: Buffer, sealed: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(sealed);
  } catch {
    throw new StoreCredentialError('credential_store_unavailable', 'Stored store credential is unreadable');
  }
  if (!isRecord(parsed) || parsed.v !== SEAL_VERSION || typeof parsed.iv !== 'string' || typeof parsed.tag !== 'string' || typeof parsed.data !== 'string') {
    throw new StoreCredentialError('credential_store_unavailable', 'Stored store credential is unreadable');
  }
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(parsed.iv, 'base64'), { authTagLength: TAG_BYTES });
    decipher.setAuthTag(Buffer.from(parsed.tag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(parsed.data, 'base64')), decipher.final()]).toString('utf8');
  } catch {
    // Wrong key or tampered ciphertext: never fall back to anything.
    throw new StoreCredentialError('credential_store_unavailable', 'Stored store credential cannot be opened with the configured key');
  }
}

/** Shape checks on owner input; values are never echoed back in errors. */
export function validateStoreCredentialInput(input: unknown): { storeId: string; accessToken: string } {
  if (!isRecord(input)) throw new StoreCredentialError('invalid_credentials', 'storeId and accessToken are required');
  const storeId = typeof input.storeId === 'string' ? input.storeId.trim() : typeof input.storeId === 'number' ? String(input.storeId) : '';
  const accessToken = typeof input.accessToken === 'string' ? input.accessToken.trim() : '';
  if (!/^\d{1,20}$/.test(storeId)) throw new StoreCredentialError('invalid_credentials', 'storeId must be the numeric store id');
  if (accessToken.length < 16 || accessToken.length > 512 || /\s/.test(accessToken)) {
    throw new StoreCredentialError('invalid_credentials', 'accessToken must be 16-512 characters with no spaces');
  }
  return { storeId, accessToken };
}

/**
 * Fetches one order from the store API. Only the provider's fixed API host
 * is ever contacted, with the order id the signed webhook named.
 */
export async function fetchStoreOrder(input: {
  provider: string;
  storeId: string;
  accessToken: string;
  orderId: string;
  fetcher?: typeof fetch;
  timeoutMs?: number;
}): Promise<Record<string, unknown>> {
  const base = API_BASE[input.provider];
  if (!base) throw new StoreCredentialError('store_api_unavailable', `No store API for provider ${input.provider}`);
  if (!/^\d{1,20}$/.test(input.storeId) || !/^\d{1,20}$/.test(input.orderId)) {
    throw new StoreCredentialError('store_order_not_found', 'Store or order id is not numeric');
  }
  const fetcher = input.fetcher ?? fetch;
  let response: Response;
  try {
    response = await fetcher(`${base}/${input.storeId}/orders/${input.orderId}`, {
      method: 'GET',
      headers: {
        // Nuvemshop/Tiendanube read the token from `Authentication`, not `Authorization`.
        Authentication: `bearer ${input.accessToken}`,
        'User-Agent': 'WhatsAppAgent-StoreSync',
        Accept: 'application/json',
      },
      redirect: 'error',
      signal: AbortSignal.timeout(input.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS),
    });
  } catch {
    throw new StoreCredentialError('store_api_unavailable', 'Store API did not answer');
  }
  if (response.status === 401 || response.status === 403) throw new StoreCredentialError('store_api_auth_failed', `Store API refused the credentials (${response.status})`);
  if (response.status === 404) throw new StoreCredentialError('store_order_not_found', 'Store API has no such order');
  if (response.status === 429) throw new StoreCredentialError('store_api_rate_limited', 'Store API is rate limiting requests (429)');
  if (!response.ok) throw new StoreCredentialError('store_api_unavailable', `Store API answered ${response.status}`);
  const body: unknown = await response.json().catch(() => null);
  if (!isRecord(body)) throw new StoreCredentialError('store_api_bad_response', 'Store API answered with no order object');
  return body;
}
