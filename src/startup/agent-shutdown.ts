import type { CapabilityEngine } from '../agent/capabilities-api';
import type { ProductionParticipantAuthorization } from '../agent/team-coordinator/production-participant-authorization';
import type { ProductionTeamCoordinatorHost } from '../agent/team-coordinator/production-host';
import type { ShadowMetaIngress } from '../agent/team-coordinator/shadow-ingress';
import type { CeoExecutiveSettingsStore } from '../agent/team-coordinator/executive/ceo-settings';
import type { FollowUpAutopilot } from '../agent/team-coordinator/executive/followup-autopilot';
import type { ProactiveIntelligenceStore } from '../agent/proactive-intelligence-store';
import type { ProactiveCoordinator } from '../agent/proactive-coordinator';
import type { BurstAccumulator } from '../domain/burst-accumulator';
import type { MemoryStore } from '../domain/memory-store';
import type { SSEBroadcaster } from '../server/sse';
import type { WhatsAppSocketClient } from '../transport/whatsapp-socket';
import type { MuteWatchdog } from '../transport/mute-watchdog';
import type { ContactIdentityDirectory } from '../identity/contact-directory';
import type { DualMemoryManager } from '../domain/learning-memory';
import type { RsiLedger } from '../domain/rsi-ledger';
import type { ReflectionWorker } from '../agent/reflection-worker';
import type { DataDirectoryUse } from '../persistence/data-directory-use';
import type { RetentionScheduler } from '../persistence/retention-sweep';
import { logEvent } from '../observability/safe-log';
import type { AttributionStore } from '../attribution';
import { defaultLifecycle } from '../server/lifecycle';
import type { McpClientManager } from '../mcp/client-manager';
import type { AccountBinding } from '../accounts/account-binding';
import { releasePairingLease } from '../accounts/pairing-gate';

/** Values createAgentShutdown reads from createFableWhatsAppAgent. */
export interface CreateAgentShutdownDeps {
  muteWatchdog: MuteWatchdog;
  stopWebhookDrain: () => Promise<void> | undefined;
  stopChatwootDrain: () => Promise<void> | undefined;
  deliveryRetryTimer: Timer | undefined;
  liveShareSweepTimer: Timer;
  inboundRecoveryTimer: Timer;
  heldDraftExpiryTimer: Timer;
  broadcastFollowUpTimer: Timer;
  statusTickTimer: Timer;
  retentionScheduler: RetentionScheduler;
  reflectionWorker: ReflectionWorker | undefined;
  proactiveCoordinator: ProactiveCoordinator;
  agendaTickTimer: Timer | undefined;
  proactiveAbort: AbortController | undefined;
  dualMemoryManager: DualMemoryManager;
  burstAccumulator: BurstAccumulator;
  sse: SSEBroadcaster;
  transportMode: string;
  whatsappClient: WhatsAppSocketClient | undefined;
  accountBinding: AccountBinding;
  attributionTimer: Timer | undefined;
  conversionSyncTimer: Timer | undefined;
  attributionStore: AttributionStore | undefined;
  memoryStore: MemoryStore;
  proactiveIntelligenceStore: ProactiveIntelligenceStore;
  rsiLedger: RsiLedger | undefined;
  shadowIngress: ShadowMetaIngress | undefined;
  participantAuthorization: ProductionParticipantAuthorization | undefined;
  host: ProductionTeamCoordinatorHost | undefined;
  recipientDirectory: ContactIdentityDirectory | undefined;
  followUpAutopilot: FollowUpAutopilot;
  ceoSettings: CeoExecutiveSettingsStore;
  capabilities: CapabilityEngine;
  mcpClientManager: McpClientManager;
  dataDirectoryUse: DataDirectoryUse;
}

/** Builds the shutdown routine and the lifecycle hooks that stop the agent in order. */
export function createAgentShutdown(deps: CreateAgentShutdownDeps) {
  const shutdown = async () => {
    deps.muteWatchdog.stop();
    const webhookDrainFinished = deps.stopWebhookDrain();
    void deps.stopChatwootDrain();
    if (deps.deliveryRetryTimer) clearInterval(deps.deliveryRetryTimer);
    clearInterval(deps.liveShareSweepTimer);
    clearInterval(deps.inboundRecoveryTimer);
    clearInterval(deps.heldDraftExpiryTimer);
    clearInterval(deps.broadcastFollowUpTimer);
    clearInterval(deps.statusTickTimer);
    deps.retentionScheduler.stop();
    await deps.reflectionWorker?.stopPeriodicSweep();
    deps.proactiveCoordinator.stop();
    if (deps.agendaTickTimer) clearInterval(deps.agendaTickTimer);
    deps.proactiveAbort?.abort();
    // WA-008: drain and retry outstanding learning-state writes before closing stores.
    await deps.dualMemoryManager.flushPendingWrites();
    // WA-007: stop intake first so late inbound work is durably deferred to
    // the job ledger, then drain within a deadline and report what is left.
    deps.burstAccumulator.stopIntake();
    const drainResult = await deps.burstAccumulator.drain({ deadlineMs: 10_000 });
    if (!drainResult.completed) {
      logEvent('warn', 'burst_drain_deadline_elapsed', { inFlight: drainResult.inFlightChats.length });
    }
    deps.sse.close();
    if (deps.transportMode === 'baileys') {
      await deps.whatsappClient?.disconnect(false);
      releasePairingLease(deps.accountBinding.registry, deps.accountBinding.account?.id);
    }
    await webhookDrainFinished;
    clearInterval(deps.attributionTimer);
    if (deps.conversionSyncTimer) clearInterval(deps.conversionSyncTimer);
    deps.attributionStore?.close();
    deps.memoryStore.close();
    deps.proactiveIntelligenceStore.close();
    deps.rsiLedger?.close();
    deps.shadowIngress?.close();
    deps.participantAuthorization?.close();
    deps.host?.close();
    deps.recipientDirectory?.close();
    deps.followUpAutopilot.stop();
    deps.ceoSettings.close();
    deps.capabilities.close();
    await deps.mcpClientManager.shutdown();
    deps.dataDirectoryUse.release();
  };

  const unregSchedulers = defaultLifecycle.register('schedulers', 'stop_ingestion', async () => {
    deps.muteWatchdog.stop();
    void deps.stopWebhookDrain();
    if (deps.deliveryRetryTimer) clearInterval(deps.deliveryRetryTimer);
    clearInterval(deps.heldDraftExpiryTimer);
    clearInterval(deps.broadcastFollowUpTimer);
    clearInterval(deps.statusTickTimer);
    deps.retentionScheduler.stop();
    await deps.reflectionWorker?.stopPeriodicSweep();
    deps.proactiveCoordinator.stop();
    if (deps.agendaTickTimer) clearInterval(deps.agendaTickTimer);
    deps.proactiveAbort?.abort();
  });
  const unregBurst = defaultLifecycle.register('burst_queue', 'drain_queues', async () => {
    clearInterval(deps.inboundRecoveryTimer);
    deps.burstAccumulator.stopIntake();
    const result = await deps.burstAccumulator.drain({ deadlineMs: 10_000 });
    if (!result.completed) {
      logEvent('warn', 'burst_drain_deadline_elapsed', { inFlight: result.inFlightChats.length });
    }
  });
  const unregTransport = defaultLifecycle.register('transport', 'disconnect_transport', async () => {
    deps.sse.close();
    if (deps.transportMode === 'baileys') {
      await deps.whatsappClient?.disconnect(false);
      releasePairingLease(deps.accountBinding.registry, deps.accountBinding.account?.id);
    }
  });
  const unregDatastores = defaultLifecycle.register('datastores', 'close_datastores', async () => {
    await deps.dualMemoryManager.flushPendingWrites();
    await deps.stopWebhookDrain();
    clearInterval(deps.attributionTimer);
    deps.attributionStore?.close();
    deps.memoryStore.close();
    deps.proactiveIntelligenceStore.close();
    deps.rsiLedger?.close();
    deps.shadowIngress?.close();
    deps.participantAuthorization?.close();
    deps.host?.close();
    deps.recipientDirectory?.close();
    deps.followUpAutopilot.stop();
    deps.ceoSettings.close();
    deps.capabilities.close();
    await deps.mcpClientManager.shutdown();
    deps.dataDirectoryUse.release();
  });
  return { shutdown, unregSchedulers, unregBurst, unregTransport, unregDatastores };
}
