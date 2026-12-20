import {
  parseLlmModelChain,
  type LlmModelDescriptor,
  type LlmModelTier,
  type LlmProviderModels,
} from './llm-provider';

/**
 * #258 slice 2: configuration and model data for the OpenAI-compatible
 * adapter (ChatGPT, DeepSeek, Kimi, OpenRouter, local servers — anything
 * speaking the chat-completions contract).
 *
 * Configuration is fail-closed: a base URL and a model are always required,
 * an API key is required off loopback, plain http is accepted only for
 * loopback local servers, and credentials never ride inside the URL. Error
 * messages name the variable to fix and never echo secret values.
 */

export interface OpenAiCompatibleConfig {
  /** Normalized base URL (no trailing slash), e.g. `https://api.deepseek.com/v1`. */
  baseUrl: string;
  /** Full chat-completions endpoint the adapter posts to. */
  endpoint: string;
  apiKey?: string;
  model: string;
  loopback: boolean;
  tierModels: Record<LlmModelTier, string>;
  fallbackModels: string[];
  envFallbackModels?: string;
  reflectionModel: string;
  foldModel: string;
}

type ProviderEnv = Record<string, string | undefined>;

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return host === 'localhost' || host.endsWith('.localhost') || host === '127.0.0.1' || host === '::1';
}

export function resolveOpenAiCompatibleConfig(env: ProviderEnv = process.env): OpenAiCompatibleConfig {
  const rawBase = env.OPENAI_COMPATIBLE_BASE_URL?.trim();
  if (!rawBase) {
    throw new Error(
      'OPENAI_COMPATIBLE_BASE_URL is required when LLM_PROVIDER=openai-compatible ' +
      '(for example https://api.deepseek.com/v1, or http://127.0.0.1:11434/v1 for a local server).',
    );
  }
  let url: URL;
  try {
    url = new URL(rawBase);
  } catch {
    throw new Error('OPENAI_COMPATIBLE_BASE_URL is not a valid URL.');
  }
  if (url.username || url.password) {
    throw new Error('OPENAI_COMPATIBLE_BASE_URL must not embed credentials; use OPENAI_COMPATIBLE_API_KEY instead.');
  }
  if (url.search || url.hash) {
    throw new Error('OPENAI_COMPATIBLE_BASE_URL must not contain a query string or fragment.');
  }
  const loopback = isLoopbackHost(url.hostname);
  if (url.protocol === 'http:' && !loopback) {
    throw new Error('OPENAI_COMPATIBLE_BASE_URL must use https (plain http is allowed only for loopback local servers).');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('OPENAI_COMPATIBLE_BASE_URL must use https (plain http is allowed only for loopback local servers).');
  }
  const model = env.OPENAI_COMPATIBLE_MODEL?.trim() || env.LLM_MODEL?.trim();
  if (!model) {
    throw new Error(
      'OPENAI_COMPATIBLE_MODEL is required when LLM_PROVIDER=openai-compatible ' +
      '(or set the provider-neutral LLM_MODEL).',
    );
  }
  const apiKey = env.OPENAI_COMPATIBLE_API_KEY?.trim() || undefined;
  if (!apiKey && !loopback) {
    throw new Error('OPENAI_COMPATIBLE_API_KEY is required for non-loopback OpenAI-compatible endpoints.');
  }
  const path = url.pathname.replace(/\/+$/, '');
  const baseUrl = `${url.origin}${path}`;
  const endpoint = path.endsWith('/chat/completions') ? baseUrl : `${baseUrl}/chat/completions`;
  const tierModels: Record<LlmModelTier, string> = {
    trivial: env.OPENAI_COMPATIBLE_ROUTER_TRIVIAL_MODEL?.trim() || model,
    standard: env.OPENAI_COMPATIBLE_ROUTER_STANDARD_MODEL?.trim() || model,
    complex: env.OPENAI_COMPATIBLE_ROUTER_COMPLEX_MODEL?.trim() || model,
  };
  return {
    baseUrl,
    endpoint,
    apiKey,
    model,
    loopback,
    tierModels,
    fallbackModels: parseLlmModelChain(model, env.OPENAI_COMPATIBLE_FALLBACK_MODELS).slice(1),
    envFallbackModels: env.OPENAI_COMPATIBLE_FALLBACK_MODELS,
    reflectionModel: env.OPENAI_COMPATIBLE_REFLECTION_MODEL?.trim() || model,
    foldModel: env.OPENAI_COMPATIBLE_FOLD_MODEL?.trim() || '',
  };
}

function descriptor(id: string, recommendedRole: string): LlmModelDescriptor {
  return {
    id,
    name: id,
    generation: 0,
    tier: 'workhorse',
    description: 'Operator-configured OpenAI-compatible model',
    recommendedRole,
  };
}

/**
 * The provider model bundle for OpenAI-compatible endpoints. There is no
 * vendor catalog to hard-code: the catalog is exactly the models the
 * operator configured, so the Settings picker only ever offers models this
 * endpoint is configured to serve.
 */
export function resolveOpenAiCompatibleProviderModels(config: OpenAiCompatibleConfig): LlmProviderModels {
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
    // No vendor context profiles to claim: dynamic-context-window applies its
    // provider-neutral fallback profile until an operator profile exists.
    contextProfiles: {},
  };
}

/** Fallback chain for this adapter: preferred, caller extras, configured fallbacks, default. */
export function resolveOpenAiCompatibleModelChain(
  config: OpenAiCompatibleConfig,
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
