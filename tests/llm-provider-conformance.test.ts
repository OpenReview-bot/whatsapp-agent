import { describe, expect, it } from 'bun:test';
import {
  classifyLlmError,
  LlmCapabilityError,
  toolCallTurn,
  userTextMessage,
  type LlmGenerateOptions,
  type LlmGenerateResult,
  type LlmMessage,
} from '../src/ai/providers/llm-provider';
import { GeminiProvider } from '../src/ai/providers/gemini-provider';
import { createFakeLlmProvider } from '../src/ai/providers/fake-provider';
import { OpenAiCompatibleProvider, type OpenAiTransport } from '../src/ai/providers/openai-compatible-provider';
import { resolveOpenAiCompatibleConfig } from '../src/ai/providers/openai-compatible-models';
import { ClaudeProvider, type ClaudeTransport } from '../src/ai/providers/claude-provider';
import { resolveClaudeConfig } from '../src/ai/providers/claude-models';
import type { ChatContent, GeminiGenerateOptions } from '../src/ai/gemini-client';
import { executeWithModelFallback, isFallbackEligibleError, resolveModelChain } from '../src/ai/model-fallback';
import { parseModeratorDecision } from '../src/ai/moderator-decision';
import { isRecord } from '../src/ai/response-validation';
import { AiUsageLedger } from '../src/ai/usage-ledger';

/**
 * #258 slice 1 conformance suite: every LlmProvider adapter must pass these
 * cases. They assert the neutral contract (messages, tool calls, usage, error
 * taxonomy), never an adapter's wire shapes; the Gemini goldens at the bottom
 * pin the one adapter's translation so the Gemini path stays byte-identical.
 */

interface GeminiCall {
  contents: ChatContent[];
  options: GeminiGenerateOptions;
}

type GeminiResult = {
  text: string;
  groundingMetadata?: { groundingChunks?: Array<{ web?: { uri?: string; title?: string } }> };
  functionCalls?: Array<{ name: string; args: Record<string, unknown>; thoughtSignature?: string }>;
  usage?: { promptTokens?: number; candidatesTokens?: number };
};

const unifiedCarbonResolver = () => 'gemini-4-carbon';

function scriptedGeminiProvider(handler: (call: GeminiCall, index: number) => Promise<GeminiResult> | GeminiResult) {
  const calls: GeminiCall[] = [];
  const unifiedResolvers: Array<() => string | undefined> = [];
  const client = {
    generateContent: async (contents: ChatContent[], options: GeminiGenerateOptions = {}) => {
      const call = { contents, options };
      calls.push(call);
      return handler(call, calls.length - 1);
    },
    setUnifiedModel: (resolver: () => string | undefined) => { unifiedResolvers.push(resolver); },
    isConfigured: () => true,
  };
  const provider = new GeminiProvider(client, {});
  return { provider, calls, unifiedResolvers };
}

function scriptedFakeProvider(handler: (messages: LlmMessage[], options: LlmGenerateOptions, index: number) => Promise<LlmGenerateResult> | LlmGenerateResult) {
  const calls: Array<{ messages: LlmMessage[]; options: LlmGenerateOptions }> = [];
  const provider = createFakeLlmProvider(async (messages, options) => {
    calls.push({ messages, options });
    return handler(messages, options, calls.length - 1);
  });
  return { provider, calls };
}

/** The neutral-result shape every adapter must return; a Gemini-shaped stub fails it. */
function expectNeutralResult(result: LlmGenerateResult): void {
  expect(typeof result.text).toBe('string');
  expect(Array.isArray(result.toolCalls)).toBe(true);
  for (const call of result.toolCalls) {
    expect(typeof call.name).toBe('string');
    expect(typeof call.args).toBe('object');
  }
  expect('functionCalls' in result).toBe(false);
  expect('groundingMetadata' in result).toBe(false);
}

async function expectCapabilityRejection(promise: Promise<unknown>): Promise<void> {
  let caught: unknown;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(LlmCapabilityError);
}

const EGYPTIAN = 'أهلاً بيك يا فندم، إزيك؟ تحب أجهزلك الطلب دلوقتي؟';
const GULF = 'حياك الله، كيف أقدر أخدمك اليوم؟ تبغى أجهز لك الطلب الحين؟';

describe('LlmProvider conformance: text and dialect round-trip (#258)', () => {
  it('returns Egyptian Arabic text unchanged through the Gemini adapter', async () => {
    const { provider } = scriptedGeminiProvider(() => ({ text: EGYPTIAN }));
    const result = await provider.generate([userTextMessage('السلام عليكم')]);
    expectNeutralResult(result);
    expect(result.text).toBe(EGYPTIAN);
    expect(result.toolCalls).toEqual([]);
  });

  it('returns Gulf Arabic text unchanged through a fake provider', async () => {
    const { provider } = scriptedFakeProvider(() => ({ text: GULF, toolCalls: [] }));
    const result = await provider.generate([userTextMessage('هلا والله')]);
    expectNeutralResult(result);
    expect(result.text).toBe(GULF);
  });

  it('proves the suite tests neutrality: a Gemini-shaped stub fails the neutral shape', async () => {
    const { provider } = scriptedFakeProvider(() => {
      const result: LlmGenerateResult = { text: 'ok', toolCalls: [] };
      Object.defineProperty(result, 'functionCalls', {
        value: [{ name: 'x', args: {} }],
        enumerable: true,
      });
      return result;
    });
    const result = await provider.generate([userTextMessage('hi')]);
    expect(() => expectNeutralResult(result)).toThrow();
  });
});

describe('LlmProvider conformance: tool-call round-trip (#258)', () => {
  it('round-trips a tool call and its result losslessly (Gemini adapter)', async () => {
    const { provider, calls } = scriptedGeminiProvider((_call, index) => index === 0
      ? { text: '', functionCalls: [{ name: 'lookup_order', args: { id: '42' }, thoughtSignature: 'sig-1' }] }
      : { text: 'طلبك وصل يا فندم' });
    const tools = [{ name: 'lookup_order', description: 'Look up an order', parameters: { type: 'object', properties: { id: { type: 'string' } } } }];
    const first = await provider.generate([userTextMessage('فين طلبي؟')], { tools });
    expectNeutralResult(first);
    expect(first.toolCalls).toEqual([{ name: 'lookup_order', args: { id: '42' }, providerSignature: 'sig-1' }]);

    const history: LlmMessage[] = [
      userTextMessage('فين طلبي؟'),
      toolCallTurn(first.toolCalls),
      { role: 'user', parts: [{ type: 'toolResult', name: 'lookup_order', result: { status: 'confirmed', output: 'shipped' } }] },
    ];
    const second = await provider.generate(history, { tools });
    expect(second.text).toBe('طلبك وصل يا فندم');

    // Golden: the model turn echoes the thought signature on the functionCall
    // part, and the tool result returns as a functionResponse user turn.
    expect(calls[1]?.contents).toEqual([
      { role: 'user', parts: [{ text: 'فين طلبي؟' }] },
      { role: 'model', parts: [{ functionCall: { name: 'lookup_order', args: { id: '42' } }, thoughtSignature: 'sig-1' }] },
      { role: 'user', parts: [{ functionResponse: { name: 'lookup_order', response: { status: 'confirmed', output: 'shipped' } } }] },
    ]);
    expect(calls[0]?.options.functionDeclarations).toEqual(tools);
  });

  it('round-trips a tool call through the fake provider with neutral shapes only', async () => {
    const { provider, calls } = scriptedFakeProvider((_messages, _options, index) => index === 0
      ? { text: '', toolCalls: [{ name: 'lookup_order', args: { id: '7' } }] }
      : { text: 'done' , toolCalls: [] });
    const first = await provider.generate([userTextMessage('status?')], { tools: [{ name: 'lookup_order', description: 'd' }] });
    expect(first.toolCalls).toEqual([{ name: 'lookup_order', args: { id: '7' } }]);
    await provider.generate([
      userTextMessage('status?'),
      toolCallTurn(first.toolCalls),
      { role: 'user', parts: [{ type: 'toolResult', name: 'lookup_order', result: 'ok' }] },
    ]);
    expect(calls[1]?.messages[1]).toEqual({ role: 'assistant', parts: [{ type: 'toolCall', name: 'lookup_order', args: { id: '7' } }] });
    expect(calls[1]?.messages[2]).toEqual({ role: 'user', parts: [{ type: 'toolResult', name: 'lookup_order', result: 'ok' }] });
  });
});

describe('LlmProvider conformance: structured output and the decision contract (#258)', () => {
  it('passes responseSchema through and the reply parses through parseModeratorDecision unchanged', async () => {
    const decision = JSON.stringify({ action: 'reply', intent: 'greeting', replyText: EGYPTIAN, reasoning: 'warm', confidence: 0.9 });
    const { provider, calls } = scriptedGeminiProvider(() => ({ text: decision }));
    const schema = { type: 'OBJECT', properties: { action: { type: 'STRING' } } };
    const result = await provider.generate([userTextMessage('hi')], { responseMimeType: 'application/json', responseSchema: schema });
    expect(calls[0]?.options.responseSchema).toEqual(schema);
    expect(calls[0]?.options.responseMimeType).toBe('application/json');
    const parsed = parseModeratorDecision(result.text);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.value.replyText).toBe(EGYPTIAN);
  });
});

describe('LlmProvider conformance: multimodal and grounded search (#258)', () => {
  it('carries a media part to Gemini inlineData byte-identically', async () => {
    const { provider, calls } = scriptedGeminiProvider(() => ({ text: 'transcribed' }));
    await provider.generate([{
      role: 'user',
      parts: [
        { type: 'media', mimeType: 'audio/ogg; codecs=opus', data: 'QUJD' },
        { type: 'text', text: 'فرغ الصوت' },
      ],
    }], { responseMimeType: 'application/json' });
    expect(calls[0]?.contents).toEqual([{
      role: 'user',
      parts: [{ inlineData: { mimeType: 'audio/ogg; codecs=opus', data: 'QUJD' } }, { text: 'فرغ الصوت' }],
    }]);
  });

  it('maps grounded search to googleSearch and returns neutral citations', async () => {
    const { provider, calls } = scriptedGeminiProvider(() => ({
      text: 'grounded answer',
      groundingMetadata: { groundingChunks: [{ web: { uri: 'https://example.com/a', title: 'A' } }, { web: { uri: 'https://example.com/b' } }] },
    }));
    const result = await provider.generate([userTextMessage('latest news?')], { groundedSearch: true });
    expect(calls[0]?.options.googleSearch).toBe(true);
    expect(result.grounding?.citations).toEqual([
      { uri: 'https://example.com/a', title: 'A' },
      { uri: 'https://example.com/b' },
    ]);
  });

  it('refuses grounded search with a typed capability error when the provider lacks it', async () => {
    const provider = createFakeLlmProvider(async () => ({ text: 'ungrounded', toolCalls: [] }), {
      capabilities: { toolCalling: true, jsonSchema: true, multimodal: true, groundedSearch: false, thinking: true, audioTranscription: true, draftGeneration: true },
    });
    await expectCapabilityRejection(provider.generate([userTextMessage('latest?')], { groundedSearch: true }));
  });

  it('refuses tools, schema, thinking and media the provider does not support', async () => {
    const provider = createFakeLlmProvider(async () => ({ text: 'x', toolCalls: [] }), {
      capabilities: { toolCalling: false, jsonSchema: false, multimodal: false, groundedSearch: false, thinking: false, audioTranscription: false, draftGeneration: false },
    });
    await expectCapabilityRejection(provider.generate([userTextMessage('x')], { tools: [{ name: 't', description: 'd' }] }));
    await expectCapabilityRejection(provider.generate([userTextMessage('x')], { responseSchema: { type: 'OBJECT' } }));
    await expectCapabilityRejection(provider.generate([userTextMessage('x')], { thinking: { level: 'HIGH' } }));
    await expectCapabilityRejection(provider.generate([{ role: 'user', parts: [{ type: 'media', mimeType: 'image/png', data: 'AA' }] }]));
  });
});

describe('LlmProvider conformance: abort, usage and error taxonomy (#258)', () => {
  it('propagates caller cancellation and classifies it as aborted', async () => {
    const { provider, calls } = scriptedGeminiProvider((call) => {
      if (call.options.signal?.aborted) throw new DOMException('aborted', 'AbortError');
      return { text: 'late' };
    });
    const controller = new AbortController();
    controller.abort();
    let caught: unknown;
    try {
      await provider.generate([userTextMessage('x')], { signal: controller.signal, deadlineMs: 5000 });
    } catch (err) { caught = err; }
    expect(calls[0]?.options.signal).toBe(controller.signal);
    expect(calls[0]?.options.deadlineMs).toBe(5000);
    expect(classifyLlmError(caught)).toBe('aborted');
  });

  it('keeps usage accounting at parity across adapters and the ledger', async () => {
    const gemini = scriptedGeminiProvider(() => ({ text: 'ok', usage: { promptTokens: 11, candidatesTokens: 7 } }));
    const fake = scriptedFakeProvider(() => ({ text: 'ok', toolCalls: [], usage: { promptTokens: 11, candidatesTokens: 7 } }));
    const g = await gemini.provider.generate([userTextMessage('x')]);
    const f = await fake.provider.generate([userTextMessage('x')]);
    expect(g.usage).toEqual({ promptTokens: 11, candidatesTokens: 7 });
    expect(f.usage).toEqual({ promptTokens: 11, candidatesTokens: 7 });

    const ledger = new AiUsageLedger();
    const viaProvider = ledger.record({ accountId: 'a', provider: gemini.provider.id, model: 'gemini-3.8-flash', promptTokens: 11, completionTokens: 7 });
    const legacy = ledger.record({ accountId: 'a', provider: 'gemini', model: 'gemini-3.8-flash', promptTokens: 11, completionTokens: 7 });
    expect(viaProvider.provider).toBe('gemini');
    expect(viaProvider.costMicroUsd).toBe(legacy.costMicroUsd);
  });

  it('maps auth failures to auth and never switches models on 401/403', async () => {
    for (const status of [401, 403]) {
      const authError = Object.assign(new Error(`Gemini API Error (${status}): denied`), { status });
      const { provider } = scriptedGeminiProvider(() => { throw authError; });
      let invocations = 0;
      let caught: unknown;
      try {
        await executeWithModelFallback(
          provider.fallbackChainFor('gemini-4-argon'),
          async (model) => { invocations++; return provider.generate([userTextMessage('x')], { model }); },
          { provider: provider.id },
        );
      } catch (err) {
        caught = err;
      }
      expect(caught).toBe(authError);
      expect(invocations).toBe(1);
      expect(classifyLlmError(authError)).toBe('auth');
      expect(isFallbackEligibleError(authError)).toBe(false);
    }
  });

  it('maps transient failures to transient and preserves model-switch retry semantics', async () => {
    const { provider } = scriptedGeminiProvider((_call, index) => {
      if (index === 0) throw Object.assign(new Error('Gemini API Error (429): quota'), { status: 429 });
      return { text: 'recovered' };
    });
    const chain = provider.fallbackChainFor('gemini-4-argon');
    const outcome = await executeWithModelFallback(
      chain,
      (model) => provider.generate([userTextMessage('x')], { model }),
      { provider: provider.id },
    );
    expect(outcome.result.text).toBe('recovered');
    expect(outcome.attempts).toBe(2);
    expect(outcome.activeModel).toBe(chain[1] ?? '');
    expect(classifyLlmError(Object.assign(new Error('x'), { status: 429 }))).toBe('transient');
    expect(classifyLlmError(Object.assign(new Error('x'), { status: 503 }))).toBe('transient');
    expect(classifyLlmError(Object.assign(new Error('model not found'), { status: 404 }))).toBe('model_not_found');
    expect(isFallbackEligibleError(Object.assign(new Error('x'), { status: 429 }))).toBe(true);
  });
});

describe('Gemini adapter goldens: the Gemini path is byte-identical (#258)', () => {
  it('translates a moderator-style call to the exact Gemini options', async () => {
    const { provider, calls } = scriptedGeminiProvider(() => ({ text: '{}' }));
    await provider.generate([userTextMessage('prompt')], {
      model: 'gemini-4-argon',
      temperature: 0.7,
      systemInstruction: 'sys',
      responseMimeType: 'application/json',
      thinking: { level: 'HIGH' },
    });
    expect(calls[0]?.options).toEqual({
      model: 'gemini-4-argon',
      temperature: 0.7,
      systemInstruction: 'sys',
      responseMimeType: 'application/json',
      thinkingConfig: { thinkingLevel: 'HIGH' },
    });
    expect(calls[0]?.contents).toEqual([{ role: 'user', parts: [{ text: 'prompt' }] }]);
  });

  it('keeps model selection, fallback chains and thinking levels identical to the pre-#258 logic', () => {
    const { provider } = scriptedGeminiProvider(() => ({ text: 'ok' }));
    expect(provider.id).toBe('gemini');
    expect(provider.capabilities).toEqual({ toolCalling: true, jsonSchema: true, multimodal: true, groundedSearch: true, thinking: true, audioTranscription: true, draftGeneration: true });
    expect(provider.models.tiers).toEqual({ trivial: 'gemini-3.8-flash', standard: 'gemini-3.8-flash', complex: 'gemini-4-argon' });
    expect(provider.models.defaultModel).toBe('gemini-4-argon');
    expect(provider.models.bypassModel).toBe('gemini-3.8-flash');
    for (const preferred of ['gemini-4-carbon', 'gemini-4-argon', 'gemini-3.8-flash', 'gemini-4-neon']) {
      expect(provider.fallbackChainFor(preferred)).toEqual(resolveModelChain(preferred, undefined));
    }
    expect(provider.fallbackChainFor('gemini-4-argon', 'gemini-3.1-pro')).toEqual(resolveModelChain('gemini-4-argon', 'gemini-3.1-pro', undefined));
    // Pre-#258 mapThinkingLevel matrix.
    expect(provider.thinkingLevelFor('gemini-3.8-flash', 'complex')).toBeUndefined();
    expect(provider.thinkingLevelFor('gemini-4-neon', 'standard')).toBeUndefined();
    expect(provider.thinkingLevelFor('gemini-4-flash', 'trivial')).toBeUndefined();
    expect(provider.thinkingLevelFor('gemini-4-carbon', 'standard')).toBe('HIGH');
    expect(provider.thinkingLevelFor('gemini-4-argon', 'complex')).toBe('HIGH');
    expect(provider.thinkingLevelFor('gemini-4-hydrogen', 'standard')).toBe('LOW');
    expect(provider.thinkingLevelFor('gemini-4-argon', 'trivial')).toBe('LOW');
    expect(provider.thinkingLevelFor('gemini-4-argon', 'standard')).toBe('MEDIUM');
  });

  it('delegates the unified Settings model to the wrapped client', () => {
    const { provider, unifiedResolvers } = scriptedGeminiProvider(() => ({ text: 'ok' }));
    provider.setUnifiedModel(unifiedCarbonResolver);
    expect(unifiedResolvers).toEqual([unifiedCarbonResolver]);
  });

  it('sanitizes MCP tool schemas exactly as the pre-#258 adapter did', () => {
    const { provider } = scriptedGeminiProvider(() => ({ text: 'ok' }));
    expect(provider.sanitizeToolParameters?.({
      type: 'object',
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      additionalProperties: false,
      properties: { when: { type: ['string', 'null'], default: 'x' } },
    })).toEqual({
      type: 'object',
      properties: { when: { type: 'string', nullable: true } },
    });
  });
});

/**
 * #258 slice 2: the same neutral conformance cases against the
 * OpenAI-compatible adapter over a fake transport. Wire goldens for this
 * adapter live in openai-compatible-provider.test.ts; here only the neutral
 * contract is asserted, exactly as for Gemini above.
 */
const compatKey = ['fixture', 'compat', 'key'].join('-');

/** A transport that only settles when the caller's signal aborts. */
const hangingOpenAiTransport: OpenAiTransport = (_url, init) => new Promise((_resolve, reject) => {
  init.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new DOMException('aborted', 'AbortError')));
});

function scriptedOpenAiProvider(
  handler: (body: Record<string, unknown>, index: number) => Promise<Response> | Response,
) {
  const bodies: Array<Record<string, unknown>> = [];
  const transport: OpenAiTransport = async (_url, init) => {
    const parsed: unknown = JSON.parse(typeof init.body === 'string' ? init.body : '{}');
    if (!isRecord(parsed)) throw new Error('transport body was not a JSON object');
    bodies.push(parsed);
    return handler(parsed, bodies.length - 1);
  };
  const provider = new OpenAiCompatibleProvider(resolveOpenAiCompatibleConfig({
    OPENAI_COMPATIBLE_BASE_URL: 'https://compat.example.com/v1',
    OPENAI_COMPATIBLE_API_KEY: compatKey,
    OPENAI_COMPATIBLE_MODEL: 'compat-main',
    OPENAI_COMPATIBLE_FALLBACK_MODELS: 'compat-backup',
  }), transport);
  return { provider, bodies };
}

function compatChat(message: Record<string, unknown>, usage?: { prompt_tokens: number; completion_tokens: number }): Response {
  return new Response(JSON.stringify({
    choices: [{ index: 0, message, finish_reason: 'stop' }],
    ...(usage ? { usage } : {}),
  }), { status: 200, headers: { 'content-type': 'application/json' } });
}

describe('LlmProvider conformance: OpenAI-compatible adapter (#258 slice 2)', () => {
  it('returns Egyptian and Gulf Arabic text unchanged', async () => {
    const egyptian = scriptedOpenAiProvider(() => compatChat({ role: 'assistant', content: EGYPTIAN }));
    const first = await egyptian.provider.generate([userTextMessage('السلام عليكم')]);
    expectNeutralResult(first);
    expect(first.text).toBe(EGYPTIAN);
    const gulf = scriptedOpenAiProvider(() => compatChat({ role: 'assistant', content: GULF }));
    const second = await gulf.provider.generate([userTextMessage('هلا والله')]);
    expectNeutralResult(second);
    expect(second.text).toBe(GULF);
  });

  it('round-trips a tool call and its result losslessly', async () => {
    const { provider, bodies } = scriptedOpenAiProvider((_body, index) => index === 0
      ? compatChat({ role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup_order', arguments: '{"id":"42"}' } }] })
      : compatChat({ role: 'assistant', content: 'طلبك وصل يا فندم' }));
    const tools = [{ name: 'lookup_order', description: 'Look up an order', parameters: { type: 'object', properties: { id: { type: 'string' } } } }];
    const first = await provider.generate([userTextMessage('فين طلبي؟')], { tools });
    expectNeutralResult(first);
    expect(first.toolCalls).toEqual([{ name: 'lookup_order', args: { id: '42' }, providerSignature: 'call_1' }]);
    const second = await provider.generate([
      userTextMessage('فين طلبي؟'),
      toolCallTurn(first.toolCalls),
      { role: 'user', parts: [{ type: 'toolResult', name: 'lookup_order', result: { status: 'confirmed' } }] },
    ], { tools });
    expect(second.text).toBe('طلبك وصل يا فندم');
    expect(bodies[1]?.messages).toEqual([
      { role: 'user', content: 'فين طلبي؟' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup_order', arguments: '{"id":"42"}' } }] },
      { role: 'tool', tool_call_id: 'call_1', content: '{"status":"confirmed"}' },
    ]);
  });

  it('passes schema-constrained output through parseModeratorDecision unchanged', async () => {
    const decision = JSON.stringify({ action: 'reply', intent: 'greeting', replyText: GULF, reasoning: 'warm', confidence: 0.9 });
    const { provider } = scriptedOpenAiProvider(() => compatChat({ role: 'assistant', content: decision }));
    const result = await provider.generate([userTextMessage('هلا')], {
      responseMimeType: 'application/json',
      responseSchema: { type: 'OBJECT', properties: { action: { type: 'STRING' } } },
    });
    const parsed = parseModeratorDecision(result.text);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.value.replyText).toBe(GULF);
  });

  it('refuses grounded search with a typed capability error and never answers ungrounded', async () => {
    const { provider, bodies } = scriptedOpenAiProvider(() => compatChat({ role: 'assistant', content: 'ungrounded' }));
    await expectCapabilityRejection(provider.generate([userTextMessage('latest?')], { groundedSearch: true }));
    expect(bodies).toHaveLength(0);
  });

  it('keeps usage accounting at parity and records its provider id in the ledger', async () => {
    const { provider } = scriptedOpenAiProvider(() => compatChat({ role: 'assistant', content: 'ok' }, { prompt_tokens: 11, completion_tokens: 7 }));
    const result = await provider.generate([userTextMessage('x')]);
    expect(result.usage).toEqual({ promptTokens: 11, candidatesTokens: 7 });
    const ledger = new AiUsageLedger();
    const recorded = ledger.record({ accountId: 'a', provider: provider.id, model: 'compat-main', promptTokens: 11, completionTokens: 7 });
    expect(recorded.provider).toBe('openai-compatible');
  });

  it('maps auth failures to auth with no model switch, and transient failures to a switch', async () => {
    const auth = scriptedOpenAiProvider(() => new Response(JSON.stringify({ error: { message: 'invalid api key' } }), { status: 401 }));
    let invocations = 0;
    let caught: unknown;
    try {
      await executeWithModelFallback(
        auth.provider.fallbackChainFor('compat-main'),
        async (model) => { invocations++; return auth.provider.generate([userTextMessage('x')], { model }); },
        { provider: auth.provider.id },
      );
    } catch (err) { caught = err; }
    expect(invocations).toBe(1);
    expect(classifyLlmError(caught)).toBe('auth');

    const transient = scriptedOpenAiProvider((_body, index) => index === 0
      ? new Response(JSON.stringify({ error: { message: 'rate limit' } }), { status: 429 })
      : compatChat({ role: 'assistant', content: 'recovered' }));
    const outcome = await executeWithModelFallback(
      transient.provider.fallbackChainFor('compat-main'),
      (model) => transient.provider.generate([userTextMessage('x')], { model }),
      { provider: transient.provider.id },
    );
    expect(outcome.result.text).toBe('recovered');
    expect(outcome.activeModel).toBe('compat-backup');
  });

  it('propagates caller cancellation as aborted', async () => {

    const provider = new OpenAiCompatibleProvider(resolveOpenAiCompatibleConfig({
      OPENAI_COMPATIBLE_BASE_URL: 'https://compat.example.com/v1',
      OPENAI_COMPATIBLE_API_KEY: compatKey,
      OPENAI_COMPATIBLE_MODEL: 'compat-main',
    }), hangingOpenAiTransport);
    const controller = new AbortController();
    const pending = provider.generate([userTextMessage('x')], { signal: controller.signal, deadlineMs: 5000 });
    controller.abort();
    let caught: unknown;
    try { await pending; } catch (err) { caught = err; }
    expect(classifyLlmError(caught)).toBe('aborted');
  });
});

/**
 * #258 slice 3: the same neutral conformance cases against the Claude
 * adapter over a fake transport. Wire goldens for this adapter live in
 * claude-provider.test.ts; here only the neutral contract is asserted.
 */
const claudeKey = ['sk', 'ant', 'fixture', 'conformance'].join('-');

const hangingClaudeTransport: ClaudeTransport = (_url, init) => new Promise((_resolve, reject) => {
  init.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new DOMException('aborted', 'AbortError')));
});

function scriptedClaudeProvider(
  handler: (body: Record<string, unknown>, index: number) => Promise<Response> | Response,
) {
  const bodies: Array<Record<string, unknown>> = [];
  const transport: ClaudeTransport = async (_url, init) => {
    const parsed: unknown = JSON.parse(typeof init.body === 'string' ? init.body : '{}');
    if (!isRecord(parsed)) throw new Error('transport body was not a JSON object');
    bodies.push(parsed);
    return handler(parsed, bodies.length - 1);
  };
  const provider = new ClaudeProvider(resolveClaudeConfig({
    ANTHROPIC_API_KEY: claudeKey,
    ANTHROPIC_MODEL: 'claude-main',
    ANTHROPIC_FALLBACK_MODELS: 'claude-backup',
  }), transport);
  return { provider, bodies };
}

function claudeMessage(content: unknown[], usage?: { input_tokens: number; output_tokens: number }): Response {
  return new Response(JSON.stringify({
    id: 'msg_fixture',
    type: 'message',
    role: 'assistant',
    content,
    stop_reason: 'end_turn',
    ...(usage ? { usage } : {}),
  }), { status: 200, headers: { 'content-type': 'application/json' } });
}

describe('LlmProvider conformance: Claude adapter (#258 slice 3)', () => {
  it('returns Egyptian and Gulf Arabic text unchanged', async () => {
    const egyptian = scriptedClaudeProvider(() => claudeMessage([{ type: 'text', text: EGYPTIAN }]));
    const first = await egyptian.provider.generate([userTextMessage('السلام عليكم')]);
    expectNeutralResult(first);
    expect(first.text).toBe(EGYPTIAN);
    const gulf = scriptedClaudeProvider(() => claudeMessage([{ type: 'text', text: GULF }]));
    const second = await gulf.provider.generate([userTextMessage('هلا والله')]);
    expectNeutralResult(second);
    expect(second.text).toBe(GULF);
  });

  it('round-trips a tool call and its result losslessly', async () => {
    const { provider, bodies } = scriptedClaudeProvider((_body, index) => index === 0
      ? claudeMessage([{ type: 'tool_use', id: 'toolu_1', name: 'lookup_order', input: { id: '42' } }])
      : claudeMessage([{ type: 'text', text: 'طلبك وصل يا فندم' }]));
    const tools = [{ name: 'lookup_order', description: 'Look up an order', parameters: { type: 'object', properties: { id: { type: 'string' } } } }];
    const first = await provider.generate([userTextMessage('فين طلبي؟')], { tools });
    expectNeutralResult(first);
    expect(first.toolCalls).toEqual([{ name: 'lookup_order', args: { id: '42' }, providerSignature: 'toolu_1' }]);
    const second = await provider.generate([
      userTextMessage('فين طلبي؟'),
      toolCallTurn(first.toolCalls),
      { role: 'user', parts: [{ type: 'toolResult', name: 'lookup_order', result: { status: 'confirmed' } }] },
    ], { tools });
    expect(second.text).toBe('طلبك وصل يا فندم');
    expect(bodies[1]?.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'فين طلبي؟' }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'lookup_order', input: { id: '42' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: '{"status":"confirmed"}' }] },
    ]);
  });

  it('passes schema-constrained output through parseModeratorDecision unchanged', async () => {
    const decision = { action: 'reply', intent: 'greeting', replyText: EGYPTIAN, reasoning: 'warm', confidence: 0.9 };
    const { provider } = scriptedClaudeProvider(() => claudeMessage([
      { type: 'tool_use', id: 'toolu_s', name: 'structured_response', input: decision },
    ]));
    const result = await provider.generate([userTextMessage('hi')], {
      responseMimeType: 'application/json',
      responseSchema: { type: 'OBJECT', properties: { action: { type: 'STRING' } } },
    });
    const parsed = parseModeratorDecision(result.text);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.value.replyText).toBe(EGYPTIAN);
  });

  it('refuses grounded search and audio with typed capability errors', async () => {
    const { provider, bodies } = scriptedClaudeProvider(() => claudeMessage([{ type: 'text', text: 'ungrounded' }]));
    await expectCapabilityRejection(provider.generate([userTextMessage('latest?')], { groundedSearch: true }));
    await expectCapabilityRejection(provider.generate([{
      role: 'user',
      parts: [{ type: 'media', mimeType: 'audio/ogg; codecs=opus', data: 'QUJD' }],
    }]));
    expect(bodies).toHaveLength(0);
  });

  it('keeps usage accounting at parity and records its provider id in the ledger', async () => {
    const { provider } = scriptedClaudeProvider(() => claudeMessage([{ type: 'text', text: 'ok' }], { input_tokens: 11, output_tokens: 7 }));
    const result = await provider.generate([userTextMessage('x')]);
    expect(result.usage).toEqual({ promptTokens: 11, candidatesTokens: 7 });
    const ledger = new AiUsageLedger();
    const recorded = ledger.record({ accountId: 'a', provider: provider.id, model: 'claude-main', promptTokens: 11, completionTokens: 7 });
    expect(recorded.provider).toBe('claude');
  });

  it('maps auth failures to auth with no model switch, and transient failures to a switch', async () => {
    const auth = scriptedClaudeProvider(() => new Response(JSON.stringify({
      type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' },
    }), { status: 401 }));
    let invocations = 0;
    let caught: unknown;
    try {
      await executeWithModelFallback(
        auth.provider.fallbackChainFor('claude-main'),
        async (model) => { invocations++; return auth.provider.generate([userTextMessage('x')], { model }); },
        { provider: auth.provider.id },
      );
    } catch (err) { caught = err; }
    expect(invocations).toBe(1);
    expect(classifyLlmError(caught)).toBe('auth');

    const transient = scriptedClaudeProvider((_body, index) => index === 0
      ? new Response(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'slow down' } }), { status: 429 })
      : claudeMessage([{ type: 'text', text: 'recovered' }]));
    const outcome = await executeWithModelFallback(
      transient.provider.fallbackChainFor('claude-main'),
      (model) => transient.provider.generate([userTextMessage('x')], { model }),
      { provider: transient.provider.id },
    );
    expect(outcome.result.text).toBe('recovered');
    expect(outcome.activeModel).toBe('claude-backup');
  });

  it('propagates caller cancellation as aborted', async () => {
    const provider = new ClaudeProvider(resolveClaudeConfig({
      ANTHROPIC_API_KEY: claudeKey,
      ANTHROPIC_MODEL: 'claude-main',
    }), hangingClaudeTransport);
    const controller = new AbortController();
    const pending = provider.generate([userTextMessage('x')], { signal: controller.signal, deadlineMs: 5000 });
    controller.abort();
    let caught: unknown;
    try { await pending; } catch (err) { caught = err; }
    expect(classifyLlmError(caught)).toBe('aborted');
  });
});

describe('LlmProvider conformance: exactModel pinned generation (#258 slice 4)', () => {
  it('Gemini forwards the pin to the client and surfaces the reported model identity', async () => {
    const { provider, calls } = scriptedGeminiProvider(() => ({ text: '{}', modelVersion: 'gemini-4-argon' }));
    const result = await provider.generate([userTextMessage('draft')], { model: 'gemini-4-argon', exactModel: true, temperature: 0 });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.options.exactModel).toBe(true);
    expect(calls[0]?.options.model).toBe('gemini-4-argon');
    expect(result.modelId).toBe('gemini-4-argon');
  });

  it('OpenAI-compatible ignores the unified model under a pin and reports the answering model', async () => {
    const { provider, bodies } = scriptedOpenAiProvider(() => new Response(JSON.stringify({
      model: 'compat-backup',
      choices: [{ index: 0, message: { role: 'assistant', content: '{}' }, finish_reason: 'stop' }],
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    provider.setUnifiedModel(() => 'compat-main');
    const result = await provider.generate([userTextMessage('draft')], { model: 'compat-backup', exactModel: true });
    expect(bodies[0]?.model).toBe('compat-backup');
    expect(result.modelId).toBe('compat-backup');
  });

  it('Claude ignores the unified model under a pin and reports the answering model', async () => {
    const { provider, bodies } = scriptedClaudeProvider(() => new Response(JSON.stringify({
      model: 'claude-backup',
      content: [{ type: 'text', text: '{}' }],
      stop_reason: 'end_turn',
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    provider.setUnifiedModel(() => 'claude-main');
    const result = await provider.generate([userTextMessage('draft')], { model: 'claude-backup', exactModel: true });
    expect(bodies[0]?.model).toBe('claude-backup');
    expect(result.modelId).toBe('claude-backup');
  });

  it('a provider without draftGeneration refuses a pinned call with a typed capability error', async () => {
    const provider = createFakeLlmProvider(async () => ({ text: '{}', toolCalls: [] }), {
      capabilities: { toolCalling: true, jsonSchema: true, multimodal: true, groundedSearch: true, thinking: true, audioTranscription: true, draftGeneration: false },
    });
    await expectCapabilityRejection(provider.generate([userTextMessage('draft')], { model: 'x', exactModel: true }));
  });

  it('a pinned call without a model to pin is refused, never defaulted', async () => {
    const { provider, calls } = scriptedGeminiProvider(() => ({ text: '{}' }));
    let caught: unknown;
    try { await provider.generate([userTextMessage('draft')], { exactModel: true }); } catch (err) { caught = err; }
    expect(caught).toBeInstanceOf(Error);
    if (caught instanceof Error) expect(caught.message).toMatch(/exactModel/);
    expect(calls).toHaveLength(0);
  });
});
