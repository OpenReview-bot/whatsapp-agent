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
  store: SallaControlStore; provisioner: SallaTenantProvisioner; refresher: SallaTokenRefresher;
  apiBaseUrl: string; fetch: typeof fetch; now: () => number;
}): Map<string, SallaEventHandler> {
  const handlers = new Map<string, SallaEventHandler>();
  const profile: SallaEventHandler = async ({ merchantId, receipt }) => {
    await syncStoreProfile({
      store: deps.store, apiBaseUrl: deps.apiBaseUrl, fetch: deps.fetch, now: deps.now,
      accessToken: (id) => deps.refresher.getValidAccessToken(id),
    }, merchantId);
    queueCatalogPull(deps.store, merchantId, `after:${receipt.deliveryKey}`, deps.now());
  };
  for (const event of AUTHORIZE_EVENTS) handlers.set(event, profile);
  handlers.set('app.installed', () => undefined);
  handlers.set('app.uninstalled', ({ merchantId }) => handleUninstalled(deps, merchantId));
  for (const event of SUBSCRIPTION_EVENTS) handlers.set(event, ({ merchantId, data }) => handleSubscription(deps, merchantId, event, data));
  return handlers;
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
  const handlers = lifecycleHandlers({ store, provisioner, refresher, apiBaseUrl: config.apiBaseUrl, fetch: fetcher, now });
  for (const [event, handler] of commerceHandlers({ catalog, carts, orders })) handlers.set(event, handler);
  const worker = new SallaWebhookWorker({ store, handlers, now, pollMs: deps.pollMs });
  const app = new Hono();
  registerSallaWebhookRoutes(app, { store, provisioner, webhookSecret: config.webhookSecret, worker, now });
  const tick = async () => {
    carts.dispatchDue();
    await orders.flushTags();
    const day = Math.floor(now() / CATALOG_RESYNC_MS);
    for (const merchantId of store.tenantsDueForCatalogSync(now() - CATALOG_RESYNC_MS)) queueCatalogPull(store, merchantId, `daily:${day}`, now());
    worker.wake();
  };
  let ticker: ReturnType<typeof setInterval> | undefined;
  return {
    app, store, worker, refresher, tenants, catalog, carts, orders, tick,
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
