import {
  assertLlmCapabilities,
  type LlmCapabilities,
  type LlmGenerateOptions,
  type LlmGenerateResult,
  type LlmMessage,
  type LlmModelTier,
  type LlmProvider,
  type LlmProviderModels,
} from './llm-provider';
import { geminiThinkingLevelFor, resolveGeminiModelChain, resolveGeminiProviderModels } from './gemini-models';

/**
 * #258: an in-process LlmProvider double for the conformance suite, the
 * evaluation lab and tests. It enforces the same capability gate as a real
 * adapter, so a call site that would fail against a capability-limited
 * provider fails here too. Its model bundle mirrors Gemini's so routing and
 * fallback behavior in tests match production defaults.
 */
export function createFakeLlmProvider(
  handler: (messages: LlmMessage[], options: LlmGenerateOptions) => Promise<LlmGenerateResult>,
  overrides: { id?: string; capabilities?: LlmCapabilities; models?: LlmProviderModels } = {},
): LlmProvider {
  const id = overrides.id ?? 'fake';
  const capabilities: LlmCapabilities = overrides.capabilities ?? {
    toolCalling: true,
    jsonSchema: true,
    multimodal: true,
    groundedSearch: true,
    thinking: true,
    audioTranscription: true,
    draftGeneration: true,
  };
  const models = overrides.models ?? resolveGeminiProviderModels({});
  return {
    id,
    capabilities,
    models,
    async generate(messages, options = {}) {
      assertLlmCapabilities(id, capabilities, messages, options);
      if (options.signal?.aborted) throw new DOMException('aborted', 'AbortError');
      const result = await handler(messages, options);
      return { ...result, toolCalls: result.toolCalls ?? [] };
    },
    fallbackChainFor(preferredModel, ...extraFallbacks) {
      return resolveGeminiModelChain(preferredModel, ...extraFallbacks);
    },
    thinkingLevelFor(model: string, tier: LlmModelTier) {
      return geminiThinkingLevelFor(model, tier);
    },
    setUnifiedModel() {
      // A scripted double has no wire model to pin; the resolver is accepted and ignored.
    },
  };
}
