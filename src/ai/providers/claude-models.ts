import {
  parseLlmModelChain,
  type LlmModelDescriptor,
  type LlmModelTier,
  type LlmProviderModels,
} from './llm-provider';

/**
 * #258 slice 3: configuration and model data for the Anthropic Claude
 * adapter (the Messages API).
 *
 * Configuration is fail-closed, mirroring the OpenAI-compatible adapter: a
 * model is always required, an API key is required off loopback (a loopback
 * base URL is a local proxy such as LiteLLM), plain http is accepted only
 * for loopback, and credentials never ride inside the URL. Error messages
 * name the variable to fix and never echo secret values.
 */

export interface ClaudeConfig {
  /** Normalized base URL (no trailing slash), e.g. `https://api.anthropic.com`. */
  baseUrl: string;
  /** Full Messages endpoint the adapter posts to. */
  endpoint: string;
  apiKey?: string;
  /** Anthropic API version header value, e.g. `2023-06-01`. */
  version: string;
  model: string;
  loopback: boolean;
  tierModels: Record<LlmModelTier, string>;
  fallbackModels: string[];
  envFallbackModels?: string;
  reflectionModel: string;
  foldModel: string;
}

type ProviderEnv = Record<string, string | undefined>;

const DEFAULT_BASE_URL = 'https://api.anthropic.com';
const DEFAULT_VERSION = '2023-06-01';

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return host === 'localhost' || host.endsWith('.localhost') || host === '127.0.0.1' || host === '::1';
}

export function resolveClaudeConfig(env: ProviderEnv = process.env): ClaudeConfig {
  const rawBase = env.ANTHROPIC_BASE_URL?.trim() || DEFAULT_BASE_URL;
  let url: URL;
  try {
    url = new URL(rawBase);
  } catch {
    throw new Error('ANTHROPIC_BASE_URL is not a valid URL.');
  }
  if (url.username || url.password) {
    throw new Error('ANTHROPIC_BASE_URL must not embed credentials; use ANTHROPIC_API_KEY instead.');
  }
  if (url.search || url.hash) {
    throw new Error('ANTHROPIC_BASE_URL must not contain a query string or fragment.');
  }
  const loopback = isLoopbackHost(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new Error('ANTHROPIC_BASE_URL must use https (plain http is allowed only for loopback local proxies).');
  }
  const model = env.ANTHROPIC_MODEL?.trim() || env.LLM_MODEL?.trim();
  if (!model) {
    throw new Error(
      'ANTHROPIC_MODEL is required when LLM_PROVIDER=claude ' +
      '(or set the provider-neutral LLM_MODEL).',
    );
  }
  const apiKey = env.ANTHROPIC_API_KEY?.trim() || undefined;
  if (!apiKey && !loopback) {
    throw new Error('ANTHROPIC_API_KEY is required for non-loopback Claude endpoints.');
  }
  const version = env.ANTHROPIC_VERSION?.trim() || DEFAULT_VERSION;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(version)) {
    throw new Error('ANTHROPIC_VERSION must be an Anthropic API version date (for example 2023-06-01).');
  }
  const path = url.pathname.replace(/\/+$/, '');
  const baseUrl = `${url.origin}${path}`;
  const endpoint = path.endsWith('/v1/messages')
    ? baseUrl
    : path.endsWith('/v1')
      ? `${baseUrl}/messages`
      : `${baseUrl}/v1/messages`;
  const tierModels: Record<LlmModelTier, string> = {
    trivial: env.ANTHROPIC_ROUTER_TRIVIAL_MODEL?.trim() || model,
    standard: env.ANTHROPIC_ROUTER_STANDARD_MODEL?.trim() || model,
    complex: env.ANTHROPIC_ROUTER_COMPLEX_MODEL?.trim() || model,
  };
  return {
    baseUrl,
    endpoint,
    apiKey,
    version,
    model,
    loopback,
    tierModels,
    fallbackModels: parseLlmModelChain(model, env.ANTHROPIC_FALLBACK_MODELS).slice(1),
    envFallbackModels: env.ANTHROPIC_FALLBACK_MODELS,
    reflectionModel: env.ANTHROPIC_REFLECTION_MODEL?.trim() || model,
    foldModel: env.ANTHROPIC_FOLD_MODEL?.trim() || '',
  };
}

function descriptor(id: string, recommendedRole: string): LlmModelDescriptor {
  return {
    id,
    name: id,
    generation: 0,
    tier: 'workhorse',
    description: 'Operator-configured Anthropic Claude model',
    recommendedRole,
  };
}

/**
 * The provider model bundle for Claude. As with the OpenAI-compatible
 * adapter there is no vendor catalog to hard-code — Anthropic retires model
 * ids on its own schedule — so the catalog is exactly the models the
 * operator configured, and the Settings picker only ever offers models this
 * deployment is configured to call.
 */
export function resolveClaudeProviderModels(config: ClaudeConfig): LlmProviderModels {
  const { model, tierModels } = config;
  const catalogIds = parseLlmModelChain(model, [
    tierModels.trivial,
    tierModels.standard,
    tierModels.complex,
    ...config.fallbackModels,
  ]);
  const roleFor = (id: string): string => {
    if (id === tierModels.complex && id !== model) return 'Complex routing tier';
    if (id === tierModels.trivial && id !== model) return 'Trivial routing tier';
    if (id === model) return 'Primary configured model';
    return 'Configured fallback model';
  };
  return {
    defaultModel: model,
    bypassModel: tierModels.trivial,
    tiers: tierModels,
    roles: {
      fastResponder: tierModels.trivial,
      multimodalSpecialist: model,
      balancedWorkhorse: tierModels.standard,
      deepReasoner: tierModels.complex,
    },
    catalog: catalogIds.map((id) => descriptor(id, roleFor(id))),
    purposes: {
      transcription: model,
      transcriptionFallback: model,
      reflection: config.reflectionModel,
      reflectionFallback: model,
      fold: config.foldModel,
      planner: model,
      groundedSearch: model,
      sales: model,
      proposal: model,
      voiceDesign: model,
      fablePatch: model,
    },
    patchModels: catalogIds,
    envFallbackModels: config.envFallbackModels,
    // Claude models serve a 200k-token context window; budget against that
    // conservative floor rather than any larger beta window.
    contextProfiles: {
      claude: {
        name: 'claude-200k',
        limitTokens: 200_000,
        targetContextBudget: 32_000,
        softPruneThresholdRatio: 0.45,
        strongPruneThresholdRatio: 0.75,
        minRecentMessages: 10,
        maxRecentMessages: 30,
      },
    },
  };
}

/** Fallback chain for this adapter: preferred, caller extras, configured fallbacks, default. */
export function resolveClaudeModelChain(
  config: ClaudeConfig,
  preferredModel?: string,
  ...fallbacks: Array<string | string[] | undefined>
): string[] {
  return parseLlmModelChain(
    preferredModel?.trim() || config.model,
    ...fallbacks,
    config.envFallbackModels,
    config.model,
  );
}

/** Extended-thinking level for a routing tier; every current Claude model supports it. */
export function claudeThinkingLevelFor(_model: string, tier: LlmModelTier): 'LOW' | 'MEDIUM' | 'HIGH' {
  switch (tier) {
    case 'trivial': return 'LOW';
    case 'complex': return 'HIGH';
    default: return 'MEDIUM';
  }
}
