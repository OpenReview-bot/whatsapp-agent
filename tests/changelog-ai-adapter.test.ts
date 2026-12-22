import { describe, expect, test } from 'bun:test';
import {
  createChangelogAiAdapter,
  createLlmChangelogAdapter,
} from '../src/changelog/intelligence';
import { createFakeLlmProvider } from '../src/ai/providers/fake-provider';
import { resolveGeminiProviderModels } from '../src/ai/providers/gemini-models';
import type { LlmGenerateOptions, LlmMessage } from '../src/ai/providers/llm-provider';

const models = resolveGeminiProviderModels({});
const suggestionJson = JSON.stringify({
  title: 'Faster replies',
  summary: 'Replies are faster.',
  why: 'Customers wait less.',
  whatChanged: ['Reply pipeline sped up'],
  impact: 'Less waiting.',
});

const enrichInput = {
  sanitizedTitle: 'feat: faster replies',
  sanitizedBody: 'Speeds the reply pipeline.',
  category: 'feature',
  area: 'messaging',
};

describe('changelog AI adapter (#258 slice 4)', () => {
  test('enriches through the LlmProvider seam with a structured JSON request', async () => {
    const calls: Array<{ messages: LlmMessage[]; options: LlmGenerateOptions }> = [];
    const provider = createFakeLlmProvider(async (messages, options) => {
      calls.push({ messages, options });
      return { text: suggestionJson, toolCalls: [], modelId: options.model };
    }, { id: 'gemini', models });
    const adapter = createLlmChangelogAdapter(provider);
    expect(adapter).not.toBeNull();
    expect(adapter?.modelId).toBe(`gemini:${models.defaultModel}`);
    const suggestion = await adapter?.enrich(enrichInput);
    expect(suggestion?.title).toBe('Faster replies');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.options.model).toBe(models.defaultModel);
    expect(calls[0]?.options.responseMimeType).toBe('application/json');
    expect(calls[0]?.options.responseSchema).toBeDefined();
    expect(calls[0]?.options.temperature).toBe(0.2);
    const prompt = calls[0]?.messages[0]?.parts[0];
    expect(prompt?.type).toBe('text');
    if (prompt?.type === 'text') {
      expect(prompt.text).toContain('<UNTRUSTED_PR_DATA>');
      expect(prompt.text).toContain('feat: faster replies');
    }
  });

  test('an unsafe or unparseable suggestion degrades to null (deterministic fallback)', async () => {
    const provider = createFakeLlmProvider(async () => ({ text: '{"title":1}', toolCalls: [] }), { models });
    const adapter = createLlmChangelogAdapter(provider);
    expect(await adapter?.enrich(enrichInput)).toBeNull();
    const broken = createFakeLlmProvider(async () => ({ text: 'not json', toolCalls: [] }), { models });
    expect(await createLlmChangelogAdapter(broken)?.enrich(enrichInput)).toBeNull();
  });

  test('a provider failure degrades to null instead of breaking the changelog build', async () => {
    const provider = createFakeLlmProvider(async () => { throw new Error('upstream down'); }, { models });
    const adapter = createLlmChangelogAdapter(provider);
    expect(await adapter?.enrich(enrichInput)).toBeNull();
  });

  test('CHANGELOG_AI_MODEL unknown to the provider refuses instead of silently switching models', () => {
    const provider = createFakeLlmProvider(async () => ({ text: suggestionJson, toolCalls: [] }), { id: 'claude', models });
    expect(createLlmChangelogAdapter(provider, { model: 'gemini-2.5-flash' })).toBeNull();
    const known = models.catalog[0]?.id ?? models.defaultModel;
    expect(createLlmChangelogAdapter(provider, { model: known })?.modelId).toBe(`claude:${known}`);
  });

  test('env factory: gemini without credentials stays deterministic (null)', () => {
    expect(createChangelogAiAdapter({})).toBeNull();
    expect(createChangelogAiAdapter({ LLM_PROVIDER: 'gemini' })).toBeNull();
  });

  test('env factory: gemini with an API key builds the seam adapter on the provider default model', () => {
    const adapter = createChangelogAiAdapter({ GEMINI_API_KEY: ['synthetic', 'key'].join('-') });
    expect(adapter?.modelId).toBe(`gemini:${models.defaultModel}`);
  });

  test('env factory: CHANGELOG_AI_MODEL must belong to the selected provider', () => {
    const key = ['synthetic', 'key'].join('-');
    expect(createChangelogAiAdapter({ GEMINI_API_KEY: key, CHANGELOG_AI_MODEL: 'claude-opus-9' })).toBeNull();
    const known = models.catalog[0]?.id ?? models.defaultModel;
    expect(createChangelogAiAdapter({ GEMINI_API_KEY: key, CHANGELOG_AI_MODEL: known })?.modelId).toBe(`gemini:${known}`);
  });

  test('env factory: invalid provider configuration degrades to deterministic, never throws', () => {
    expect(createChangelogAiAdapter({ LLM_PROVIDER: 'bogus' })).toBeNull();
    expect(createChangelogAiAdapter({ LLM_PROVIDER: 'claude' })).toBeNull();
  });
});
