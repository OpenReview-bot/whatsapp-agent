import type { ProactiveEngagementScheduler } from '../agent/proactive-scheduler';
import type { MemoryStore } from '../domain/memory-store';
import type { SendIntentService } from '../domain/send-intent-service';
import type { ChatwootBridge } from '../integrations/chatwoot/chatwoot-bridge';
import type { WebhookReplayService } from '../domain/webhook-archive';
import type { WhatsAppSocketClient } from '../transport/whatsapp-socket';
import type { MetaCloudApi } from '../transport/meta-cloud-api';
import { InboundWebhookWorker } from '../webhooks/outbound-worker';
import { describeError, logEvent } from '../observability/safe-log';
import { raiseWebhookNotice, resolveWebhookNotice } from '../observability/notices';
import type { FableWhatsAppAgentOptions } from '../startup/agent-options';

/** Values startBackgroundWork reads from createFableWhatsAppAgent. */
export interface StartBackgroundWorkDeps {
  options: FableWhatsAppAgentOptions;
  proactiveScheduler: ProactiveEngagementScheduler | undefined;
  memoryStore: MemoryStore;
  chatwootBridge: ChatwootBridge;
  webhookReplay: WebhookReplayService;
  metaClient: MetaCloudApi | undefined;
  whatsappClient: WhatsAppSocketClient | undefined;
  sendIntents: SendIntentService;
}

/** Starts the proactive scheduler, the CRM webhook and Chatwoot drains, and the delivery retry loop. */
export function startBackgroundWork(deps: StartBackgroundWorkDeps) {
  const proactiveAbort = deps.options.autoConnect && deps.proactiveScheduler ? new AbortController() : undefined;
  if (proactiveAbort && deps.proactiveScheduler) {
    void deps.proactiveScheduler.start({
      signal: proactiveAbort.signal,
      onError: (error) => logEvent('warn', 'proactive_scheduler_tick_failed', { error: describeError(error) })
    });
  }
  // #453: durable CRM webhook delivery. Enqueue happens at the event
  // site; this sweep claims due ledger rows under a lease, retries on
  // the ladder, and dead-letters with an operator alert. It runs
  // regardless of WhatsApp connectivity — receivers are independent.
  const crmWebhookStore = deps.memoryStore.getCrmStore();
  // #453: log sink here; registerCrmRoutes composes the live SSE broadcast
  // onto these sinks (mirroring transport_alert) when it owns the stream.
  // #925: the first notice-center producer — webhook alerts also land in
  // the owner's deduped inbox (metadata only), resolved on recovery.
  const noticeStore = deps.memoryStore.getNoticeStore();
  crmWebhookStore.onWebhookAlert = (alert) => {
    logEvent('warn', 'crm_webhook_alert', { endpointId: alert.endpointId, kind: alert.kind, message: alert.message });
    try { raiseWebhookNotice(noticeStore, alert); } catch (error) {
      logEvent('warn', 'notice_raise_failed', { error: describeError(error) });
    }
  };
  crmWebhookStore.onWebhookAlertResolved = (alert) => {
    logEvent('info', 'crm_webhook_alert_resolved', { endpointId: alert.endpointId, kind: alert.kind });
    try { resolveWebhookNotice(noticeStore, alert); } catch (error) {
      logEvent('warn', 'notice_resolve_failed', { error: describeError(error) });
    }
  };
  crmWebhookStore.onWebhookAlertAcknowledged = (alert) =>
    logEvent('info', 'crm_webhook_alert_acknowledged', { endpointId: alert.endpointId, kind: alert.kind });
  let webhookDrain: Promise<void> | undefined;
  let webhookDrainStopping = false;
  const drainWebhooks = () => {
    // #925: throttled notice lifecycle sweep rides the same 30s cadence.
    try { noticeStore.sweepIfDue(); } catch (error) {
      logEvent('warn', 'notice_sweep_failed', { error: describeError(error) });
    }
    if (webhookDrain || webhookDrainStopping) return;
    webhookDrain = crmWebhookStore
      .drainDueWebhookDeliveries({ shouldContinue: () => !webhookDrainStopping })
      .then(() => undefined)
      .catch((error) => logEvent('warn', 'crm_webhook_drain_failed', { error: describeError(error) }))
      .finally(() => { webhookDrain = undefined; });
  };
  drainWebhooks();
  const webhookDrainTimer = setInterval(drainWebhooks, 30_000);
  webhookDrainTimer.unref();
  const stopWebhookDrain = () => {
    webhookDrainStopping = true;
    clearInterval(webhookDrainTimer);
    return webhookDrain;
  };

  // #504: Chatwoot mirror drain on the same cadence as webhook deliveries;
  // a Chatwoot outage retries on the ladder without touching WhatsApp turns.
  let chatwootDrain: Promise<void> | undefined;
  let chatwootDrainStopping = false;
  const drainChatwoot = () => {
    if (chatwootDrain || chatwootDrainStopping) return;
    chatwootDrain = deps.chatwootBridge
      .drain({ shouldContinue: () => !chatwootDrainStopping })
      .then(() => undefined)
      .catch((error) => logEvent('warn', 'chatwoot_mirror_drain_failed', { error: describeError(error) }))
      .finally(() => { chatwootDrain = undefined; });
  };
  drainChatwoot();
  const chatwootDrainTimer = setInterval(drainChatwoot, 30_000);
  chatwootDrainTimer.unref();
  const stopChatwootDrain = () => {
    chatwootDrainStopping = true;
    clearInterval(chatwootDrainTimer);
    return chatwootDrain;
  };

  let deliveryRetryTimer: ReturnType<typeof setInterval> | undefined;
  let inboundWebhookWorker: InboundWebhookWorker | undefined;
  if (deps.options.autoConnect) {
    inboundWebhookWorker = new InboundWebhookWorker({
      store: deps.memoryStore.getInboundWebhookStore(),
      memoryStore: deps.memoryStore,
      getDelivery: () => deps.sendIntents,
      whatsappClient: deps.whatsappClient,
      isConnected: () => Boolean(deps.metaClient || deps.whatsappClient?.getState().state === 'connected'),
    });
    inboundWebhookWorker.start();
    // Crash-between-ack recovery: rows accepted before a restart replay now.
    void deps.webhookReplay.sweep().catch((error) => logEvent('warn', 'inbound_archive_boot_replay_failed', { error: describeError(error) }));
    deliveryRetryTimer = setInterval(() => {
      if (deps.metaClient || deps.whatsappClient?.getState().state === 'connected') {
        void deps.sendIntents.dispatchDue().catch((error) => logEvent('warn', 'delivery_retry_scan_failed', { error: describeError(error) }));
      }
      void deps.webhookReplay.sweep().catch((error) => logEvent('warn', 'inbound_archive_replay_sweep_failed', { error: describeError(error) }));
    }, 5000);
    deliveryRetryTimer.unref();
    if (deps.whatsappClient) void deps.whatsappClient.start();
  }
  const stopAllWebhookWork = async () => {
    await Promise.allSettled([
      stopWebhookDrain(),
      inboundWebhookWorker?.stop(),
    ]);
  };
  return { stopWebhookDrain: stopAllWebhookWork, stopChatwootDrain, deliveryRetryTimer, proactiveAbort };
}
