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
import type { SallaEnabledConfig } from './config';
import { SallaControlStore, sallaControlDbPath } from './db/repository';
import { syncStoreProfile } from './auth/easy-mode-handler';
import { createRegistryProvisioner, type SallaTenantProvisioner } from './auth/tenant-provisioner';
import { SallaTokenRefresher } from './auth/token-refresher';
import { AUTHORIZE_EVENTS } from './webhooks/envelope';
import { SUBSCRIPTION_EVENTS, handleSubscription, handleUninstalled } from './webhooks/handlers/lifecycle';
import { registerSallaWebhookRoutes } from './webhooks/router';
import { SallaWebhookWorker, type SallaEventHandler } from './webhooks/worker';

export const TENANTS_DIR = 'tenants';
export const TENANT_REGISTRY_DIR = 'tenant-registry';

export interface SallaControlPlaneDeps {
  dataDir?: string;
  fetch?: typeof fetch;
  now?: () => number;
  /** Tests pass their own; production provisions into the registry under the data directory. */
  provisioner?: SallaTenantProvisioner;
  pollMs?: number;
}

export interface SallaControlPlane {
  app: Hono;
  store: SallaControlStore;
  worker: SallaWebhookWorker;
  refresher: SallaTokenRefresher;
  start(): void;
  stop(): Promise<void>;
}

function lifecycleHandlers(deps: {
  store: SallaControlStore; provisioner: SallaTenantProvisioner; refresher: SallaTokenRefresher;
  apiBaseUrl: string; fetch: typeof fetch; now: () => number;
}): Map<string, SallaEventHandler> {
  const handlers = new Map<string, SallaEventHandler>();
  const profile: SallaEventHandler = ({ merchantId }) => syncStoreProfile({
    store: deps.store, apiBaseUrl: deps.apiBaseUrl, fetch: deps.fetch, now: deps.now,
    accessToken: (id) => deps.refresher.getValidAccessToken(id),
  }, merchantId);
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
  const handlers = lifecycleHandlers({ store, provisioner, refresher, apiBaseUrl: config.apiBaseUrl, fetch: fetcher, now });
  const worker = new SallaWebhookWorker({ store, handlers, now, pollMs: deps.pollMs });
  const app = new Hono();
  registerSallaWebhookRoutes(app, { store, provisioner, webhookSecret: config.webhookSecret, worker, now });
  return {
    app, store, worker, refresher,
    start: () => worker.start(),
    async stop() {
      await worker.stop();
      store.close();
    },
  };
}
