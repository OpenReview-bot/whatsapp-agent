import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { createLlmProvider } from '../src/ai/provider-config';
import { isRecord } from '../src/ai/response-validation';

/**
 * #718: the live verification round-trips, run against a local stand-in server with placeholder
 * credentials. Each case builds the provider from environment variables exactly as an operator
 * would, then goes through the real fetch path: URL building, the auth header carrying the key,
 * the request body and the response parsing. Only the endpoint is local, so nothing here calls a
 * paid API. The real-credential run stays opt-in in tests/live-provider-verification.test.ts.
 */

const KEYS = { openai: ['placeholder', 'openai', 'key'].join('-'), claude: ['placeholder', 'claude', 'key'].join('-') };

interface Seen { path: string; auth: string | null; apiKey: string | null; version: string | null; body: Record<string, unknown> }
const seen: Seen[] = [];
let server: ReturnType<typeof Bun.serve>;

function reply(path: string): Response {
  if (path === '/v1/chat/completions') {
    return Response.json({
      id: 'chatcmpl-placeholder', object: 'chat.completion', model: 'placeholder-model',
      choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 7, completion_tokens: 1, total_tokens: 8 },
    });
  }
  if (path === '/v1/messages') {
    return Response.json({
      id: 'msg_placeholder', type: 'message', role: 'assistant', model: 'placeholder-model',
      content: [{ type: 'text', text: 'OK' }], stop_reason: 'end_turn', usage: { input_tokens: 7, output_tokens: 1 },
    });
  }
  return new Response('not found', { status: 404 });
}

beforeAll(() => {
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      const body: unknown = await request.json();
      seen.push({
        path,
        auth: request.headers.get('authorization'),
        apiKey: request.headers.get('x-api-key'),
        version: request.headers.get('anthropic-version'),
        body: isRecord(body) ? body : {},
      });
      return reply(path);
    },
  });
});
afterAll(() => { void server.stop(true); });

const ask = [{ role: 'user' as const, parts: [{ type: 'text' as const, text: 'Reply with the single word OK.' }] }];
const base = () => `http://127.0.0.1:${server.port}`;

describe('provider rehearsal with placeholder credentials (#718)', () => {
  it('OpenAI-compatible: env wiring, bearer key, request body and parsed reply', async () => {
    seen.length = 0;
    const provider = createLlmProvider({
      LLM_PROVIDER: 'openai-compatible', OPENAI_COMPATIBLE_BASE_URL: `${base()}/v1`,
      OPENAI_COMPATIBLE_MODEL: 'placeholder-model', OPENAI_COMPATIBLE_API_KEY: KEYS.openai,
    });
    const result = await provider.generate(ask, { model: provider.models.defaultModel, maxOutputTokens: 16, deadlineMs: 5_000 });
    expect(result.text.trim()).toBe('OK');
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ path: '/v1/chat/completions', auth: `Bearer ${KEYS.openai}` });
    expect(seen[0]?.body.model).toBe('placeholder-model');
    expect(JSON.stringify(seen[0]?.body.messages)).toContain('Reply with the single word OK.');
  });

  it('Claude: env wiring, x-api-key, version header, request body and parsed reply', async () => {
    seen.length = 0;
    const provider = createLlmProvider({
      LLM_PROVIDER: 'claude', ANTHROPIC_BASE_URL: base(), ANTHROPIC_MODEL: 'placeholder-model', ANTHROPIC_API_KEY: KEYS.claude,
    });
    const result = await provider.generate(ask, { model: provider.models.defaultModel, maxOutputTokens: 16, deadlineMs: 5_000 });
    expect(result.text.trim()).toBe('OK');
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ path: '/v1/messages', apiKey: KEYS.claude, auth: null });
    expect(seen[0]?.version).toBeTruthy();
    expect(seen[0]?.body).toMatchObject({ model: 'placeholder-model', max_tokens: 16 });
  });
});
