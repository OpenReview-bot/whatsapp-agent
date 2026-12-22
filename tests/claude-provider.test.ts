import { describe, expect, it } from 'bun:test';
import {
  classifyLlmError,
  LlmCapabilityError,
  llmKnownModelIds,
  toolCallTurn,
  userTextMessage,
} from '../src/ai/providers/llm-provider';
import {
  ClaudeProvider,
  fromClaudeMessagesResponse,
  sanitizeToolParametersForClaude,
  toClaudeMessagesRequest,
  type ClaudeTransport,
} from '../src/ai/providers/claude-provider';
import {
  resolveClaudeConfig,
  resolveClaudeModelChain,
} from '../src/ai/providers/claude-models';
import { isRecord } from '../src/ai/response-validation';

/**
 * #258 slice 3: the Anthropic Claude adapter. Wire goldens pin the Messages
 * translation; the neutral contract cases live in the conformance suite.
 * Fixture keys are built dynamically so the secret scanner never sees a
 * static credential (BK-AI-SEC-001).
 */
const fixtureKey = ['sk', 'ant', 'fixture', 'key'].join('-');

const baseEnv = {
  ANTHROPIC_API_KEY: fixtureKey,
  ANTHROPIC_MODEL: 'claude-fixture-main',
};

function messagesResponse(content: unknown[], extra: Record<string, unknown> = {}): Response {
  return new Response(JSON.stringify({
    id: 'msg_fixture',
    type: 'message',
    role: 'assistant',
    model: 'claude-fixture-main',
    content,
    stop_reason: 'end_turn',
    usage: { input_tokens: 11, output_tokens: 7 },
    ...extra,
  }), { status: 200, headers: { 'content-type': 'application/json' } });
}

function messagesOf(body: Record<string, unknown>): Array<Record<string, unknown>> {
  const messages: unknown = body.messages;
  if (!Array.isArray(messages)) throw new Error('request body has no messages array');
  return messages.filter((m): m is Record<string, unknown> => isRecord(m));
}

function errorText(caught: unknown): string {
  return caught instanceof Error ? caught.message : String(caught);
}

const hangingClaudeTransport: ClaudeTransport = (_url, init) => new Promise((_resolve, reject) => {
  init.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new DOMException('aborted', 'AbortError')));
});

function scriptedClaude(handler: (body: Record<string, unknown>, index: number) => Promise<Response> | Response, env: Record<string, string | undefined> = baseEnv) {
  const bodies: Array<Record<string, unknown>> = [];
  const headers: Array<Record<string, string>> = [];
  const urls: string[] = [];
  const transport: ClaudeTransport = async (url, init) => {
    urls.push(url);
    headers.push(Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k, String(v)])));
    const parsed: unknown = JSON.parse(typeof init.body === 'string' ? init.body : '{}');
    if (!isRecord(parsed)) throw new Error('transport body was not a JSON object');
    bodies.push(parsed);
    return handler(parsed, bodies.length - 1);
  };
  const provider = new ClaudeProvider(resolveClaudeConfig(env), transport);
  return { provider, bodies, headers, urls };
}

describe('Claude configuration is fail-closed (#258 slice 3)', () => {
  it('requires a model and an API key off loopback', () => {
    expect(() => resolveClaudeConfig({ ANTHROPIC_API_KEY: fixtureKey })).toThrow(/ANTHROPIC_MODEL is required/);
    expect(() => resolveClaudeConfig({ ANTHROPIC_MODEL: 'claude-x' })).toThrow(/ANTHROPIC_API_KEY is required/);
    expect(resolveClaudeConfig({ LLM_MODEL: 'claude-x', ANTHROPIC_API_KEY: fixtureKey }).model).toBe('claude-x');
  });

  it('defaults the base URL and version, and normalizes endpoint forms', () => {
    const config = resolveClaudeConfig(baseEnv);
    expect(config.endpoint).toBe('https://api.anthropic.com/v1/messages');
    expect(config.version).toBe('2023-06-01');
    expect(resolveClaudeConfig({ ...baseEnv, ANTHROPIC_BASE_URL: 'https://proxy.example.com/v1' }).endpoint)
      .toBe('https://proxy.example.com/v1/messages');
    expect(resolveClaudeConfig({ ...baseEnv, ANTHROPIC_BASE_URL: 'https://proxy.example.com/v1/messages/' }).endpoint)
      .toBe('https://proxy.example.com/v1/messages');
    expect(resolveClaudeConfig({ ...baseEnv, ANTHROPIC_BASE_URL: 'http://127.0.0.1:8080' }).endpoint)
      .toBe('http://127.0.0.1:8080/v1/messages');
  });

  it('refuses credentialed, queried, plain-http and malformed configuration without echoing secrets', () => {
    expect(() => resolveClaudeConfig({ ...baseEnv, ANTHROPIC_BASE_URL: `https://user:${fixtureKey}@example.com` })).toThrow(/must not embed credentials/);
    expect(() => resolveClaudeConfig({ ...baseEnv, ANTHROPIC_BASE_URL: 'https://example.com/?k=1' })).toThrow(/query string or fragment/);
    expect(() => resolveClaudeConfig({ ...baseEnv, ANTHROPIC_BASE_URL: 'http://example.com' })).toThrow(/must use https/);
    expect(() => resolveClaudeConfig({ ...baseEnv, ANTHROPIC_BASE_URL: 'not a url' })).toThrow(/not a valid URL/);
    expect(() => resolveClaudeConfig({ ...baseEnv, ANTHROPIC_VERSION: 'latest' })).toThrow(/ANTHROPIC_VERSION/);
    let message = '';
    try { resolveClaudeConfig({ ...baseEnv, ANTHROPIC_BASE_URL: `https://user:${fixtureKey}@example.com` }); } catch (err) { message = err instanceof Error ? err.message : ''; }
    expect(message).not.toContain(fixtureKey);
  });

  it('allows a keyless loopback proxy and resolves tiers, fallbacks and the catalog', () => {
    const config = resolveClaudeConfig({
      ANTHROPIC_BASE_URL: 'http://localhost:4000',
      ANTHROPIC_MODEL: 'claude-main',
      ANTHROPIC_ROUTER_TRIVIAL_MODEL: 'claude-fast',
      ANTHROPIC_ROUTER_COMPLEX_MODEL: 'claude-deep',
      ANTHROPIC_FALLBACK_MODELS: 'claude-backup, claude-main',
      ANTHROPIC_REFLECTION_MODEL: 'claude-reflect',
    });
    expect(config.apiKey).toBeUndefined();
    expect(config.tierModels).toEqual({ trivial: 'claude-fast', standard: 'claude-main', complex: 'claude-deep' });
    const { provider } = scriptedClaude(() => messagesResponse([{ type: 'text', text: 'ok' }]), {
      ANTHROPIC_BASE_URL: 'http://localhost:4000',
      ANTHROPIC_MODEL: 'claude-main',
      ANTHROPIC_ROUTER_TRIVIAL_MODEL: 'claude-fast',
      ANTHROPIC_FALLBACK_MODELS: 'claude-backup',
    });
    expect(provider.models.catalog.map((m) => m.id)).toEqual(['claude-main', 'claude-fast', 'claude-backup']);
    expect(llmKnownModelIds(provider.models)).toContain('claude-backup');
    expect(llmKnownModelIds(provider.models)).not.toContain('gemini-4-argon');
    expect(resolveClaudeModelChain(config, 'claude-deep')).toEqual(['claude-deep', 'claude-backup', 'claude-main']);
    expect(provider.fallbackChainFor()).toEqual(['claude-main', 'claude-backup']);
  });
});

describe('Claude Messages wire translation (#258 slice 3)', () => {
  it('sends x-api-key and anthropic-version headers to the messages endpoint', async () => {
    const { provider, headers, urls } = scriptedClaude(() => messagesResponse([{ type: 'text', text: 'ok' }]));
    await provider.generate([userTextMessage('hi')]);
    expect(urls).toEqual(['https://api.anthropic.com/v1/messages']);
    expect(headers[0]?.['x-api-key']).toBe(fixtureKey);
    expect(headers[0]?.['anthropic-version']).toBe('2023-06-01');
  });

  it('folds system instruction and system turns into the top-level system field and merges same-role turns', async () => {
    const { provider, bodies } = scriptedClaude(() => messagesResponse([{ type: 'text', text: 'ok' }]));
    await provider.generate([
      { role: 'system', parts: [{ type: 'text', text: 'persona rules' }] },
      userTextMessage('first'),
      userTextMessage('second'),
      { role: 'assistant', parts: [{ type: 'text', text: 'reply' }] },
      userTextMessage('third'),
    ], { systemInstruction: 'base instruction', temperature: 0.4, maxOutputTokens: 321 });
    expect(bodies[0]).toEqual({
      model: 'claude-fixture-main',
      max_tokens: 321,
      system: 'base instruction\n\npersona rules',
      temperature: 0.4,
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'first' }, { type: 'text', text: 'second' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'reply' }] },
        { role: 'user', content: [{ type: 'text', text: 'third' }] },
      ],
    });
  });

  it('defaults max_tokens because the Messages API requires it', () => {
    const body = toClaudeMessagesRequest([userTextMessage('x')], {}, 'claude-fixture-main');
    expect(body.max_tokens).toBe(4096);
  });

  it('translates tools and round-trips tool_use/tool_result with server ids', async () => {
    const { provider, bodies } = scriptedClaude((_body, index) => index === 0
      ? messagesResponse([
        { type: 'text', text: 'checking' },
        { type: 'tool_use', id: 'toolu_1', name: 'lookup_order', input: { id: '42' } },
      ], { stop_reason: 'tool_use' })
      : messagesResponse([{ type: 'text', text: 'طلبك وصل يا فندم' }]));
    const tools = [{ name: 'lookup_order', description: 'Look up an order', parameters: { type: 'OBJECT', properties: { id: { type: 'STRING' } }, required: ['id'] } }];
    const first = await provider.generate([userTextMessage('فين طلبي؟')], { tools });
    expect(first.text).toBe('checking');
    expect(first.toolCalls).toEqual([{ name: 'lookup_order', args: { id: '42' }, providerSignature: 'toolu_1' }]);
    expect(bodies[0]?.tools).toEqual([{
      name: 'lookup_order',
      description: 'Look up an order',
      input_schema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    }]);
    expect(bodies[0]?.tool_choice).toEqual({ type: 'auto' });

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

  it('synthesizes deterministic tool ids and fails closed on orphan tool results and assistant-first history', async () => {
    const body = toClaudeMessagesRequest([
      userTextMessage('go'),
      { role: 'assistant', parts: [{ type: 'toolCall', name: 'lookup_order', args: {} }] },
      { role: 'user', parts: [{ type: 'toolResult', name: 'lookup_order', result: 'ok' }] },
    ], {}, 'claude-fixture-main');
    const messages = messagesOf(body);
    expect(messages[1]?.content).toEqual([{ type: 'tool_use', id: 'toolu_synth_0', name: 'lookup_order', input: {} }]);
    expect(messages[2]?.content).toEqual([{ type: 'tool_result', tool_use_id: 'toolu_synth_0', content: 'ok' }]);

    expect(() => toClaudeMessagesRequest([
      { role: 'user', parts: [{ type: 'toolResult', name: 'lookup_order', result: 'ok' }] },
    ], {}, 'claude-fixture-main')).toThrow(/no matching tool call/);
    expect(() => toClaudeMessagesRequest([
      { role: 'assistant', parts: [{ type: 'text', text: 'first' }] },
    ], {}, 'claude-fixture-main')).toThrow(/first message must be a user turn/);
    expect(() => toClaudeMessagesRequest([], {}, 'claude-fixture-main')).toThrow(/no messages/);
  });

  it('enforces responseSchema through a forced structured-response tool', async () => {
    const decision = { action: 'reply', replyText: 'أهلاً بيك' };
    const { provider, bodies } = scriptedClaude(() => messagesResponse([
      { type: 'tool_use', id: 'toolu_s', name: 'structured_response', input: decision },
    ], { stop_reason: 'tool_use' }));
    const result = await provider.generate([userTextMessage('hi')], {
      responseMimeType: 'application/json',
      responseSchema: { type: 'OBJECT', properties: { action: { type: 'STRING' }, replyText: { type: 'STRING' } }, required: ['action'] },
    });
    expect(JSON.parse(result.text)).toEqual(decision);
    expect(result.toolCalls).toEqual([]);
    expect(bodies[0]?.tool_choice).toEqual({ type: 'tool', name: 'structured_response' });
    expect(bodies[0]?.tools).toEqual([{
      name: 'structured_response',
      description: 'Return the response in the required structured format.',
      input_schema: { type: 'object', properties: { action: { type: 'string' }, replyText: { type: 'string' } }, required: ['action'] },
    }]);
  });

  it('maps thinking levels to budgets, suppresses temperature, and raises max_tokens above the budget', async () => {
    const { provider, bodies } = scriptedClaude(() => messagesResponse([{ type: 'text', text: 'ok' }]));
    await provider.generate([userTextMessage('think')], { thinking: { level: 'HIGH' }, temperature: 0.7, maxOutputTokens: 100 });
    expect(bodies[0]?.thinking).toEqual({ type: 'enabled', budget_tokens: 12288 });
    expect(bodies[0]).not.toHaveProperty('temperature');
    expect(bodies[0]?.max_tokens).toBe(12288 + 1024);
    expect(provider.thinkingLevelFor('claude-fixture-main', 'trivial')).toBe('LOW');
    expect(provider.thinkingLevelFor('claude-fixture-main', 'standard')).toBe('MEDIUM');
    expect(provider.thinkingLevelFor('claude-fixture-main', 'complex')).toBe('HIGH');
  });

  it('preserves thinking blocks through a tool loop via the opaque provider signature', async () => {
    const { provider, bodies } = scriptedClaude((_body, index) => index === 0
      ? messagesResponse([
        { type: 'thinking', thinking: 'need the order status', signature: 'sig-think-1' },
        { type: 'tool_use', id: 'toolu_9', name: 'lookup_order', input: { id: '9' } },
      ], { stop_reason: 'tool_use' })
      : messagesResponse([{ type: 'text', text: 'done' }]));
    const tools = [{ name: 'lookup_order', description: 'Look up an order' }];
    const first = await provider.generate([userTextMessage('status?')], { tools, thinking: { level: 'LOW' } });
    await provider.generate([
      userTextMessage('status?'),
      toolCallTurn(first.toolCalls),
      { role: 'user', parts: [{ type: 'toolResult', name: 'lookup_order', result: 'shipped' }] },
    ], { tools, thinking: { level: 'LOW' } });
    const messages = messagesOf(bodies[1] ?? {});
    expect(messages[1]?.content).toEqual([
      { type: 'thinking', thinking: 'need the order status', signature: 'sig-think-1' },
      { type: 'tool_use', id: 'toolu_9', name: 'lookup_order', input: { id: '9' } },
    ]);
  });

  it('carries images and PDF documents, and refuses audio naming the transcription slot', async () => {
    const { provider, bodies } = scriptedClaude(() => messagesResponse([{ type: 'text', text: 'seen' }]));
    await provider.generate([{
      role: 'user',
      parts: [
        { type: 'media', mimeType: 'image/png', data: 'QUJD' },
        { type: 'media', mimeType: 'application/pdf', data: 'UERG' },
        { type: 'text', text: 'describe' },
      ],
    }]);
    expect(messagesOf(bodies[0] ?? {})[0]?.content).toEqual([
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } },
      { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'UERG' } },
      { type: 'text', text: 'describe' },
    ]);

    let caught: unknown;
    try {
      await provider.generate([{ role: 'user', parts: [{ type: 'media', mimeType: 'audio/ogg; codecs=opus', data: 'QUJD' }] }]);
    } catch (err) { caught = err; }
    expect(caught).toBeInstanceOf(LlmCapabilityError);
    if (caught instanceof LlmCapabilityError) expect(caught.capability).toBe('audioTranscription');
  });

  it('rejects invalid tool names and sanitizes schemas to the Anthropic subset', () => {
    expect(() => toClaudeMessagesRequest([userTextMessage('x')], {
      tools: [{ name: 'bad name!', description: 'd' }],
    }, 'claude-fixture-main')).toThrow(/tool name/);
    expect(sanitizeToolParametersForClaude(undefined)).toEqual({ type: 'object', properties: {} });
    expect(sanitizeToolParametersForClaude({ type: 'OBJECT', properties: { n: { type: ['INTEGER', 'NULL'] } } }))
      .toEqual({ type: 'object', properties: { n: { type: ['integer', 'null'] } } });
  });
});

describe('Claude response and error handling (#258 slice 3)', () => {
  it('maps usage, concatenates text blocks, and surfaces refusal text', () => {
    const result = fromClaudeMessagesResponse({
      content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }],
      usage: { input_tokens: 5, output_tokens: 3 },
    });
    expect(result).toEqual({ text: 'ab', toolCalls: [], usage: { promptTokens: 5, candidatesTokens: 3 } });
    expect(() => fromClaudeMessagesResponse({ content: [{ type: 'tool_use', id: 't', name: 'x', input: 'nope' }] }))
      .toThrow(/malformed tool call/);
    expect(() => fromClaudeMessagesResponse({})).toThrow(/malformed response/);
  });

  it('classifies auth, rate-limit with Retry-After, and overloaded errors, scrubbing the key', async () => {
    const auth = scriptedClaude(() => new Response(JSON.stringify({
      type: 'error', error: { type: 'authentication_error', message: `invalid x-api-key ${fixtureKey}` },
    }), { status: 401 }));
    let caught: unknown;
    try { await auth.provider.generate([userTextMessage('x')]); } catch (err) { caught = err; }
    expect(classifyLlmError(caught)).toBe('auth');
    expect(errorText(caught)).not.toContain(fixtureKey);
    expect(errorText(caught)).toContain('[redacted]');

    const limited = scriptedClaude(() => new Response(JSON.stringify({
      type: 'error', error: { type: 'rate_limit_error', message: 'slow down' },
    }), { status: 429, headers: { 'retry-after': '7' } }));
    caught = undefined;
    try { await limited.provider.generate([userTextMessage('x')]); } catch (err) { caught = err; }
    expect(classifyLlmError(caught)).toBe('transient');
    expect(caught instanceof Error && 'retryAfterMs' in caught ? caught.retryAfterMs : undefined).toBe(7000);

    const overloaded = scriptedClaude(() => new Response(JSON.stringify({
      type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' },
    }), { status: 529 }));
    caught = undefined;
    try { await overloaded.provider.generate([userTextMessage('x')]); } catch (err) { caught = err; }
    expect(classifyLlmError(caught)).toBe('transient');
  });

  it('classifies transport failures as transient and propagates aborts', async () => {
    const broken = new ClaudeProvider(resolveClaudeConfig(baseEnv), async () => { throw new Error(`dial failed for ${fixtureKey}`); });
    let caught: unknown;
    try { await broken.generate([userTextMessage('x')]); } catch (err) { caught = err; }
    expect(classifyLlmError(caught)).toBe('transient');
    expect(errorText(caught)).not.toContain(fixtureKey);

    const provider = new ClaudeProvider(resolveClaudeConfig(baseEnv), hangingClaudeTransport);
    const controller = new AbortController();
    const pending = provider.generate([userTextMessage('x')], { signal: controller.signal });
    controller.abort();
    caught = undefined;
    try { await pending; } catch (err) { caught = err; }
    expect(classifyLlmError(caught)).toBe('aborted');
  });

  it('honors the unified Settings model only inside the configured catalog', async () => {
    const { provider, bodies } = scriptedClaude(() => messagesResponse([{ type: 'text', text: 'ok' }]), {
      ...baseEnv,
      ANTHROPIC_FALLBACK_MODELS: 'claude-backup',
    });
    provider.setUnifiedModel(() => 'gemini-4-argon');
    await provider.generate([userTextMessage('x')]);
    expect(bodies[0]?.model).toBe('claude-fixture-main');
    provider.setUnifiedModel(() => 'claude-backup');
    await provider.generate([userTextMessage('x')]);
    expect(bodies[1]?.model).toBe('claude-backup');
  });

  it('claims honest capabilities: no grounded search, no audio transcription', () => {
    const { provider } = scriptedClaude(() => messagesResponse([{ type: 'text', text: 'ok' }]));
    expect(provider.id).toBe('claude');
    expect(provider.capabilities).toEqual({
      toolCalling: true, jsonSchema: true, multimodal: true,
      groundedSearch: false, thinking: true, audioTranscription: false, draftGeneration: true,
    });
  });
});
