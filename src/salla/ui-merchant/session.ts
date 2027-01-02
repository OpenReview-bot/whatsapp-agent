/**
 * Merchant sessions for the cockpit (docs/salla/04 §2).
 *
 * A merchant enters through a single-use launch link and leaves with an HttpOnly, Secure,
 * SameSite=Lax cookie. The cookie carries only the merchant id, the tenant's authorization
 * generation and an expiry, signed with HMAC-SHA256. Every request re-reads the tenant, so the
 * account, brand and plan always come from the server, never from the cookie or the client. An
 * uninstall or a re-authorization bumps the generation, which voids every cookie issued before it.
 *
 * The signing key is `SALLA_SESSION_SECRET`, or an HKDF-SHA256 subkey of the token key when that is
 * unset, so the token key itself never signs anything.
 */
import { createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { isRecord } from '../../mcp/records';
import type { SallaEnabledConfig } from '../config';
import type { SallaControlStore } from '../db/repository';
import type { SallaTenantRecord } from '../db/tenant-row';
import { isMerchantId } from '../tenant-id';

export const SESSION_COOKIE = 'fable_salla_session';
export const SESSION_TTL_MS = 12 * 3_600_000;
export const LAUNCH_TTL_MS = 15 * 60_000;
export const LAUNCH_PATH = '/api/salla/merchant/launch';
const VERSION = 'v1';
const MAX_COOKIE_LENGTH = 512;

export interface SessionClaims {
  merchantId: string;
  generation: number;
  expiresAtMs: number;
}

/** The key that signs merchant cookies. */
export function sessionKey(config: Pick<SallaEnabledConfig, 'sessionSecret' | 'tokenKeyHex'>): Buffer {
  if (config.sessionSecret) return createHash('sha256').update(`salla-session:${config.sessionSecret}`, 'utf8').digest();
  return Buffer.from(hkdfSync('sha256', Buffer.from(config.tokenKeyHex, 'hex'), 'fable-salla', 'merchant-session-cookie', 32));
}

const mac = (key: Buffer, body: string) => createHmac('sha256', key).update(body, 'utf8').digest('base64url');

export function signSession(key: Buffer, claims: SessionClaims): string {
  const body = Buffer.from(JSON.stringify({ m: claims.merchantId, g: claims.generation, e: claims.expiresAtMs }), 'utf8').toString('base64url');
  return `${VERSION}.${body}.${mac(key, `${VERSION}.${body}`)}`;
}

function readClaims(body: string): SessionClaims | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  const { m, g, e } = parsed;
  if (typeof m !== 'string' || !isMerchantId(m) || typeof g !== 'number' || !Number.isSafeInteger(g) || typeof e !== 'number' || !Number.isSafeInteger(e)) return undefined;
  return { merchantId: m, generation: g, expiresAtMs: e };
}

/** The cookie's claims when its signature holds and it has not expired; undefined otherwise. */
export function verifySession(key: Buffer, value: string | undefined, now: number): SessionClaims | undefined {
  if (!value || value.length > MAX_COOKIE_LENGTH) return undefined;
  const [version, body, signature, extra] = value.split('.');
  if (version !== VERSION || !body || !signature || extra !== undefined) return undefined;
  const expected = Buffer.from(mac(key, `${version}.${body}`));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return undefined;
  const claims = readClaims(body);
  return claims && claims.expiresAtMs > now ? claims : undefined;
}

const hashToken = (token: string) => createHash('sha256').update(token, 'utf8').digest('hex');

export interface MerchantSessionsDeps {
  store: SallaControlStore;
  key: Buffer;
  now: () => number;
  /** The https origin merchants open; without it a launch link is a path. */
  publicBaseUrl?: string;
}

export class SallaMerchantSessions {
  constructor(private readonly deps: MerchantSessionsDeps) {}

  /** A single-use link that opens the cockpit for `merchantId`. Refused for an unknown or uninstalled store. */
  issueLaunchLink(merchantId: string): { url: string; expiresAtMs: number } {
    const tenant = this.deps.store.getTenant(merchantId);
    if (!tenant || tenant.subscriptionStatus === 'uninstalled') throw new Error('No installed Salla store for this merchant');
    const token = randomBytes(32).toString('base64url');
    const now = this.deps.now();
    const expiresAtMs = now + LAUNCH_TTL_MS;
    this.deps.store.merchants.saveLaunchToken(hashToken(token), merchantId, expiresAtMs, now);
    return { url: `${this.deps.publicBaseUrl ?? ''}${LAUNCH_PATH}?t=${token}`, expiresAtMs };
  }

  /** Spends a launch link and returns the cookie value for its merchant, or undefined. */
  openFromLaunch(token: string | undefined): { cookie: string; tenant: SallaTenantRecord } | undefined {
    if (!token || token.length > 128 || !/^[A-Za-z0-9_-]+$/.test(token)) return undefined;
    const now = this.deps.now();
    const merchantId = this.deps.store.merchants.consumeLaunchToken(hashToken(token), now);
    const tenant = merchantId ? this.deps.store.getTenant(merchantId) : undefined;
    if (!tenant || tenant.subscriptionStatus === 'uninstalled') return undefined;
    const cookie = signSession(this.deps.key, { merchantId: tenant.merchantId, generation: tenant.authGeneration, expiresAtMs: now + SESSION_TTL_MS });
    return { cookie, tenant };
  }

  /** The tenant a cookie stands for, re-read now; undefined when the cookie is void. */
  resolve(cookie: string | undefined): SallaTenantRecord | undefined {
    const claims = verifySession(this.deps.key, cookie, this.deps.now());
    if (!claims) return undefined;
    const tenant = this.deps.store.getTenant(claims.merchantId);
    if (!tenant || tenant.subscriptionStatus === 'uninstalled' || tenant.authGeneration !== claims.generation) return undefined;
    return tenant;
  }
}
