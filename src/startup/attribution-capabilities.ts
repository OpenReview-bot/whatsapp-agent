import { createCapabilities } from '../agent/capabilities-api';
import type { SalesFollowUpContactResolver } from '../sales/follow-up-routing';
import type { ProactiveEngagementScheduler } from '../agent/proactive-scheduler';
import type { TtsProvider } from '../ai/providers/speech';
import type { MemoryStore } from '../domain/memory-store';
import { ContactIdentityDirectory } from '../identity/contact-directory';
import { existsSync } from 'node:fs';
import { describeError, logEvent } from '../observability/safe-log';
import { AttributionStore, createConversionSenderRouter, createOptOutSuppressionChecker, effectiveWindows, flushConversions, googleSenderFromEnv, metaSenderFromEnv, platformWindowsFromEnv, syncConversions } from '../attribution';
import { dataFilePath } from '../persistence/sqlite/data-files';
import type { FableWhatsAppAgentOptions } from '../startup/agent-options';
import type { LlmProvider } from '../ai/providers/llm-provider';

/** Values wireAttributionAndCapabilities reads from createFableWhatsAppAgent. */
export interface WireAttributionAndCapabilitiesDeps {
  transportMode: 'baileys' | 'meta-cloud';
  dataDir: string;
  proactiveScheduler: ProactiveEngagementScheduler | undefined;
  brandId: string | undefined;
  options: FableWhatsAppAgentOptions;
  meteredProvider: (agentId: "moderator" | "capabilities" | "reflection" | "flywheel_judge" | "team" | "broadcast") => LlmProvider;
  memoryStore: MemoryStore;
  voiceSynthesizer: TtsProvider | undefined;
}

/** Builds the contact directory, attribution capture, the capability engine and conversion sync. */
export function wireAttributionAndCapabilities(deps: WireAttributionAndCapabilitiesDeps) {
  const { transportMode, dataDir, brandId, options, meteredProvider, memoryStore, voiceSynthesizer } = deps;
  const recipientDirectory = transportMode === 'meta-cloud'
    ? new ContactIdentityDirectory({
      dbPath: dataFilePath('contactIdentity', dataDir)
    })
    : undefined;
  const directoryContactId = (directoryBrandId: string, jid: string): string | undefined => {
    try {
      const alias = recipientDirectory?.resolve({ brandId: directoryBrandId, jid });
      return alias?.kind === 'direct' ? alias.contactId : undefined;
    } catch {
      return undefined;
    }
  };
  // Sales follow-ups are only recorded where the proactive scheduler can deliver them.
  const resolveFollowUpContact: SalesFollowUpContactResolver = (salesBrandId, chatId) => {
    if (!deps.proactiveScheduler || !recipientDirectory || salesBrandId !== brandId) return { unavailable: 'proactive_delivery_off' };
    const contactId = directoryContactId(salesBrandId, chatId);
    return contactId ? { contactId } : { unavailable: 'unknown_contact' };
  };
  const attributionPath = dataFilePath('attribution', dataDir);
  const captureAttribution = transportMode === 'meta-cloud' && Boolean(brandId) &&
    (options.metaAttributionBrandId ?? process.env.WA_META_ATTRIBUTION_BRAND_ID) === brandId;
  // #463 slice b: funnel capture is transport-independent — a Google click that
  // lands on /lp/* reaches the chat over Baileys as often as over Meta Cloud.
  // The brand opts in once; the Meta brand id doubles as the funnel opt-in
  // unless WA_FUNNEL_ATTRIBUTION_BRAND_ID names the brand explicitly.
  const funnelCaptureBrandId = brandId &&
    (options.funnelAttributionBrandId ?? process.env.WA_FUNNEL_ATTRIBUTION_BRAND_ID ??
      options.metaAttributionBrandId ?? process.env.WA_META_ATTRIBUTION_BRAND_ID) === brandId
    ? brandId : undefined;
  const attributionStore = captureAttribution || funnelCaptureBrandId ||
    (attributionPath !== ':memory:' && existsSync(attributionPath))
    ? new AttributionStore({ dbPath: attributionPath }) : undefined;
  const pruneAttribution = () => {
    try { attributionStore?.pruneExpired(); }
    catch { logEvent('warn', 'attribution_retention_failed'); }
  };
  pruneAttribution();
  const attributionTimer = attributionStore ? setInterval(pruneAttribution, 6 * 60 * 60_000) : undefined;
  attributionTimer?.unref();
  const capabilities = createCapabilities(dataDir, options.capabilityModel ?? meteredProvider('capabilities'), {
    resolveFollowUpContact,
    directoryContactId,
    // #294: off unless the owner turns it on; the reading is recomputed from stored messages.
    customerStateFloor: options.salesCustomerStateFloor ?? process.env.AGENT_SALES_CUSTOMER_STATE_FLOOR === '1',
    customerTurns: (chatId, beforeTimestamp) => memoryStore.getMessages(chatId, 20, beforeTimestamp - 1)
      .filter((m) => !m.isFromMe && m.text.trim().length > 0)
      .map((m) => ({ id: m.id, text: m.text, at: m.timestamp })),
    // #497: the polls.results tool reads the durable poll store.
    pollResults: (chatId, pollMessageId) => memoryStore.getPollStore().getResults(chatId, pollMessageId),
    pollList: (chatId, limit) => memoryStore.getPollStore().listPolls(chatId, limit),
    tts: voiceSynthesizer,
    // #944: cancellation asks raise an owner notice in the notice center.
    notices: memoryStore.getNoticeStore()
  });
  // #463: keep the conversion ledger current for the brand this runtime captures attribution
  // for, then deliver what is due. Each platform's sender exists only when the owner's
  // ad-account values are configured; the router defers a platform without one (or one the
  // owner disabled in settings) instead of killing its conversions, and a repeat sync cannot
  // enqueue one twice. The owner's settings are read per tick, so a rules change in the
  // dashboard takes effect on the next sync without a restart.
  const metaConversionSender = metaSenderFromEnv(process.env);
  const googleConversionSender = googleSenderFromEnv(process.env);
  const conversionSender = createConversionSenderRouter({
    meta: metaConversionSender,
    google: googleConversionSender,
    isEnabled: (platform) => !attributionStore || !brandId
      || attributionStore.getAttributionSettings(brandId).sendersEnabled[platform],
  });
  // #463: a conversion never leaves for a contact who opted out, and never on a click older
  // than its platform window. The verdict reads the two opt-out records that already exist -
  // broadcast opt-outs by chat, follow-up opt-outs by brand and contact (asked under both the
  // chat id and its directory contact id) - and a record that cannot answer defers the send
  // instead of clearing it.
  const conversionSuppression = createOptOutSuppressionChecker({
    isBroadcastOptedOut: (chatId) => memoryStore.getBroadcastStore().isOptedOut(chatId),
    isFollowUpOptedOut: (optOutBrandId, contactId) => capabilities.followups.isOptedOut(optOutBrandId, contactId),
    resolveContactId: directoryContactId,
  });
  const conversionWindows = platformWindowsFromEnv(process.env);
  const conversionSyncTimer = attributionStore && brandId
    ? setInterval(() => {
        void (async () => {
          const settings = attributionStore.getAttributionSettings(brandId);
          const windows = effectiveWindows(settings, conversionWindows);
          try {
            syncConversions(attributionStore, capabilities.salesPipeline.listPipeline(brandId, 500), settings.stageEvents, {
              suppression: conversionSuppression,
              windows,
            });
          } catch (error) {
            logEvent('warn', 'attribution_conversion_sync_failed', { error: describeError(error) });
            return;
          }
          try {
            const flushed = await flushConversions(attributionStore, conversionSender, Date.now(), 25, {
              suppression: conversionSuppression,
              windows,
            });
            if (flushed.sent || flushed.failed || flushed.dead || flushed.suppressed || flushed.expired || flushed.deferred) {
              logEvent('info', 'attribution_conversions_flushed', { ...flushed });
            }
          } catch (error) {
            logEvent('warn', 'attribution_conversion_flush_failed', { error: describeError(error) });
          }
        })();
      }, 15 * 60_000)
    : undefined;
  conversionSyncTimer?.unref();
  return { capabilities, attributionStore, recipientDirectory, captureAttribution, funnelCaptureBrandId, conversionSuppression, metaConversionSender, googleConversionSender, attributionTimer, conversionSyncTimer };
}
