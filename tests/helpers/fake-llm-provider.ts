import type { GeminiClient } from '../../src/ai/gemini-client';
import { GeminiProvider } from '../../src/ai/providers/gemini-provider';
import type { LlmProvider } from '../../src/ai/providers/llm-provider';

/**
 * #258 test migration shim: wraps a pre-#258 Gemini-shaped stub (a
 * `generateContent` function or object) in the real Gemini adapter, so
 * existing tests keep asserting the exact Gemini requests their stubs
 * receive while consumers now speak the neutral LlmProvider contract.
 * New tests should use `createFakeLlmProvider` from
 * `src/ai/providers/fake-provider` and assert neutral shapes directly.
 */
type GeminiStubObject = Pick<GeminiClient, 'generateContent'> & Partial<Pick<GeminiClient, 'setUnifiedModel'>>;

export type GeminiStub = GeminiClient['generateContent'] | GeminiStubObject;

export function llmProviderFromGeminiStub(stub: GeminiStub): LlmProvider {
  if (typeof stub === 'function') {
    return new GeminiProvider({ generateContent: stub, setUnifiedModel: () => {}, isConfigured: () => true }, {});
  }
  const setUnifiedModel = stub.setUnifiedModel;
  return new GeminiProvider({
    generateContent: stub.generateContent.bind(stub),
    setUnifiedModel: typeof setUnifiedModel === 'function' ? setUnifiedModel.bind(stub) : () => {},
    isConfigured: () => true,
  }, {});
}
