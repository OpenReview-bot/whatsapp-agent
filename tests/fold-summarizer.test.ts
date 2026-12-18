import { expect, test } from 'bun:test';
import { createLlmFoldSummarizer } from '../src/ai/fold-summarizer';
import type { GeminiGenerateOptions } from '../src/ai/gemini-client';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

test('fold summarizer requests structured output with a budget for reasoning and retries empty output once', async () => {
  const requests: GeminiGenerateOptions[] = [];
  const summarize = createLlmFoldSummarizer(llmProviderFromGeminiStub({
    generateContent: async (_contents, options) => {
      if (options) requests.push(options);
      return { text: requests.length === 1 ? '' : '{"topic":"Hours","summary":"Office opens at 9 AM","factsExtracted":[]}' };
    }
  }), () => 'gemini-4-neon');
  expect(await summarize({chatId:'fixture',tier:1,messages:[]})).toEqual({topic:'Hours',summary:'Office opens at 9 AM',factsExtracted:[]});
  expect(requests).toHaveLength(2);
  expect(requests[0]?.maxOutputTokens).toBeGreaterThanOrEqual(4096);
  expect(requests[0]?.responseSchema).toBeDefined();
  expect(requests[1]?.maxOutputTokens).toBeGreaterThanOrEqual(requests[0]?.maxOutputTokens ?? 0);
});

test('fold summarizer rejects repeated invalid output without inventing a summary', async () => {
  let calls = 0;
  const summarize = createLlmFoldSummarizer(llmProviderFromGeminiStub({generateContent:async()=>{calls++;return {text:'{"topic":"Hours","summary":""}'}}}), ()=>'gemini-4-neon');
  let caught: unknown;
  try {
    await summarize({ chatId: 'fixture', tier: 1, messages: [] });
  } catch (err) {
    caught = err;
  }
  expect(caught instanceof Error ? caught.message : '').toContain('Invalid fold model output');
  expect(calls).toBe(2);
});
