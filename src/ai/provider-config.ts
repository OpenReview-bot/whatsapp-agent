import { GeminiClient } from './gemini-client';
import type { LlmProvider } from './providers/llm-provider';
import { GeminiProvider as GeminiLlmProvider } from './providers/gemini-provider';
import { OpenAiCompatibleProvider } from './providers/openai-compatible-provider';
import {
  resolveOpenAiCompatibleConfig,
  type OpenAiCompatibleConfig,
} from './providers/openai-compatible-models';
import { ClaudeProvider } from './providers/claude-provider';
import {
  resolveClaudeConfig,
  type ClaudeConfig,
} from './providers/claude-models';

/**
 * #258: the provider seam's composition point.
 *
 * `LLM_PROVIDER` selects which `LlmProvider` adapter the runtime talks to:
 * `gemini` (the default), `openai-compatible` (chat-completions endpoints,
 * configured through `OPENAI_COMPATIBLE_*`), or `claude` (the Anthropic
 * Messages API, configured through `ANTHROPIC_*`). An unknown value — or a
 * selection with incomplete configuration — fails closed at boot with a
 * teaching error instead of silently falling back. Every composition root —
 * server, CLI (including `doctor`) and MCP — builds its provider through
 * `createLlmProvider` so they can never disagree (FL-059).
 *
 * The Gemini adapter's credential mode stays separately configurable through
 * `GEMINI_PROVIDER` below: `vertex` authenticates only through gcloud/ADC,
 * `api_key` only through GEMINI_API_KEY (the Docker contract), and `auto`
 * tries gcloud first and falls back to the key.
 */
export type LlmProviderId = 'gemini' | 'openai-compatible' | 'claude';

const LLM_PROVIDER_IDS: readonly LlmProviderId[] = ['gemini', 'openai-compatible', 'claude'];

function isLlmProviderId(value: string): value is LlmProviderId {
  return (LLM_PROVIDER_IDS as readonly string[]).includes(value);
}

export interface LlmProviderConfig {
  providerId: LlmProviderId;
  /** Resolved endpoint configuration when `providerId` is `openai-compatible`. */
  openaiCompatible?: OpenAiCompatibleConfig;
  /** Resolved endpoint configuration when `providerId` is `claude`. */
  claude?: ClaudeConfig;
}

type ProviderEnv = Record<string, string | undefined>;

export function resolveLlmProviderConfig(env: ProviderEnv = process.env): LlmProviderConfig {
  const raw = env.LLM_PROVIDER?.trim().toLowerCase() || 'gemini';
  if (!isLlmProviderId(raw)) {
    throw new Error(
      `LLM_PROVIDER must be one of ${LLM_PROVIDER_IDS.join(', ')} (got "${env.LLM_PROVIDER}"). ` +
      'Unset LLM_PROVIDER to keep the Gemini default.',
    );
  }
  if (raw === 'openai-compatible') {
    return { providerId: raw, openaiCompatible: resolveOpenAiCompatibleConfig(env) };
  }
  if (raw === 'claude') {
    return { providerId: raw, claude: resolveClaudeConfig(env) };
  }
  return { providerId: raw };
}

/**
 * Model credential modes. `vertex` authenticates only through gcloud/ADC,
 * `api_key` only through GEMINI_API_KEY (the Docker contract), and `auto`
 * tries gcloud first and falls back to the key.
 */
export type GeminiProvider = 'vertex' | 'api_key' | 'auto';

const PROVIDERS: readonly GeminiProvider[] = ['vertex', 'api_key', 'auto'];

export interface GeminiProviderConfig {
  provider: GeminiProvider;
}

function isGeminiProvider(value: string): value is GeminiProvider {
  return (PROVIDERS as readonly string[]).includes(value);
}

/**
 * Single source of truth for which model credential the runtime uses, shared by
 * the server, the CLI (including `doctor`) and the MCP entry point so they can never disagree.
 * An unset GEMINI_PROVIDER keeps the documented local default (`vertex`).
 */
export function resolveGeminiProviderConfig(env: ProviderEnv = process.env): GeminiProviderConfig {
  const raw = env.GEMINI_PROVIDER?.trim().toLowerCase() || 'vertex';
  if (!isGeminiProvider(raw)) {
    throw new Error(`GEMINI_PROVIDER must be one of ${PROVIDERS.join(', ')} (got "${env.GEMINI_PROVIDER}").`);
  }
  const provider = raw;
  if (provider === 'api_key' && !env.GEMINI_API_KEY?.trim()) {
    throw new Error('GEMINI_PROVIDER=api_key requires GEMINI_API_KEY to be set.');
  }
  return { provider };
}

export function createGeminiClient(env: ProviderEnv = process.env): GeminiClient {
  const { provider } = resolveGeminiProviderConfig(env);
  return new GeminiClient({ provider, apiKey: env.GEMINI_API_KEY?.trim() || undefined });
}

/** Builds the configured `LlmProvider`; the only construction path composition roots use. */
export function createLlmProvider(env: ProviderEnv = process.env): LlmProvider {
  const config = resolveLlmProviderConfig(env);
  switch (config.providerId) {
    case 'gemini':
      return new GeminiLlmProvider(createGeminiClient(env), env);
    case 'openai-compatible':
      if (!config.openaiCompatible) throw new Error('OpenAI-compatible configuration did not resolve.');
      return new OpenAiCompatibleProvider(config.openaiCompatible);
    case 'claude':
      if (!config.claude) throw new Error('Claude configuration did not resolve.');
      return new ClaudeProvider(config.claude);
    default:
      throw new Error('Unsupported LLM_PROVIDER.');
  }
}
