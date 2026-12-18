import type { LlmContextProfile, LlmModelDescriptor, LlmModelTier, LlmProviderModels } from './llm-provider';

/**
 * Gemini model catalog and selection logic, behind the adapter boundary
 * (#258). These constants and rules moved here from `model-router.ts`,
 * `model-fallback.ts` and `model-orchestrator.ts` unchanged; the router,
 * orchestrator and fallback engine now resolve models through the provider
 * bundle built here, so a later adapter supplies its own catalog instead.
 */

export const GEMINI_4_MODELS = [
  'gemini-4-carbon',
  'gemini-4-argon',
  'gemini-4-hydrogen',
  'gemini-4-neon',
  'gemini-4-flash',
  'gemini-4-pro'
] as const;

export type Gemini4ModelName = typeof GEMINI_4_MODELS[number];

export const SUPPORTED_GEMINI_MODELS: readonly LlmModelDescriptor[] = [
  {
    id: 'gemini-4-carbon',
    name: 'Gemini 4 Carbon',
    generation: 4,
    tier: 'flagship',
    description: 'Flagship frontier model for deep reasoning, multi-step logic, complex architectures, and advanced problem-solving.',
    recommendedRole: 'Deep reasoning, dispute resolution, architecture, advanced math & logic',
    defaultThinkingLevel: 'HIGH'
  },
  {
    id: 'gemini-4-argon',
    name: 'Gemini 4 Argon',
    generation: 4,
    tier: 'frontier',
    description: 'Balanced frontier workhorse for software engineering, long-document context, and complex conversation moderation.',
    recommendedRole: 'Primary agent persona, complex inquiries, long conversation context',
    defaultThinkingLevel: 'MEDIUM'
  },
  {
    id: 'gemini-4-hydrogen',
    name: 'Gemini 4 Hydrogen',
    generation: 4,
    tier: 'workhorse',
    description: 'High-speed execution model built for rapid agentic workflows, low latency, and efficient high-frequency turns.',
    recommendedRole: 'Fast agent turns, standard inquiries, high-throughput routing',
    defaultThinkingLevel: 'LOW'
  },
  {
    id: 'gemini-4-neon',
    name: 'Gemini 4 Neon',
    generation: 4,
    tier: 'multimodal',
    description: 'Low-latency multimodal execution engine designed for high-performance vision, document, and audio workflows.',
    recommendedRole: 'Multimodal analysis, audio transcription, image inspection'
  },
  {
    id: 'gemini-4-flash',
    name: 'Gemini 4 Flash',
    generation: 4,
    tier: 'workhorse',
    description: 'Optimized high-speed execution tier for fast everyday interactions.',
    recommendedRole: 'General fast execution'
  },
  {
    id: 'gemini-4-pro',
    name: 'Gemini 4 Pro',
    generation: 4,
    tier: 'frontier',
    description: 'Advanced pro tier for enterprise reasoning and complex conversational workflows.',
    recommendedRole: 'Enterprise reasoning & compliance'
  },
  {
    id: 'gemini-3.8-flash',
    name: 'Gemini 3.8 Flash',
    generation: 3,
    tier: 'legacy',
    description: 'Fast standard model from previous generation.',
    recommendedRole: 'Legacy fallback & high-speed backup'
  },
  {
    id: 'gemini-3.1-pro',
    name: 'Gemini 3.1 Pro',
    generation: 3,
    tier: 'legacy',
    description: 'Capable reasoning model from previous generation.',
    recommendedRole: 'Legacy reasoning backup'
  }
];

export function isGemini4Model(model: string): boolean {
  return model.startsWith('gemini-4') || (GEMINI_4_MODELS as readonly string[]).includes(model);
}

export const GEMINI_DEFAULT_MODEL = 'gemini-4-argon';
export const GEMINI_BYPASS_MODEL = 'gemini-3.8-flash';

type ModelEnv = Record<string, string | undefined>;

/** Router tier models; `GEMINI_ROUTER_*_MODEL` overrides keep their pre-#258 meaning. */
export function resolveGeminiTierModels(env: ModelEnv): Record<LlmModelTier, string> {
  return {
    trivial: env.GEMINI_ROUTER_TRIVIAL_MODEL || 'gemini-3.8-flash',
    standard: env.GEMINI_ROUTER_STANDARD_MODEL || 'gemini-3.8-flash',
    complex: env.GEMINI_ROUTER_COMPLEX_MODEL || 'gemini-4-argon',
  };
}

export const DEFAULT_GEMINI_FALLBACK_CHAIN: readonly string[] = [
  'gemini-3.8-flash',
  'gemini-3.1-pro',
  'gemini-4-argon'
];

export const GEMINI_4_FALLBACK_CHAIN: readonly string[] = [
  'gemini-3.8-flash',
  'gemini-2.5-flash',
  'gemini-4-argon',
  'gemini-4-hydrogen',
  'gemini-4-carbon',
  'gemini-4-neon',
  'gemini-3.1-pro'
];

function parseModelChain(primary: string, ...fallbacks: Array<string | string[] | undefined>): string[] {
  const all: string[] = [primary];
  for (const item of fallbacks) {
    if (!item) continue;
    if (Array.isArray(item)) {
      all.push(...item);
    } else {
      all.push(...item.split(','));
    }
  }
  return [...new Set(all.map((m) => m.trim()).filter((m) => m.length > 0))];
}

/**
 * Resolves a model fallback chain starting with the dynamically preferred model,
 * followed by standard resilient Gemini models without duplicate entries.
 * Callers that honored `GEMINI_FALLBACK_MODELS` before #258 pass
 * `models.envFallbackModels` in the same position they passed the env value.
 */
export function resolveGeminiModelChain(
  preferredModel?: string,
  ...fallbacks: Array<string | string[] | undefined>
): string[] {
  const primary = preferredModel?.trim() || DEFAULT_GEMINI_FALLBACK_CHAIN[0] || 'gemini-2.5-flash';
  const defaultChain = primary.startsWith('gemini-4') && primary !== 'gemini-4-argon'
    ? [...GEMINI_4_FALLBACK_CHAIN]
    : [...DEFAULT_GEMINI_FALLBACK_CHAIN];
  return parseModelChain(primary, ...fallbacks, defaultChain);
}

/** Pre-#258 `mapThinkingLevel` from the model orchestrator, unchanged. */
export function geminiThinkingLevelFor(model: string, tier: LlmModelTier): 'LOW' | 'MEDIUM' | 'HIGH' | undefined {
  if (!isGemini4Model(model)) return undefined;
  if (model === 'gemini-4-neon' || model === 'gemini-4-flash') return undefined;
  if (tier === 'complex' || model === 'gemini-4-carbon') return 'HIGH';
  if (tier === 'trivial' || model === 'gemini-4-hydrogen') return 'LOW';
  return 'MEDIUM';
}

/** Context-window budgeting profiles per Gemini model (moved from domain/dynamic-context-window). */
export const GEMINI_CONTEXT_PROFILES: Readonly<Record<string, LlmContextProfile>> = {
  'gemini-4-hydrogen': {
    name: 'gemini-4-hydrogen',
    limitTokens: 1_048_576,
    targetContextBudget: 16_000,
    softPruneThresholdRatio: 0.45,
    strongPruneThresholdRatio: 0.75,
    minRecentMessages: 10,
    maxRecentMessages: 20
  },
  'gemini-4-argon': {
    name: 'gemini-4-argon',
    limitTokens: 1_048_576,
    targetContextBudget: 32_000,
    softPruneThresholdRatio: 0.45,
    strongPruneThresholdRatio: 0.75,
    minRecentMessages: 10,
    maxRecentMessages: 30
  },
  'gemini-4-carbon': {
    name: 'gemini-4-carbon',
    limitTokens: 1_048_576,
    targetContextBudget: 64_000,
    softPruneThresholdRatio: 0.50,
    strongPruneThresholdRatio: 0.80,
    minRecentMessages: 15,
    maxRecentMessages: 50
  },
  'gemini-3.8-flash': {
    name: 'gemini-3.8-flash',
    limitTokens: 1_048_576,
    targetContextBudget: 32_000,
    softPruneThresholdRatio: 0.45,
    strongPruneThresholdRatio: 0.75,
    minRecentMessages: 10,
    maxRecentMessages: 30
  },
  'gemini-1.5-pro': {
    name: 'gemini-1.5-pro',
    limitTokens: 2_097_152,
    targetContextBudget: 64_000,
    softPruneThresholdRatio: 0.50,
    strongPruneThresholdRatio: 0.80,
    minRecentMessages: 15,
    maxRecentMessages: 50
  }
};

const GEMINI_PATCH_MODELS: readonly string[] = [
  'gemini-4-argon',
  'gemini-4-neon',
  'gemini-3.8-flash-lite',
  'gemini-3.8-flash',
];

/** The provider model bundle for Gemini; purpose slots keep their pre-#258 env overrides and defaults. */
export function resolveGeminiProviderModels(env: ModelEnv): LlmProviderModels {
  const tiers = resolveGeminiTierModels(env);
  const transcription = env.GEMINI_TRANSCRIBE_MODEL || 'gemini-3.8-flash';
  return {
    defaultModel: GEMINI_DEFAULT_MODEL,
    bypassModel: GEMINI_BYPASS_MODEL,
    tiers,
    roles: {
      fastResponder: 'gemini-4-hydrogen',
      multimodalSpecialist: 'gemini-4-neon',
      balancedWorkhorse: 'gemini-4-argon',
      deepReasoner: 'gemini-4-carbon',
    },
    catalog: SUPPORTED_GEMINI_MODELS,
    purposes: {
      transcription,
      transcriptionFallback: transcription === 'gemini-3.8-flash' ? 'gemini-3.1-flash-lite' : 'gemini-3.8-flash',
      reflection: env.GEMINI_REFLECTION_MODEL || 'gemini-4-argon',
      reflectionFallback: 'gemini-3.1-pro',
      fold: env.GEMINI_FOLD_MODEL?.trim() || '',
      planner: 'gemini-3.8-flash',
      groundedSearch: 'gemini-3.8-flash',
      sales: 'gemini-3.8-flash',
      proposal: 'gemini-3.8-flash',
      voiceDesign: 'gemini-4-argon',
      fablePatch: 'gemini-4-argon',
    },
    patchModels: GEMINI_PATCH_MODELS,
    envFallbackModels: env.GEMINI_FALLBACK_MODELS,
    contextProfiles: GEMINI_CONTEXT_PROFILES,
  };
}
