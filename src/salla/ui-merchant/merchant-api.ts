/**
 * The merchant cockpit's API (docs/salla/04 §2.2, §3): `/api/salla/merchant/*` and nothing else.
 *
 * Every route but the launch link runs behind `requireSallaMerchantSession`, which resolves the
 * tenant from the verified session cookie and puts it on the request. Handlers read the merchant,
 * brand and account only from that tenant record: no route takes a merchant id, brand id or account
 * id from the query, the path or the body, so a merchant can reach only their own store.
 *
 * A mutation must come from the cockpit's own origin with a JSON body, which a cross-site form or
 * script cannot send with the merchant's cookie.
 */
import { Hono } from 'hono';
import type { Context, MiddlewareHandler } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { isRecord } from '../../mcp/records';
import type { SallaAutomationSettings } from '../db/commerce-repository';
import type { SallaMerchantProfile } from '../db/merchant-repository';
import type { SallaControlStore } from '../db/repository';
import { DIALECTS, REPLY_MODES, type SallaPlanTier } from '../db/schema';
import type { SallaTenantRecord } from '../db/tenant-row';
import type { SallaPlanEnforcer } from '../billing/plan-enforcer';
import { planAllows, planFor, type SallaPlanFeature } from '../billing/plans';
import type { SallaTenantStores } from '../tenant-stores';
import { registerMerchantInbox } from './merchant-inbox';
import { SESSION_COOKIE, SESSION_TTL_MS, type SallaMerchantSessions } from './session';

export const MERCHANT_API = '/api/salla/merchant';
export const MERCHANT_HOME = '/merchant/';
export const MANUAL_SYNC_COOLDOWN_MS = 5 * 60_000;
export const STATS_WINDOW_MS = 30 * 86_400_000;

export type MerchantEnv = { Variables: { sallaTenant: SallaTenantRecord } };

export interface MerchantApiDeps {
  store: SallaControlStore;
  sessions: SallaMerchantSessions;
  enforcer: SallaPlanEnforcer;
  tenants: SallaTenantStores;
  budgets: Readonly<Record<SallaPlanTier, number>>;
  /** Queues the merchant's full catalog pull as a durable job. */
  queueCatalogPull: (merchantId: string, reason: string) => void;
  now: () => number;
  /** Off only for plain-http local development; production cookies are always Secure. */
  secureCookies?: boolean;
  /** Extra routes that share the session gate, such as WhatsApp onboarding. */
  extend?: (api: Hono<MerchantEnv>) => void;
}

function sameOrigin(c: Context): boolean {
  const origin = c.req.header('origin');
  if (!origin) return true;
  try {
    return new URL(origin).host === (c.req.header('host') ?? new URL(c.req.url).host);
  } catch {
    return false;
  }
}

/** Resolves the tenant from the session cookie; 401 without a live session, 403 for a cross-site mutation. */
export function requireSallaMerchantSession(sessions: SallaMerchantSessions): MiddlewareHandler<MerchantEnv> {
  return async (c, next) => {
    c.header('Cache-Control', 'private, no-store');
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
      // A cross-site form always names a form or text content type; only JSON, or no body at all, gets through.
      const type = c.req.header('content-type');
      const json = type === undefined || type.toLowerCase().startsWith('application/json');
      if (!sameOrigin(c) || !json) return c.json({ error: 'cross_site_request_refused' }, 403);
    }
    const tenant = sessions.resolve(getCookie(c, SESSION_COOKIE));
    if (!tenant) return c.json({ error: 'session_required' }, 401);
    c.set('sallaTenant', tenant);
    await next();
    return undefined;
  };
}

async function jsonBody(c: Context): Promise<Record<string, unknown> | undefined> {
  const body: unknown = await c.req.json().catch(() => undefined);
  return isRecord(body) ? body : undefined;
}

const optionalBoolean = (value: unknown) => (typeof value === 'boolean' ? value : undefined);
const optionalInteger = (value: unknown) => (typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined);

function automationChange(body: Record<string, unknown>): Partial<SallaAutomationSettings> | undefined {
  const change: Partial<SallaAutomationSettings> = {};
  const fields = [
    ['cartRecoveryEnabled', optionalBoolean(body.cartRecoveryEnabled)], ['cartDelayMinutes', optionalInteger(body.cartDelayMinutes)],
    ['cartMinTotalCents', optionalInteger(body.cartMinTotalCents)], ['codConfirmationEnabled', optionalBoolean(body.codConfirmationEnabled)],
  ] as const;
  for (const [key, value] of fields) {
    if (body[key] === undefined) continue;
    if (value === undefined) return undefined;
    Object.assign(change, { [key]: value });
  }
  return change;
}

function personaChange(body: Record<string, unknown>): Partial<Omit<SallaMerchantProfile, 'lastManualSyncMs'>> | undefined {
  const change: Partial<Omit<SallaMerchantProfile, 'lastManualSyncMs'>> = {};
  if (body.replyMode !== undefined) {
    const mode = REPLY_MODES.find((value) => value === body.replyMode);
    if (!mode) return undefined;
    change.replyMode = mode;
  }
  if (body.dialect !== undefined) {
    const dialect = DIALECTS.find((value) => value === body.dialect);
    if (!dialect) return undefined;
    change.dialect = dialect;
  }
  if (body.voiceReplies !== undefined) {
    if (typeof body.voiceReplies !== 'boolean') return undefined;
    change.voiceReplies = body.voiceReplies;
  }
  if (body.policies !== undefined) {
    if (!isRecord(body.policies)) return undefined;
    const { returns, shipping, branches } = body.policies;
    if ([returns, shipping, branches].some((value) => value !== undefined && typeof value !== 'string')) return undefined;
    change.policies = {
      returns: typeof returns === 'string' ? returns : '', shipping: typeof shipping === 'string' ? shipping : '', branches: typeof branches === 'string' ? branches : '',
    };
  }
  return change;
}

/** The first feature a change turns on that the tenant's plan does not include. */
function lockedFeature(tenant: SallaTenantRecord, wanted: ReadonlyArray<[SallaPlanFeature, boolean]>): SallaPlanFeature | undefined {
  return wanted.find(([feature, on]) => on && !planAllows(tenant, feature))?.[0];
}

function overview(deps: MerchantApiDeps, tenant: SallaTenantRecord) {
  const profile = deps.store.merchants.profile(tenant.merchantId);
  const quota = deps.enforcer.quota(tenant.merchantId);
  const plan = planFor(tenant.planTier, deps.budgets);
  const lastSync = profile.lastManualSyncMs;
  return {
    store: { name: tenant.storeName, domain: tenant.storeDomain, currency: tenant.currency },
    plan: { tier: plan.tier, label: plan.labelAr, monthlyChats: plan.monthlyChats, features: plan.features },
    subscriptionStatus: tenant.subscriptionStatus,
    onboarding: {
      catalog: {
        state: tenant.catalogSyncState, lastSyncedAtMs: tenant.lastCatalogSyncMs,
        skuCount: deps.tenants.catalogFor(tenant.merchantId).countActiveItems(tenant.fableBrandId),
        refreshAvailableAtMs: lastSync === null ? null : lastSync + MANUAL_SYNC_COOLDOWN_MS,
      },
      whatsapp: { ready: tenant.whatsappReady, templates: deps.store.merchants.templates(tenant.merchantId) },
      replyMode: profile.replyMode,
    },
    quota: quota ?? null,
    quotaExhausted: quota?.exhausted ?? false,
  };
}

/** The automation and assistant settings the merchant edits, each gated by the plan. */
function registerSettingsRoutes(api: Hono<MerchantEnv>, deps: MerchantApiDeps): void {
  api.get('/automations', (c) => {
    const tenant = c.get('sallaTenant');
    return c.json({
      settings: deps.store.commerce.settings(tenant.merchantId),
      allowed: { cartRecovery: planAllows(tenant, 'cartRecovery'), codConfirmation: planAllows(tenant, 'codConfirmation') },
    });
  });

  api.put('/automations', async (c) => {
    const tenant = c.get('sallaTenant');
    const body = await jsonBody(c);
    const change = body ? automationChange(body) : undefined;
    if (!change) return c.json({ error: 'invalid_settings' }, 400);
    const locked = lockedFeature(tenant, [['cartRecovery', change.cartRecoveryEnabled === true], ['codConfirmation', change.codConfirmationEnabled === true]]);
    if (locked) return c.json({ error: 'plan_upgrade_required', feature: locked }, 403);
    try {
      return c.json({ settings: deps.store.commerce.saveSettings(tenant.merchantId, change, deps.now()) });
    } catch (error) {
      return c.json({ error: 'invalid_settings', detail: error instanceof Error ? error.message : 'invalid' }, 400);
    }
  });

  api.get('/persona', (c) => {
    const tenant = c.get('sallaTenant');
    return c.json({
      profile: deps.store.merchants.profile(tenant.merchantId),
      allowed: { autopilot: planAllows(tenant, 'autopilot'), voiceReplies: planAllows(tenant, 'voiceReplies') },
    });
  });

  api.put('/persona', async (c) => {
    const tenant = c.get('sallaTenant');
    const body = await jsonBody(c);
    const change = body ? personaChange(body) : undefined;
    if (!change) return c.json({ error: 'invalid_persona' }, 400);
    const locked = lockedFeature(tenant, [['autopilot', change.replyMode === 'autopilot'], ['voiceReplies', change.voiceReplies === true]]);
    if (locked) return c.json({ error: 'plan_upgrade_required', feature: locked }, 403);
    try {
      return c.json({ profile: deps.store.merchants.saveProfile(tenant.merchantId, change, deps.now()) });
    } catch (error) {
      return c.json({ error: 'invalid_persona', detail: error instanceof Error ? error.message : 'invalid' }, 400);
    }
  });

}

export function registerSallaMerchantRoutes(app: Hono, deps: MerchantApiDeps): void {
  const api = new Hono<MerchantEnv>();
  const secure = deps.secureCookies ?? true;

  api.get('/launch', (c) => {
    c.header('Cache-Control', 'private, no-store');
    c.header('Referrer-Policy', 'no-referrer');
    const opened = deps.sessions.openFromLaunch(c.req.query('t'));
    if (!opened) return c.text('This link has expired or was already used. Open the app again from your Salla dashboard.', 401);
    setCookie(c, SESSION_COOKIE, opened.cookie, { httpOnly: true, secure, sameSite: 'Lax', path: '/', maxAge: SESSION_TTL_MS / 1000 });
    return c.redirect(MERCHANT_HOME, 303);
  });

  api.use('*', requireSallaMerchantSession(deps.sessions));

  api.post('/logout', (c) => {
    deleteCookie(c, SESSION_COOKIE, { path: '/', secure });
    return c.json({ ok: true });
  });

  api.get('/overview', (c) => c.json(overview(deps, c.get('sallaTenant'))));

  api.get('/stats', (c) => {
    const tenant = c.get('sallaTenant');
    const since = deps.now() - STATS_WINDOW_MS;
    const recovered = deps.store.commerce.recoveredCarts(tenant.merchantId, since);
    const cod = deps.store.commerce.codCounts(tenant.merchantId, since);
    return c.json({
      windowDays: 30, currency: tenant.currency,
      recoveredCartsCount: recovered.count, recoveredRevenueCents: recovered.revenueCents,
      codConfirmed: cod.confirmed, codCancelled: cod.cancelled,
    });
  });

  api.post('/catalog/refresh', (c) => {
    const tenant = c.get('sallaTenant');
    const now = deps.now();
    if (!deps.store.merchants.claimManualSync(tenant.merchantId, MANUAL_SYNC_COOLDOWN_MS, now)) {
      const last = deps.store.merchants.profile(tenant.merchantId).lastManualSyncMs ?? now;
      return c.json({ error: 'cooldown', retryAtMs: last + MANUAL_SYNC_COOLDOWN_MS }, 429);
    }
    deps.queueCatalogPull(tenant.merchantId, `manual:${now}`);
    return c.json({ queued: true }, 202);
  });

  registerSettingsRoutes(api, deps);
  registerMerchantInbox(api, { store: deps.store, tenants: deps.tenants });
  deps.extend?.(api);
  app.route(MERCHANT_API, api);
}
