/**
 * The Salla webhook envelope (docs/salla/02 §4.1 and §5.1): `{ event, merchant, created_at, data }`.
 *
 * The event name and merchant id are checked before anything is stored. `app.store.authorize`
 * carries the store's OAuth tokens; they are taken out of the payload here and replaced with a
 * marker, so the stored receipt never holds them. The delivery key is always computed from the
 * merchant, event, `created_at` and a hash of the scrubbed body, because Salla documents no
 * delivery id header (docs/salla/README.md errata) and a client-chosen header must not pick the
 * dedup key.
 */
import { createHash } from 'node:crypto';
import { isRecord } from '../../mcp/records';
import { parseMerchantId } from '../tenant-id';

export const AUTHORIZE_EVENTS: ReadonlySet<string> = new Set(['app.store.authorize', 'app.store.authorized']);
export const TOKEN_MARKER = '[REDACTED_AT_INGEST]';

const EVENT_NAME = /^[a-z][a-z0-9_]*(?:\.[a-z0-9_]+){1,4}$/;
const CREATED_AT = /^[0-9TZ:.+ -]{1,40}$/;
const PHONE_DIGITS = /^\d{6,15}$/;

export interface SallaEnvelope {
  event: string;
  merchantId: string;
  createdAt: string;
  data: Record<string, unknown>;
  /** The payload as it may be stored: authorize tokens replaced with the marker. */
  scrubbed: Record<string, unknown>;
  deliveryKey: string;
  customerPhone: string | null;
}

export interface SallaAuthorizeGrant {
  accessToken: string;
  refreshToken: string;
  /** Epoch milliseconds; Salla sends Unix seconds. */
  expiresAtMs: number;
  scope: string;
}

export type EnvelopeResult = { ok: true; envelope: SallaEnvelope; grant?: SallaAuthorizeGrant } | { ok: false; error: 'malformed_payload' | 'invalid_authorize' };

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

/** `expires` as epoch ms: a value below 1e12 is Unix seconds. */
export function normalizeExpiry(raw: unknown): number | undefined {
  const value = typeof raw === 'string' && /^\d{1,16}$/.test(raw) ? Number(raw) : raw;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) return undefined;
  return value < 1e12 ? value * 1000 : value;
}

function readGrant(data: Record<string, unknown>): SallaAuthorizeGrant | undefined {
  const accessToken = typeof data.access_token === 'string' ? data.access_token.trim() : '';
  const refreshToken = typeof data.refresh_token === 'string' ? data.refresh_token.trim() : '';
  const expiresAtMs = normalizeExpiry(data.expires);
  const scope = typeof data.scope === 'string' ? data.scope.trim() : '';
  if (!accessToken || !refreshToken || expiresAtMs === undefined || !scope) return undefined;
  if (/\s/.test(accessToken) || /\s/.test(refreshToken) || accessToken.length > 8192 || refreshToken.length > 8192) return undefined;
  return { accessToken, refreshToken, expiresAtMs, scope };
}

/** The customer's phone as `+<country><number>` digits when the event names a customer. */
export function customerPhoneOf(data: Record<string, unknown>): string | null {
  const customer = isRecord(data.customer) ? data.customer : undefined;
  if (!customer) return null;
  const mobile = typeof customer.mobile === 'string' || typeof customer.mobile === 'number' ? String(customer.mobile).replace(/\D/g, '') : '';
  const code = typeof customer.mobile_code === 'string' || typeof customer.mobile_code === 'number' ? String(customer.mobile_code).replace(/\D/g, '') : '';
  const digits = code && !mobile.startsWith(code) ? `${code}${mobile.replace(/^0+/, '')}` : mobile;
  return PHONE_DIGITS.test(digits) ? `+${digits}` : null;
}

export function parseSallaEnvelope(parsed: unknown): EnvelopeResult {
  if (!isRecord(parsed)) return { ok: false, error: 'malformed_payload' };
  const event = typeof parsed.event === 'string' ? parsed.event.trim() : '';
  const merchantId = parseMerchantId(parsed.merchant);
  if (!EVENT_NAME.test(event) || merchantId === undefined) return { ok: false, error: 'malformed_payload' };
  const createdAt = typeof parsed.created_at === 'string' && CREATED_AT.test(parsed.created_at) ? parsed.created_at : '';
  const data = isRecord(parsed.data) ? parsed.data : {};
  let grant: SallaAuthorizeGrant | undefined;
  let scrubbed: Record<string, unknown> = { ...parsed, data };
  if (AUTHORIZE_EVENTS.has(event)) {
    grant = readGrant(data);
    if (!grant) return { ok: false, error: 'invalid_authorize' };
    scrubbed = { ...parsed, data: { ...data, access_token: TOKEN_MARKER, refresh_token: TOKEN_MARKER } };
  }
  const deliveryKey = sha256(`${merchantId}:${event}:${createdAt}:${sha256(JSON.stringify(scrubbed))}`);
  return { ok: true, grant, envelope: { event, merchantId, createdAt, data, scrubbed, deliveryKey, customerPhone: customerPhoneOf(data) } };
}
