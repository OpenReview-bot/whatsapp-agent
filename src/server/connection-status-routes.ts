/**
 * Status and connection routes, moved out of api.ts (#270) with no behavior change: the outbound
 * number health with pause and resume (#257, #719), the dashboard status, the runtime capability
 * list, and connect and disconnect.
 */
import type { ApiDependencies } from './api';
import type { DashboardAuth } from './dashboard-auth';
import type { registerRuntimeHealthRoutes } from './runtime-health-routes';
import type { Hono } from 'hono';
import type { SendIntentService } from '../domain/send-intent-service';
import { campaignReplyRatesFor } from '../domain/broadcast-store';
import {
  BAILEYS_ACCOUNT_KEY,
  metaAccountKey,
  OutboundGate,
  outboundPolicyFromPersona,
  type OutboundMetaTierInput,
} from '../domain/outbound-budget';
import type { WhatsAppVerificationService } from '../domain/whatsapp-verification';
import { releasePairingLease, takePairingLease } from '../accounts/pairing-gate';
import { registerOwnerLimitsRoutes } from './owner-limits-routes';
import { describeErrorDetail, logEvent } from '../observability/safe-log';
import { resolveFlowsAvailability } from './meta-flow-routes';

/** What the status and connection routes read from createApiServer. */
export interface ConnectionStatusRoutesContext {
  /** The send-intent service if one exists yet, without building it. */
  currentDelivery: () => SendIntentService | undefined;
  /** The send-intent service, built on first use. */
  getDelivery: () => SendIntentService;
  /** The service when Meta interactive prompts can be sent, otherwise undefined. */
  interactiveDelivery: () => SendIntentService | undefined;
  /** The service when native polls can be sent, otherwise undefined. */
  pollDelivery: () => SendIntentService | undefined;
  /** The service when Meta WhatsApp Flows can be sent, otherwise undefined. */
  flowDelivery?: () => SendIntentService | undefined;
  flowsEnabled?: () => boolean;
  isVerifiedDashboardOwner: DashboardAuth;
  metaHealthPayload: RuntimeHealthReaders['metaHealthPayload'];
  metaTierInput: RuntimeHealthReaders['metaTierInput'];
  transportHealthFacts: RuntimeHealthReaders['transportHealthFacts'];
  verification: WhatsAppVerificationService;
}

type RuntimeHealthReaders = ReturnType<typeof registerRuntimeHealthRoutes>;

/** Registers the outbound health, status, capability and connect routes; returns the account reader the MCP routes share. */
export function registerConnectionStatusRoutes(app: Hono, deps: ApiDependencies, context: ConnectionStatusRoutesContext) {
  const { currentDelivery, getDelivery, interactiveDelivery, isVerifiedDashboardOwner, metaHealthPayload, metaTierInput, pollDelivery, flowDelivery, flowsEnabled, transportHealthFacts, verification } = context;
  // Status & Connection
  // #257: number-health read model + operator pause/resume. The live gate
  // on the send service is authoritative; the fallback gate reads the same
  // durable store so status stays truthful in profiles without one wired.
  const outboundGateFor = (): OutboundGate => currentDelivery()?.outboundGateRef() ?? new OutboundGate({
    store: deps.memoryStore.getOutboundBudgetStore(),
    policy: () => outboundPolicyFromPersona(deps.moderatorAgent.getPersona()),
    hasPriorInbound: (chatId) => deps.memoryStore.getMessages(chatId, 100).some((message) => !message.isFromMe),
    campaignReplyRates: campaignReplyRatesFor(deps.memoryStore.getBroadcastStore()),
  });

  const outboundAccount = (): { accountKey: string; metaTier?: OutboundMetaTierInput } =>
    deps.transportMode === 'meta-cloud' && deps.metaPhoneNumberId
      ? { accountKey: metaAccountKey(deps.metaPhoneNumberId), metaTier: metaTierInput() }
      : { accountKey: BAILEYS_ACCOUNT_KEY };
  const outboundHealth = () => {
    const account = outboundAccount();
    return outboundGateFor().health(account.accountKey, undefined, account.metaTier);
  };

  // #948: one read-only place for the limits in force, built from the same gate health the
  // status route serves so the two can never disagree.
  registerOwnerLimitsRoutes(app, deps, { outboundHealth });

  app.get('/api/outbound/health', (c) => {
    return c.json({ outbound: outboundHealth() });
  });

  app.post('/api/outbound/pause', (c) => {
    const gate = outboundGateFor();
    gate.pause(BAILEYS_ACCOUNT_KEY, 'manual', 'owner');
    return c.json({ outbound: gate.health(BAILEYS_ACCOUNT_KEY) });
  });

  app.post('/api/outbound/resume', (c) => {
    const gate = outboundGateFor();
    gate.resume(BAILEYS_ACCOUNT_KEY, 'owner');
    void getDelivery().dispatchDue().catch((error) => logEvent('warn', 'outbound_resume_dispatch_failed', { error: describeErrorDetail(error) }));
    return c.json({ outbound: gate.health(BAILEYS_ACCOUNT_KEY) });
  });

  app.get('/api/status', async (c) => {
    const metaPhoneHealth = isVerifiedDashboardOwner(c) ? await metaHealthPayload() : undefined;
    // #451: the dashboard status carries the same mute facts readiness
    // reports, so "connected but silent" is visible where the owner looks.
    const { evaluation, stuck, recycleAttemptsInWindow, alertActive, egressProxy } = transportHealthFacts(Date.now());
    const transportHealth = {
      mute: evaluation.mute,
      capability: evaluation.capability,
      episodeAgeMs: evaluation.episodeAgeMs,
      unackedCount: evaluation.unackedCount,
      transportFailureCount: evaluation.transportFailureCount,
      lastConfirmationAt: evaluation.lastConfirmationAt,
      stuckConnecting: stuck.stuck,
      recycleAttemptsInWindow,
      alertActive,
      // #494: the dashboard shows proxied egress where the owner looks;
      // the endpoint is credential-free (scheme://host:port).
      egressProxy,
    };
    // #453: webhook alert counts ride the status the owner already polls,
    // so a tripped breaker is visible before any SSE event arrives.
    const webhookAlerts = deps.memoryStore.getCrmStore().webhookAlertSummary();
    // #297: the status surface carries the draft-outcome tally so calibration
    // progress is visible where the owner already looks.
    const draftOutcomes = deps.memoryStore.getDraftOutcomeSummary();
    if (!deps.whatsappClient) {
      return c.json({
        state: 'disabled',
        demo: deps.demoMode === true,
        transportMode: deps.transportMode ?? 'baileys',
        metaCloudConfigured: deps.transportMode === 'meta-cloud',
        reason: 'Baileys transport is not enabled in this runtime profile',
        transportHealth,
        webhookAlerts,
        draftOutcomes,
        outbound: outboundHealth(),
        ...(deps.llmProvider ? { llmProvider: deps.llmProvider } : {}),
        ...(metaPhoneHealth !== undefined ? { metaPhoneHealth } : {})
      });
    }
    const state = deps.whatsappClient.getState();
    const pendingDrafts = deps.memoryStore.getPendingDrafts();
    return c.json({
      ...state,
      demo: deps.demoMode === true,
      transportMode: deps.transportMode ?? 'baileys',
      metaCloudConfigured: deps.transportMode === 'meta-cloud',
      pendingDraftsCount: pendingDrafts.length,
      draftOutcomes,
      inboundArchive: deps.memoryStore.getWebhookArchive().summary(Date.now()),
      inboundJobs: { failed: deps.memoryStore.getInboundJobLedger().failedCount() },
      transportHealth,
      webhookAlerts,
      // #257: number health (budget remaining, warm-up day, pause state)
      // rides the dashboard status the owner already watches.
      outbound: outboundHealth(),
      // #493: verification cache health where the owner already looks.
      verification: verification.stats(),
      ...(deps.llmProvider ? { llmProvider: deps.llmProvider } : {}),
      ...(metaPhoneHealth !== undefined ? { metaPhoneHealth } : {})
    });
  });

  // A transport's wire support does not grant permission to send from the dashboard.
  app.get('/api/runtime/capabilities', (c) => {
    const capability = 'owner:interactive-send';
    const enabled = isVerifiedDashboardOwner(c) && interactiveDelivery() !== undefined;
    // #497: poll sending is owner-gated the same way, on the Baileys transport.
    const pollCapability = 'owner:poll-send';
    const pollEnabled = isVerifiedDashboardOwner(c) && pollDelivery() !== undefined;
    const locationContactCapability = 'owner:location-contact-send';
    const locationContactEnabled = isVerifiedDashboardOwner(c) && currentDelivery()?.locationContactAvailable === true;
    const liveLocationCapability = 'owner:live-location-send';
    const liveLocationEnabled = isVerifiedDashboardOwner(c) && deps.liveShares?.available === true;
    const flowCapability = 'owner:flow-send';
    const flowAvailability = resolveFlowsAvailability({
      transportMode: deps.transportMode,
      enabled: flowsEnabled?.() ?? false,
      hasDelivery: flowDelivery?.() !== undefined,
    });
    const flowEnabled = isVerifiedDashboardOwner(c) && flowAvailability.available;
    c.header('Cache-Control', 'private, no-store');
    return c.json({
      profile: deps.runtimeProfile ?? 'FULL',
      capabilities: [
        ...(deps.capabilityMatrix ?? []).filter((row) => row.capability !== capability && row.capability !== pollCapability && row.capability !== locationContactCapability && row.capability !== liveLocationCapability && row.capability !== flowCapability),
        { capability, enabled, reason: enabled ? 'configured owner delivery' : 'requires verified owner and configured Meta delivery' },
        { capability: pollCapability, enabled: pollEnabled, reason: pollEnabled ? 'configured owner delivery' : 'requires verified owner and the Baileys transport (Meta Cloud has no poll message type)' },
        { capability: locationContactCapability, enabled: locationContactEnabled, reason: locationContactEnabled ? 'configured owner delivery' : 'requires verified owner and a configured location/contact transport' },
        { capability: liveLocationCapability, enabled: liveLocationEnabled, reason: liveLocationEnabled ? 'configured owner delivery' : 'requires verified owner and a Baileys live-location transport' },
        { capability: flowCapability, enabled: flowEnabled, reason: flowEnabled ? 'configured owner delivery' : (flowAvailability.unavailableReason ?? 'requires verified owner') }
      ]
    });
  });

  app.post('/api/connect', async (c) => {
    if (deps.transportMode === 'meta-cloud') {
      return c.json({ error: 'Baileys pairing is disabled in Meta Cloud transport mode' }, 409);
    }
    const body = await c.req.json().catch(() => ({}));
    const phone = body.pairingPhoneNumber ? String(body.pairingPhoneNumber) : undefined;
    const refresh = Boolean(body.refresh);
    if (!deps.whatsappClient) {
      return c.json({ error: 'Baileys pairing is not enabled in this runtime profile' }, 503);
    }
    // #218: a registered account pairs under its own lease; a second pair for it is refused.
    const lease = takePairingLease(deps.accountRegistry, deps.accountId);
    if (!lease.ok) return c.json({ error: lease.error }, 409);
    const client = deps.whatsappClient;
    // start() records a setup failure as state 'failed' and resolves; free the lease then.
    void (async () => {
      try {
        await client.start(phone, { refresh });
        if (client.getState().state === 'failed') releasePairingLease(deps.accountRegistry, deps.accountId);
      } catch {
        releasePairingLease(deps.accountRegistry, deps.accountId);
      }
    })();
    return c.json({ status: 'initiated', phone, refresh });
  });

  app.post('/api/disconnect', async (c) => {
    if (deps.transportMode === 'meta-cloud') {
      return c.json({ error: 'Baileys disconnect is disabled in Meta Cloud transport mode' }, 409);
    }
    const body = await c.req.json().catch(() => ({}));
    if (!deps.whatsappClient) {
      return c.json({ error: 'Baileys disconnect is not enabled in this runtime profile' }, 503);
    }
    // #218: a registered account's disconnect keeps its credentials and data unless asked to clear
    // them; deleting the account is the registry's separate two-phase step. Unbound runtimes keep
    // today's default.
    const clearSession = deps.accountId ? body.clearSession === true : body.clearSession !== false;
    await deps.whatsappClient.disconnect(clearSession);
    releasePairingLease(deps.accountRegistry, deps.accountId);
    return c.json({ status: 'disconnected' });
  });
  return { outboundAccount };
}
