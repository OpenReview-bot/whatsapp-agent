import { describe, expect, test } from 'bun:test';
import { toClaudeMessagesRequest } from '../src/ai/providers/claude-provider';
import type { LlmGenerateOptions, LlmMessage } from '../src/ai/providers/llm-provider';
import { toOpenAiChatRequest } from '../src/ai/providers/openai-compatible-provider';

const hi: LlmMessage[] = [{ role: 'user', parts: [{ type: 'text', text: 'hi' }] }];
const tool = (name: string) => ({ name, description: name, parameters: { type: 'object', properties: {} } });
const three = [tool('a__one'), tool('b__two'), tool('c__three')];
const declaredNames = (body: Record<string, unknown>, key: (t: unknown) => string): string[] =>
  Array.isArray(body.tools) ? body.tools.map(key) : [];
const claudeName = (t: unknown): string => (t && typeof t === 'object' && 'name' in t ? String(t.name) : '');
const openAiName = (t: unknown): string =>
  t && typeof t === 'object' && 'function' in t && t.function && typeof t.function === 'object' && 'name' in t.function
    ? String(t.function.name) : '';

describe('forcing several tools keeps the model inside that set', () => {
  const forcedTwo: LlmGenerateOptions = { tools: three, toolChoice: { mode: 'any', allowedToolNames: ['a__one', 'b__two'] } };

  test('Claude declares only the forced tools on the forcing request', () => {
    const body = toClaudeMessagesRequest(hi, forcedTwo, 'claude-model');
    expect(body.tool_choice).toEqual({ type: 'any' });
    expect(declaredNames(body, claudeName)).toEqual(['a__one', 'b__two']);
  });

  test('OpenAI-compatible declares only the forced tools on the forcing request', () => {
    const body = toOpenAiChatRequest(hi, forcedTwo, 'gpt-model');
    expect(body.tool_choice).toBe('required');
    expect(declaredNames(body, openAiName)).toEqual(['a__one', 'b__two']);
  });

  test('a request with no forcing declares every tool', () => {
    expect(declaredNames(toClaudeMessagesRequest(hi, { tools: three }, 'claude-model'), claudeName)).toHaveLength(3);
    expect(declaredNames(toOpenAiChatRequest(hi, { tools: three }, 'gpt-model'), openAiName)).toHaveLength(3);
  });
});

describe('Claude never pairs a forced tool choice with extended thinking', () => {
  test('thinking keeps an automatic choice, which the API accepts', () => {
    const body = toClaudeMessagesRequest(hi, {
      tools: three, thinking: { level: 'LOW' }, toolChoice: { mode: 'any', allowedToolNames: ['a__one'] },
    }, 'claude-model');
    expect(body.thinking).toMatchObject({ type: 'enabled' });
    expect(body.tool_choice).toEqual({ type: 'auto' });
  });
});
