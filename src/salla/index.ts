/**
 * The Salla SaaS control plane (docs/salla): one host process that serves `/api/salla/*` for every
 * Salla merchant and provisions one Fable account per merchant in the account registry.
 *
 * It runs on its own (`bun run salla`), apart from the single-tenant runtime: the repository's
 * isolation unit is one process per account (#505), so the host owns only what is shared (tenant
 * routing, sealed tokens, the webhook ledger) and each merchant's chats live in that merchant's
 * account directory. Nothing here is imported by the single-tenant runtime.
 */
import { join } from 'node:path';
import { Hono } from 'hono';
import { openAccountRegistry } from '../accounts/account-binding';
import { resolveDataDir } from '../domain/data-dir';
import { logEvent } from '../observability/safe-log';
import type { SallaEnabledConfig } from './config';
import { SallaControlStore, sallaControlDbPath } from './db/repository';
import { syncStoreProfile } from './auth/easy-mode-handler';
import { createRegistryProvisioner, type SallaTenantProvisioner } from './auth/tenant-provisioner';
import { SallaTokenRefresher } from './auth/token-refresher';
import { AUTHORIZE_EVENTS } from './webhooks/envelope';
import { SUBSCRIPTION_EVENTS, handleSubscription, handleUninstalled } from './webhooks/handlers/lifecycle';
import { registerSallaWebhookRoutes } from './webhooks/router';
import { SallaWebhookWorker, type SallaEventHandler } from './webhooks/worker';
import { commerceHandlers, INITIAL_CATALOG_PULL } from './webhooks/handlers/commerce';
import { SallaTenantStores, TENANTS_DIR } from './tenant-stores';
import { SallaApiClient } from './sync/api-client';
import { SallaCatalogSync } from './sync/catalog-sync';
import { SallaCartRecovery } from './sync/cart-recovery';
import { SallaOrderSync } from './sync/order-sync';
import { SallaPlanEnforcer } from './billing/plan-enforcer';
import { resolveMcpSecretBox, type McpSecretBox } from '../mcp/mcp-secret-box';
import { registerSallaMerchantRoutes } from './ui-merchant/merchant-api';
import { registerMetaOnboarding } from './ui-merchant/meta-onboarding';
import { registerCockpitPages } from './ui-merchant/cockpit-pages';
import { SallaMerchantSessions, sessionKey } from './ui-merchant/session';

export { TENANTS_DIR } from './tenant-stores';
export const TENANT_REGISTRY_DIR = 'tenant-registry';
const TICK_MS = 60_000;
const CATALOG_RESYNC_MS = 24 * 3_600_000;

export interface SallaControlPlaneDeps {
  dataDir?: string;
  fetch?: typeof fetch;
  now?: () => number;
  /** Tests pass their own; production provisions into the registry under the data directory. */
  provisioner?: SallaTenantProvisioner;
  pollMs?: number;
  /** Waits between Salla API retries; tests pass one that does not wait. */
  sleep?: (ms: number) => Promise<void>;
  /** Meta Embedded Signup settings; defaults to the process environment. */
  env?: Readonly<Record<string, string | undefined>>;
  /** The vault for one merchant's account directory; defaults to the directory's own vault key. */
  secretBox?: (tenantDir: string) => McpSecretBox;
  /** Off only for plain-http local development. */
  secureCookies?: boolean;
}

export interface SallaControlPlane {
  app: Hono;
  store: SallaControlStore;
  worker: SallaWebhookWorker;
  refresher: SallaTokenRefresher;
  tenants: SallaTenantStores;
  catalog: SallaCatalogSync;
  carts: SallaCartRecovery;
  orders: SallaOrderSync;
  sessions: SallaMerchantSessions;
  enforcer: SallaPlanEnforcer;
  /** One pass of the timed work: due cart reminders, owed COD tags, the daily catalog sweep. */
  tick(): Promise<void>;
  start(): void;
  stop(): Promise<void>;
}

/** Queues the merchant's full catalog pull as a durable job the worker runs with retries. */
function queueCatalogPull(store: SallaControlStore, merchantId: string, reason: string, now: number): void {
  store.insertReceipt({ deliveryKey: `catalog_pull:${merchantId}:${reason}`, merchantId, eventName: INITIAL_CATALOG_PULL, payload: {} }, now);
}

function lifecycleHandlers(deps: {
  store: SallaControlStore; provisioner: SallaTenantProvisioner; refresher: SallaTokenRefresher; enforcer: SallaPlanEnforcer;
  apiBaseUrl: string; fetch: typeof fetch; now: () => number;
}): Map<string, SallaEventHandler> {
  const handlers = new Map<string, SallaEventHandler>();
  const profile: SallaEventHandler = async ({ merchantId, receipt }) => {
    // The plan ceiling lands first, so the account never runs a turn without one.
    deps.enforcer.applyPlan(merchantId);
    await syncStoreProfile({
      store: deps.store, apiBaseUrl: deps.apiBaseUrl, fetch: deps.fetch, now: deps.now,
      accessToken: (id) => deps.refresher.getValidAccessToken(id),
    }, merchantId);
    queueCatalogPull(deps.store, merchantId, `after:${receipt.deliveryKey}`, deps.now());
  };
  for (const event of AUTHORIZE_EVENTS) handlers.set(event, profile);
  handlers.set('app.installed', () => undefined);
  handlers.set('app.uninstalled', ({ merchantId }) => {
    handleUninstalled(deps, merchantId);
    deps.enforcer.applyPlan(merchantId);
  });
  for (const event of SUBSCRIPTION_EVENTS) {
    handlers.set(event, ({ merchantId, data }) => {
      handleSubscription(deps, merchantId, event, data);
      deps.enforcer.applyPlan(merchantId);
    });
  }
  return handlers;
}

function registerMerchantCockpit(app: Hono, config: SallaEnabledConfig, deps: SallaControlPlaneDeps & {
  store: SallaControlStore; tenants: SallaTenantStores; enforcer: SallaPlanEnforcer; sessions: SallaMerchantSessions;
  fetch: typeof fetch; now: () => number;
}): void {
  const { store, tenants, now } = deps;
  registerSallaMerchantRoutes(app, {
    store, tenants, sessions: deps.sessions, enforcer: deps.enforcer, budgets: config.planBudgetsMicroUsd, now,
    secureCookies: deps.secureCookies,
    queueCatalogPull: (merchantId, reason) => queueCatalogPull(store, merchantId, reason, now()),
    extend: (api) => registerMetaOnboarding(api, {
      store, tenants, env: deps.env, fetch: (input, init) => deps.fetch(input, init), now,
      secretBox: deps.secretBox ?? ((tenantDir) => resolveMcpSecretBox({ dataDir: tenantDir })),
    }),
  });
  registerCockpitPages(app, { env: deps.env });
}

export function createSallaControlPlane(config: SallaEnabledConfig, deps: SallaControlPlaneDeps = {}): SallaControlPlane {
  const dataDir = resolveDataDir(deps.dataDir);
  const fetcher = deps.fetch ?? fetch;
  const now = deps.now ?? Date.now;
  const store = new SallaControlStore({ dbPath: sallaControlDbPath(dataDir), tokenKeyHex: config.tokenKeyHex });
  const provisioner = deps.provisioner ?? createRegistryProvisioner({
    registry: openAccountRegistry(join(dataDir, TENANT_REGISTRY_DIR)), tenantsRoot: join(dataDir, TENANTS_DIR),
  });
  const refresher = new SallaTokenRefresher({ store, clientId: config.clientId, clientSecret: config.clientSecret, fetch: fetcher, now });
  const tenants = new SallaTenantStores(dataDir);
  const api = new SallaApiClient({ baseUrl: config.apiBaseUrl, fetch: fetcher, tokens: refresher, now, sleep: deps.sleep });
  const catalog = new SallaCatalogSync({ store, tenants, api, now });
  const carts = new SallaCartRecovery({ store, now });
  const orders = new SallaOrderSync({ store, tenants, api, carts, now });
  const enforcer = new SallaPlanEnforcer({ store, tenants, budgets: config.planBudgetsMicroUsd, now });
  const sessions = new SallaMerchantSessions({ store, key: sessionKey(config), now, publicBaseUrl: config.publicBaseUrl });
  const handlers = lifecycleHandlers({ store, provisioner, refresher, enforcer, apiBaseUrl: config.apiBaseUrl, fetch: fetcher, now });
  for (const [event, handler] of commerceHandlers({ catalog, carts, orders })) handlers.set(event, handler);
  const worker = new SallaWebhookWorker({ store, handlers, now, pollMs: deps.pollMs });
  const app = new Hono();
  registerSallaWebhookRoutes(app, { store, provisioner, webhookSecret: config.webhookSecret, worker, now });
  registerMerchantCockpit(app, config, { ...deps, store, tenants, enforcer, sessions, fetch: fetcher, now });
  const tick = async () => {
    carts.dispatchDue();
    await orders.flushTags();
    const day = Math.floor(now() / CATALOG_RESYNC_MS);
    for (const merchantId of store.tenantsDueForCatalogSync(now() - CATALOG_RESYNC_MS)) queueCatalogPull(store, merchantId, `daily:${day}`, now());
    worker.wake();
  };
  let ticker: ReturnType<typeof setInterval> | undefined;
  return {
    app, store, worker, refresher, tenants, catalog, carts, orders, sessions, enforcer, tick,
    start() {
      worker.start();
      ticker ??= setInterval(() => { tick().catch((error: unknown) => logEvent('warn', 'salla_tick_failed', { reason: error instanceof Error ? error.name : 'unknown' })); }, TICK_MS);
    },
    async stop() {
      if (ticker) clearInterval(ticker);
      ticker = undefined;
      await worker.stop();
      tenants.close();
      store.close();
    },
  };
}
