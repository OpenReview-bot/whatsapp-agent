import type { CapabilityEngine } from '../agent/capabilities-api';
import { llmKnownModelIds, userTextMessage, type LlmProvider } from '../ai/providers/llm-provider';
import type { MemoryStore } from '../domain/memory-store';
import type { ModeratorAgent } from '../ai/moderator-agent';
import type { SetupRoutesDeps, WhatsAppProbeState } from '../server/setup-routes';
import type { MetaCloudApi } from '../transport/meta-cloud-api';
import type { WhatsAppSocketClient } from '../transport/whatsapp-socket';

/**
 * #927: the live probes behind the setup checklist, read from the running services. Baileys reports
 * its own state; Meta Cloud counts as connected only when a phone health read answers now.
 */
export function setupRoutesDeps(input: {
  brandId: string;
  capabilities: CapabilityEngine;
  memoryStore: MemoryStore;
  moderatorAgent: ModeratorAgent;
  llmProvider: LlmProvider;
  metaClient: MetaCloudApi | undefined;
  whatsappClient: WhatsAppSocketClient | undefined;
}): SetupRoutesDeps {
  const { capabilities, memoryStore, moderatorAgent, llmProvider, metaClient, whatsappClient } = input;
  const whatsappState = async (): Promise<WhatsAppProbeState> => {
    if (metaClient) {
      try {
        await metaClient.fetchPhoneHealth();
        return 'connected';
      } catch {
        return 'disconnected';
      }
    }
    if (!whatsappClient) return 'disabled';
    const { state } = whatsappClient.getState();
    if (state === 'connected') return 'connected';
    if (state === 'connecting' || state === 'qr_ready' || state === 'pairing_code_ready') return 'connecting';
    return 'disconnected';
  };
  return {
    brandId: input.brandId,
    progress: capabilities.setupProgress,
    personaSaved: () => moderatorAgent.isPersonaConfigured(),
    whatsappState,
    freshInstall: () => !moderatorAgent.isPersonaConfigured() && memoryStore.listChats().length === 0,
    ai: {
      configured: () => llmProvider.isConfigured?.() ?? true,
      check: async (signal) => (await llmProvider.generate([userTextMessage('Reply with the word OK.')], { maxOutputTokens: 8, signal })).text.trim().length > 0,
    },
    model: () => ({
      configured: moderatorAgent.getPersona().model,
      supported: llmKnownModelIds(llmProvider.models),
      fallback: llmProvider.models.defaultModel,
    }),
  };
}
