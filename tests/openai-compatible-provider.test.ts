import { describe, expect, it } from 'bun:test';
import {
  classifyLlmError,
  LlmCapabilityError,
  toolCallTurn,
  userTextMessage,
  type LlmMessage,
} from '../src/ai/providers/llm-provider';
import {
  resolveOpenAiCompatibleConfig,
  resolveOpenAiCompatibleProviderModels,
} from '../src/ai/providers/openai-compatible-models';
import {
  OpenAiCompatibleProvider,
  type OpenAiTransport,
} from '../src/ai/providers/openai-compatible-provider';
import { createLlmProvider, resolveLlmProviderConfig } from '../src/ai/provider-config';
import { executeWithModelFallback, isFallbackEligibleError } from '../src/ai/model-fallback';
import { parseModeratorDecision } from '../src/ai/moderator-decision';
import { MemoryStore } from '../src/domain/memory-store';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { isRecord } from '../src/ai/response-validation';
import { parseRetryAfterMs } from '../src/ai/provider-resilience';
import { createFakeLlmProvider } from '../src/ai/providers/fake-provider';
import { ReflectionEngine } from '../src/ai/reflection-engine';
import { DualMemoryManager } from '../src/domain/learning-memory';
import { testDataDir } from './helpers/test-data-dir';
import { rmSync } from 'node:fs';

/**
 * #258 slice 2: the OpenAI-compatible adapter, measured against a fake
 * transport (never a live server). Goldens pin the wire translation; the
 * shared conformance cases live in llm-provider-conformance.test.ts.
 */

// Built dynamically so the secret scanner never sees a static key fixture.
const fixtureKey = ['fixture', 'compat', 'key'].join('-');

const BASE_ENV: Record<string, string | undefined> = {
  OPENAI_COMPATIBLE_BASE_URL: 'https://compat.example.com/v1',
  OPENAI_COMPATIBLE_API_KEY: fixtureKey,
  OPENAI_COMPATIBLE_MODEL: 'compat-main',
};

interface TransportCall {
  url: string;
  init: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal };
}

/** A transport that only settles when the caller's signal aborts. */
const hangingTransport: OpenAiTransport = (_url, init) => new Promise((_resolve, reject) => {
  init.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new DOMException('aborted', 'AbortError')));
});

async function expectRejection(promise: Promise<unknown>, pattern: RegExp): Promise<void> {
  let caught: unknown;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(Error);
  expect(caught instanceof Error ? caught.message : '').toMatch(pattern);
}

function jsonResponse(status: number, payload: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function chatResponse(message: Record<string, unknown>, usage?: { prompt_tokens: number; completion_tokens: number }) {
  return {
    id: 'chatcmpl-test',
    choices: [{ index: 0, message, finish_reason: 'stop' }],
    ...(usage ? { usage } : {}),
  };
}

function scriptedProvider(
  handler: (call: TransportCall, index: number) => Promise<Response> | Response,
  env: Record<string, string | undefined> = BASE_ENV,
) {
  const calls: TransportCall[] = [];
  const transport: OpenAiTransport = async (url, init) => {
    const headers: Record<string, string> = {};
    if (init.headers && typeof init.headers === 'object' && !Array.isArray(init.headers) && !(init.headers instanceof Headers)) {
      for (const [name, value] of Object.entries(init.headers)) headers[name] = value;
    }
    const call: TransportCall = {
      url,
      init: {
        method: init.method,
        headers,
        body: typeof init.body === 'string' ? init.body : undefined,
        signal: init.signal ?? undefined,
      },
    };
    calls.push(call);
    return handler(call, calls.length - 1);
  };
  const provider = new OpenAiCompatibleProvider(resolveOpenAiCompatibleConfig(env), transport);
  return { provider, calls };
}

function requestBody(call: TransportCall | undefined): Record<string, unknown> {
  const parsed: unknown = JSON.parse(call?.init.body ?? '{}');
  if (!isRecord(parsed)) throw new Error('transport body was not a JSON object');
  return parsed;
}

describe('OpenAI-compatible configuration fails closed (#258)', () => {
  it('requires a base URL, a model, and a key for non-loopback endpoints', () => {
    expect(() => resolveOpenAiCompatibleConfig({})).toThrow(/OPENAI_COMPATIBLE_BASE_URL/);
    expect(() => resolveOpenAiCompatibleConfig({ OPENAI_COMPATIBLE_BASE_URL: 'https://compat.example.com/v1' })).toThrow(/OPENAI_COMPATIBLE_MODEL/);
    expect(() => resolveOpenAiCompatibleConfig({
      OPENAI_COMPATIBLE_BASE_URL: 'https://compat.example.com/v1',
      OPENAI_COMPATIBLE_MODEL: 'compat-main',
    })).toThrow(/OPENAI_COMPATIBLE_API_KEY/);
  });

  it('allows keyless loopback endpoints for local servers', () => {
    for (const baseUrl of ['http://localhost:11434/v1', 'http://127.0.0.1:8080/v1', 'http://[::1]:1234/v1']) {
      const config = resolveOpenAiCompatibleConfig({ OPENAI_COMPATIBLE_BASE_URL: baseUrl, OPENAI_COMPATIBLE_MODEL: 'local-model' });
      expect(config.apiKey).toBeUndefined();
      expect(config.loopback).toBe(true);
    }
  });

  it('rejects plain http off loopback, embedded credentials, queries, and malformed URLs', () => {
    expect(() => resolveOpenAiCompatibleConfig({ ...BASE_ENV, OPENAI_COMPATIBLE_BASE_URL: 'http://compat.example.com/v1' })).toThrow(/https/);
    expect(() => resolveOpenAiCompatibleConfig({ ...BASE_ENV, OPENAI_COMPATIBLE_BASE_URL: 'https://user:pass@compat.example.com/v1' })).toThrow(/credentials/);
    expect(() => resolveOpenAiCompatibleConfig({ ...BASE_ENV, OPENAI_COMPATIBLE_BASE_URL: 'https://compat.example.com/v1?api-version=1' })).toThrow(/query/);
    expect(() => resolveOpenAiCompatibleConfig({ ...BASE_ENV, OPENAI_COMPATIBLE_BASE_URL: 'not a url' })).toThrow(/OPENAI_COMPATIBLE_BASE_URL/);
    expect(() => resolveOpenAiCompatibleConfig({ ...BASE_ENV, OPENAI_COMPATIBLE_BASE_URL: 'ftp://compat.example.com/v1' })).toThrow(/https/);
  });

  it('normalizes the endpoint and never echoes the key in errors', () => {
    expect(resolveOpenAiCompatibleConfig(BASE_ENV).endpoint).toBe('https://compat.example.com/v1/chat/completions');
    expect(resolveOpenAiCompatibleConfig({ ...BASE_ENV, OPENAI_COMPATIBLE_BASE_URL: 'https://compat.example.com/v1/' }).endpoint)
      .toBe('https://compat.example.com/v1/chat/completions');
    expect(resolveOpenAiCompatibleConfig({ ...BASE_ENV, OPENAI_COMPATIBLE_BASE_URL: 'https://compat.example.com/v1/chat/completions' }).endpoint)
      .toBe('https://compat.example.com/v1/chat/completions');
    let caught: unknown;
    try {
      resolveOpenAiCompatibleConfig({ ...BASE_ENV, OPENAI_COMPATIBLE_BASE_URL: 'http://compat.example.com/v1' });
    } catch (err) { caught = err; }
    expect(String(caught)).not.toContain(fixtureKey);
  });

  it('falls back to the provider-neutral LLM_MODEL for the model name', () => {
    const config = resolveOpenAiCompatibleConfig({
      OPENAI_COMPATIBLE_BASE_URL: 'https://compat.example.com/v1',
      OPENAI_COMPATIBLE_API_KEY: fixtureKey,
      LLM_MODEL: 'neutral-model',
    });
    expect(config.model).toBe('neutral-model');
  });

  it('builds the model bundle from configuration only', () => {
    const models = resolveOpenAiCompatibleProviderModels(resolveOpenAiCompatibleConfig({
      ...BASE_ENV,
      OPENAI_COMPATIBLE_ROUTER_TRIVIAL_MODEL: 'compat-fast',
      OPENAI_COMPATIBLE_ROUTER_COMPLEX_MODEL: 'compat-deep',
      OPENAI_COMPATIBLE_FALLBACK_MODELS: 'compat-backup, compat-main',
    }));
    expect(models.defaultModel).toBe('compat-main');
    expect(models.bypassModel).toBe('compat-fast');
    expect(models.tiers).toEqual({ trivial: 'compat-fast', standard: 'compat-main', complex: 'compat-deep' });
    expect(models.roles.balancedWorkhorse).toBe('compat-main');
    expect(models.roles.deepReasoner).toBe('compat-deep');
    expect(models.purposes.planner).toBe('compat-main');
    expect(models.purposes.fold).toBe('');
    expect(models.catalog.map((m) => m.id)).toEqual(['compat-main', 'compat-fast', 'compat-deep', 'compat-backup']);
    expect(models.patchModels).toEqual(['compat-main', 'compat-fast', 'compat-deep', 'compat-backup']);
    expect(models.envFallbackModels).toBe('compat-backup, compat-main');
  });

  it('selects the adapter through the shared factory and teaches unknown values', () => {
    expect(resolveLlmProviderConfig({ LLM_PROVIDER: 'openai-compatible', ...BASE_ENV }).providerId).toBe('openai-compatible');
    const provider = createLlmProvider({ LLM_PROVIDER: 'openai-compatible', ...BASE_ENV });
    expect(provider.id).toBe('openai-compatible');
    expect(provider.capabilities).toEqual({ toolCalling: true, jsonSchema: true, multimodal: true, groundedSearch: false, thinking: false, audioTranscription: false, draftGeneration: true });
    expect(() => resolveLlmProviderConfig({ LLM_PROVIDER: 'openai' })).toThrow(/openai-compatible/);
    expect(() => createLlmProvider({ LLM_PROVIDER: 'openai-compatible' })).toThrow(/OPENAI_COMPATIBLE_BASE_URL/);
  });
});

describe('OpenAI-compatible wire translation (#258)', () => {
  it('posts a chat completion with bearer auth, system instruction, and sampling options', async () => {
    const { provider, calls } = scriptedProvider(() => jsonResponse(200, chatResponse({ role: 'assistant', content: 'أهلاً بيك يا فندم' }, { prompt_tokens: 9, completion_tokens: 4 })));
    const result = await provider.generate([userTextMessage('السلام عليكم')], {
      systemInstruction: 'كن مهذبًا',
      temperature: 0.4,
      maxOutputTokens: 300,
    });
    expect(result.text).toBe('أهلاً بيك يا فندم');
    expect(result.toolCalls).toEqual([]);
    expect(result.usage).toEqual({ promptTokens: 9, candidatesTokens: 4 });
    expect(calls[0]?.url).toBe('https://compat.example.com/v1/chat/completions');
    expect(calls[0]?.init.method).toBe('POST');
    expect(calls[0]?.init.headers?.Authorization).toBe(`Bearer ${fixtureKey}`);
    expect(requestBody(calls[0])).toEqual({
      model: 'compat-main',
      messages: [
        { role: 'system', content: 'كن مهذبًا' },
        { role: 'user', content: 'السلام عليكم' },
      ],
      temperature: 0.4,
      max_tokens: 300,
    });
  });

  it('omits the Authorization header for keyless loopback servers', async () => {
    const { provider, calls } = scriptedProvider(
      () => jsonResponse(200, chatResponse({ role: 'assistant', content: 'ok' })),
      { OPENAI_COMPATIBLE_BASE_URL: 'http://127.0.0.1:11434/v1', OPENAI_COMPATIBLE_MODEL: 'local-model' },
    );
    await provider.generate([userTextMessage('hi')]);
    expect(calls[0]?.init.headers?.Authorization).toBeUndefined();
    expect(requestBody(calls[0]).model).toBe('local-model');
  });

  it('round-trips tool calls with server ids and paired tool results', async () => {
    const { provider, calls } = scriptedProvider((_call, index) => index === 0
      ? jsonResponse(200, chatResponse({
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'call_abc', type: 'function', function: { name: 'lookup_order', arguments: '{"id":"42"}' } }],
        }))
      : jsonResponse(200, chatResponse({ role: 'assistant', content: 'طلبك وصل يا فندم' })));
    const tools = [{ name: 'lookup_order', description: 'Look up an order', parameters: { type: 'object', properties: { id: { type: 'string' } } } }];
    const first = await provider.generate([userTextMessage('فين طلبي؟')], { tools });
    expect(first.toolCalls).toEqual([{ name: 'lookup_order', args: { id: '42' }, providerSignature: 'call_abc' }]);
    expect(requestBody(calls[0]).tools).toEqual([{
      type: 'function',
      function: { name: 'lookup_order', description: 'Look up an order', parameters: { type: 'object', properties: { id: { type: 'string' } } } },
    }]);
    expect(requestBody(calls[0]).tool_choice).toBe('auto');

    const history: LlmMessage[] = [
      userTextMessage('فين طلبي؟'),
      toolCallTurn(first.toolCalls),
      { role: 'user', parts: [{ type: 'toolResult', name: 'lookup_order', result: { status: 'confirmed', output: 'shipped' } }] },
    ];
    const second = await provider.generate(history, { tools });
    expect(second.text).toBe('طلبك وصل يا فندم');
    expect(requestBody(calls[1]).messages).toEqual([
      { role: 'user', content: 'فين طلبي؟' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: 'call_abc', type: 'function', function: { name: 'lookup_order', arguments: '{"id":"42"}' } }],
      },
      { role: 'tool', tool_call_id: 'call_abc', content: '{"status":"confirmed","output":"shipped"}' },
    ]);
  });

  it('synthesizes deterministic ids for history tool calls without a server id', async () => {
    const { provider, calls } = scriptedProvider(() => jsonResponse(200, chatResponse({ role: 'assistant', content: 'done' })));
    await provider.generate([
      userTextMessage('status?'),
      { role: 'assistant', parts: [{ type: 'toolCall', name: 'lookup_order', args: { id: '7' } }] },
      { role: 'user', parts: [{ type: 'toolResult', name: 'lookup_order', result: 'shipped' }] },
    ]);
    expect(requestBody(calls[0]).messages).toEqual([
      { role: 'user', content: 'status?' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'call_0', type: 'function', function: { name: 'lookup_order', arguments: '{"id":"7"}' } }] },
      { role: 'tool', tool_call_id: 'call_0', content: 'shipped' },
    ]);
  });

  it('fails closed on a tool result with no matching tool call and on unparsable tool arguments', async () => {
    const { provider, calls } = scriptedProvider(() => jsonResponse(200, chatResponse({
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'call_x', type: 'function', function: { name: 'lookup_order', arguments: 'not-json' } }],
    })));
    await expectRejection(provider.generate([
      { role: 'user', parts: [{ type: 'toolResult', name: 'lookup_order', result: 'orphan' }] },
    ]), /no matching tool call/);
    expect(calls).toHaveLength(0);
    await expectRejection(provider.generate([userTextMessage('فين طلبي؟')], { tools: [{ name: 'lookup_order', description: 'd' }] }), /arguments/);
  });

  it('normalizes Gemini-style schemas to JSON Schema and parses through the decision contract', async () => {
    const decision = JSON.stringify({ action: 'reply', intent: 'greeting', replyText: 'أهلاً بيك يا فندم', reasoning: 'warm', confidence: 0.9 });
    const { provider, calls } = scriptedProvider(() => jsonResponse(200, chatResponse({ role: 'assistant', content: decision })));
    const schema = {
      type: 'OBJECT',
      properties: {
        action: { type: 'STRING', enum: ['reply', 'draft'] },
        items: { type: 'ARRAY', items: { type: 'INTEGER' } },
      },
      required: ['action'],
    };
    const result = await provider.generate([userTextMessage('hi')], { responseMimeType: 'application/json', responseSchema: schema });
    expect(requestBody(calls[0]).response_format).toEqual({
      type: 'json_schema',
      json_schema: {
        name: 'response',
        strict: false,
        schema: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['reply', 'draft'] },
            items: { type: 'array', items: { type: 'integer' } },
          },
          required: ['action'],
        },
      },
    });
    const parsed = parseModeratorDecision(result.text);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.value.replyText).toBe('أهلاً بيك يا فندم');
  });

  it('requests json_object mode for JSON replies without a schema', async () => {
    const { provider, calls } = scriptedProvider(() => jsonResponse(200, chatResponse({ role: 'assistant', content: '{}' })));
    await provider.generate([userTextMessage('hi')], { responseMimeType: 'application/json' });
    expect(requestBody(calls[0]).response_format).toEqual({ type: 'json_object' });
  });

  it('carries image media as data-URI parts and refuses audio media honestly', async () => {
    const { provider, calls } = scriptedProvider(() => jsonResponse(200, chatResponse({ role: 'assistant', content: 'صورة واضحة' })));
    await provider.generate([{
      role: 'user',
      parts: [
        { type: 'text', text: 'إيه اللي في الصورة؟' },
        { type: 'media', mimeType: 'image/png', data: 'QUJD' },
      ],
    }]);
    expect(requestBody(calls[0]).messages).toEqual([{
      role: 'user',
      content: [
        { type: 'text', text: 'إيه اللي في الصورة؟' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } },
      ],
    }]);
    // #258 slice 3: audio refusal is the typed audioTranscription capability
    // gate, raised before any request leaves the adapter.
    await expectRejection(provider.generate([{
      role: 'user',
      parts: [{ type: 'media', mimeType: 'audio/ogg; codecs=opus', data: 'QUJD' }],
    }]), /audioTranscription/);
    expect(calls).toHaveLength(1);
  });

  it('joins content-part arrays and surfaces refusals as text', async () => {
    const parts = scriptedProvider(() => jsonResponse(200, chatResponse({
      role: 'assistant',
      content: [{ type: 'text', text: 'حياك الله، ' }, { type: 'text', text: 'كيف أقدر أخدمك؟' }],
    })));
    expect((await parts.provider.generate([userTextMessage('هلا')])).text).toBe('حياك الله، كيف أقدر أخدمك؟');
    const refusal = scriptedProvider(() => jsonResponse(200, chatResponse({ role: 'assistant', content: null, refusal: 'لا أستطيع تنفيذ هذا الطلب' })));
    expect((await refusal.provider.generate([userTextMessage('x')])).text).toBe('لا أستطيع تنفيذ هذا الطلب');
  });

  it('refuses grounded search and thinking with typed capability errors before any request', async () => {
    const { provider, calls } = scriptedProvider(() => jsonResponse(200, chatResponse({ role: 'assistant', content: 'x' })));
    let groundedCaught: unknown;
    try { await provider.generate([userTextMessage('latest?')], { groundedSearch: true }); } catch (err) { groundedCaught = err; }
    expect(groundedCaught).toBeInstanceOf(LlmCapabilityError);
    let thinkingCaught: unknown;
    try { await provider.generate([userTextMessage('x')], { thinking: { level: 'HIGH' } }); } catch (err) { thinkingCaught = err; }
    expect(thinkingCaught).toBeInstanceOf(LlmCapabilityError);
    expect(calls).toHaveLength(0);
    expect(provider.thinkingLevelFor('compat-main', 'complex')).toBeUndefined();
  });

  it('honors the unified Settings model only inside the configured catalog', async () => {
    const { provider, calls } = scriptedProvider(
      () => jsonResponse(200, chatResponse({ role: 'assistant', content: 'ok' })),
      { ...BASE_ENV, OPENAI_COMPATIBLE_FALLBACK_MODELS: 'compat-backup' },
    );
    provider.setUnifiedModel(() => 'compat-backup');
    await provider.generate([userTextMessage('x')], { model: 'compat-main' });
    expect(requestBody(calls[0]).model).toBe('compat-backup');
    provider.setUnifiedModel(() => 'gemini-4-argon');
    await provider.generate([userTextMessage('x')], { model: 'compat-main' });
    expect(requestBody(calls[1]).model).toBe('compat-main');
  });

  it('builds fallback chains from configuration and sanitizes tool schemas by passthrough', () => {
    const { provider } = scriptedProvider(
      () => jsonResponse(200, chatResponse({ role: 'assistant', content: 'ok' })),
      { ...BASE_ENV, OPENAI_COMPATIBLE_FALLBACK_MODELS: 'compat-backup' },
    );
    expect(provider.fallbackChainFor('compat-main')).toEqual(['compat-main', 'compat-backup']);
    expect(provider.fallbackChainFor('compat-backup', 'compat-main')).toEqual(['compat-backup', 'compat-main']);
    expect(provider.fallbackChainFor()).toEqual(['compat-main', 'compat-backup']);
    expect(provider.sanitizeToolParameters?.({ type: 'object', properties: { id: { type: 'string' } } }))
      .toEqual({ type: 'object', properties: { id: { type: 'string' } } });
    expect(provider.sanitizeToolParameters?.(undefined)).toEqual({ type: 'object', properties: {} });
  });
});

describe('OpenAI-compatible error taxonomy and resilience (#258)', () => {
  it('maps auth failures to auth and never switches models on 401/403', async () => {
    for (const status of [401, 403]) {
      const { provider } = scriptedProvider(() => jsonResponse(status, { error: { message: 'invalid api key', code: 'invalid_api_key' } }));
      let invocations = 0;
      let caught: unknown;
      try {
        await executeWithModelFallback(
          provider.fallbackChainFor('compat-main'),
          async (model) => { invocations++; return provider.generate([userTextMessage('x')], { model }); },
          { provider: provider.id },
        );
      } catch (err) { caught = err; }
      expect(invocations).toBe(1);
      expect(classifyLlmError(caught)).toBe('auth');
      expect(isFallbackEligibleError(caught)).toBe(false);
      expect(String(caught)).not.toContain(fixtureKey);
    }
  });

  it('switches models on 404 and on transient 429 with Retry-After honored', async () => {
    const notFound = scriptedProvider((_call, index) => index === 0
      ? jsonResponse(404, { error: { message: 'model does not exist' } })
      : jsonResponse(200, chatResponse({ role: 'assistant', content: 'recovered' })),
    { ...BASE_ENV, OPENAI_COMPATIBLE_FALLBACK_MODELS: 'compat-backup' });
    const outcome = await executeWithModelFallback(
      notFound.provider.fallbackChainFor('compat-main'),
      (model) => notFound.provider.generate([userTextMessage('x')], { model }),
      { provider: notFound.provider.id },
    );
    expect(outcome.result.text).toBe('recovered');
    expect(outcome.activeModel).toBe('compat-backup');

    const limited = scriptedProvider(() => jsonResponse(429, { error: { message: 'rate limit reached' } }, { 'retry-after': '2' }));
    let caught: unknown;
    try { await limited.provider.generate([userTextMessage('x')]); } catch (err) { caught = err; }
    expect(classifyLlmError(caught)).toBe('transient');
    expect(parseRetryAfterMs(caught)).toBe(2000);
  });

  it('classifies transport failures as transient and malformed successes as terminal', async () => {
    const down = scriptedProvider(() => { throw new TypeError('fetch failed'); });
    let caught: unknown;
    try { await down.provider.generate([userTextMessage('x')]); } catch (err) { caught = err; }
    expect(classifyLlmError(caught)).toBe('transient');
    expect(isFallbackEligibleError(caught)).toBe(true);

    const noChoices = scriptedProvider(() => jsonResponse(200, { choices: [] }));
    await expectRejection(noChoices.provider.generate([userTextMessage('x')]), /no choices/);
    const badJson = scriptedProvider(() => new Response('not json', { status: 200 }));
    await expectRejection(badJson.provider.generate([userTextMessage('x')]), /non-JSON/);
    const badRequest = scriptedProvider(() => jsonResponse(400, { error: { message: 'unknown parameter' } }));
    let badCaught: unknown;
    try { await badRequest.provider.generate([userTextMessage('x')]); } catch (err) { badCaught = err; }
    expect(classifyLlmError(badCaught)).toBe('terminal');
    expect(isFallbackEligibleError(badCaught)).toBe(false);
  });

  it('propagates caller cancellation and deadline timeouts as aborted', async () => {
    const provider = new OpenAiCompatibleProvider(resolveOpenAiCompatibleConfig(BASE_ENV), hangingTransport);
    const controller = new AbortController();
    const cancelled = provider.generate([userTextMessage('x')], { signal: controller.signal });
    controller.abort();
    let caught: unknown;
    try { await cancelled; } catch (err) { caught = err; }
    expect(classifyLlmError(caught)).toBe('aborted');

    let timedOut: unknown;
    try { await provider.generate([userTextMessage('x')], { deadlineMs: 20 }); } catch (err) { timedOut = err; }
    expect(classifyLlmError(timedOut)).toBe('aborted');
  });
});

describe('capability-gated callers (#258)', () => {
  it('reflection asks for thinking only when the provider supports it', async () => {
    const seen: Array<Record<string, unknown>> = [];
    const provider = createFakeLlmProvider(async (_messages, options) => {
      seen.push({ thinking: options.thinking });
      return { text: '{}', toolCalls: [] };
    }, {
      id: 'openai-compatible',
      capabilities: { toolCalling: true, jsonSchema: true, multimodal: true, groundedSearch: false, thinking: false, audioTranscription: false, draftGeneration: true },
      models: resolveOpenAiCompatibleProviderModels(resolveOpenAiCompatibleConfig(BASE_ENV)),
    });
    const dir = testDataDir('reflection-openai');
    try {
      const engine = new ReflectionEngine(provider, new DualMemoryManager({ storageDir: dir, persistSqlite: false }));
      const result = await engine.evaluateThread({ chatId: '201000000000@s.whatsapp.net', messages: [] });
      expect(result.selfCorrectionsDetected).toBe(0);
      expect(seen.length).toBeGreaterThan(0);
      expect(seen[0]?.thinking).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('provider-selection parity in Settings (#258)', () => {
  it('defaults a fresh persona to the configured provider model and rejects foreign models', () => {
    const provider = createLlmProvider({ LLM_PROVIDER: 'openai-compatible', ...BASE_ENV });
    const agent = new ModeratorAgent(provider, new MemoryStore({ dataDir: ':memory:' }));
    expect(agent.getPersona().model).toBe('compat-main');
    expect(() => agent.updatePersona({ model: 'gemini-4-argon' })).toThrow(/compat-main/);
    agent.updatePersona({ model: 'compat-main' });
    expect(agent.getPersona().model).toBe('compat-main');
  });
});
