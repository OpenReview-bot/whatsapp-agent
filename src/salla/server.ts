/**
 * `bun run salla`: starts the Salla SaaS control plane host (docs/salla).
 *
 * It refuses to start unless `SALLA_ENABLED=1` and every Salla setting is valid. On SIGINT or
 * SIGTERM it stops taking requests first, lets the webhook worker finish the receipts it holds,
 * then closes the control-plane database.
 */
import { ProcessLifecycleCoordinator } from '../server/lifecycle';
import { logEvent } from '../observability/safe-log';
import { loadSallaConfig, SALLA_ENV } from './config';
import { createSallaControlPlane } from './index';

const config = loadSallaConfig();
if (!config.enabled) {
  logEvent('error', 'salla_host_disabled', { detail: `${SALLA_ENV.enabled}=1 is required to run the Salla host` });
  process.exit(1);
}

const plane = createSallaControlPlane(config);
const lifecycle = new ProcessLifecycleCoordinator();
const server = Bun.serve({
  port: Number(process.env.PORT || 3000),
  hostname: process.env.HOST || '127.0.0.1',
  fetch: plane.app.fetch,
});
lifecycle.registerHttpServer(server);
lifecycle.register('salla_webhook_worker', 'drain_queues', () => plane.worker.stop());
lifecycle.register('salla_control_store', 'close_datastores', () => plane.store.close());
lifecycle.attachSignalHandlers();
plane.start();
logEvent('info', 'salla_host_started', { port: server.port });
