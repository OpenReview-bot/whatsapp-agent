import { describe, expect, test } from 'bun:test';
import {
  createDraftProvider,
  DraftUnavailableError,
  type DraftModelRequest,
} from '../src/ai/providers/draft';
import { createFakeLlmProvider } from '../src/ai/providers/fake-provider';
import { resolveGeminiProviderModels } from '../src/ai/providers/gemini-models';
import type { LlmGenerateOptions, LlmMessage } from '../src/ai/providers/llm-provider';

const models = resolveGeminiProviderModels({});
const pinnedModel = models.defaultModel;

function draftRequest(patch: Partial<DraftModelRequest> = {}): DraftModelRequest {
  return {
    modelId: pinnedModel,
    inputJson: '{"brief":"Synthetic only"}',
    systemInstruction: 'Return an objective draft.',
    responseFormat: 'json',
    temperature: 0,
    maxOutputTokens: 2600,
    deadlineMs: 5000,
    signal: new AbortController().signal,
    ...patch,
  };
}


async function failure(run: Promise<unknown>): Promise<unknown> {
  try { await run; return undefined; }
  catch (error) { return error; }
}

describe('draft slot (#258 slice 4)', () => {
  test('provider-backed slot makes one exact-model JSON call and reports the verified model identity', async () => {
    const calls: Array<{ messages: LlmMessage[]; options: LlmGenerateOptions }> = [];
    const provider = createFakeLlmProvider(async (messages, options) => {
      calls.push({ messages, options });
      return { text: '{"objective":"تقرير"}', toolCalls: [], modelId: options.model };
    }, { id: 'fake', models });
    const slot = createDraftProvider({ provider });
    expect(slot.available).toBe(true);
    expect(slot.id).toBe('fake-draft');
    expect(slot.modelId).toBe(pinnedModel);
    const output = await slot.generateOnce(draftRequest());
    expect(output).toEqual({ text: '{"objective":"تقرير"}', actualModelId: pinnedModel });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.options).toMatchObject({
      model: pinnedModel,
      exactModel: true,
      temperature: 0,
      maxOutputTokens: 2600,
      responseMimeType: 'application/json',
      deadlineMs: 5000,
      systemInstruction: 'Return an objective draft.',
    });
    expect(calls[0]?.messages).toEqual([{ role: 'user', parts: [{ type: 'text', text: '{"brief":"Synthetic only"}' }] }]);
  });

  test('a reported model different from the pinned model fails closed instead of drafting', async () => {
    const provider = createFakeLlmProvider(async () => ({ text: '{}', toolCalls: [], modelId: 'some-other-model' }), { models });
    const slot = createDraftProvider({ provider });
    expect(await failure(slot.generateOnce(draftRequest()))).toMatchObject({ name: 'DraftProviderError', code: 'model_mismatch' });
  });

  test('a missing model identity fails closed instead of fabricating the pinned model', async () => {
    const provider = createFakeLlmProvider(async () => ({ text: '{}', toolCalls: [] }), { models });
    const slot = createDraftProvider({ provider });
    expect(await failure(slot.generateOnce(draftRequest()))).toMatchObject({ name: 'DraftProviderError', code: 'model_identity_unverified' });
  });

  test('tool calls surface as functionCalls so the planner rejects the proposal', async () => {
    const provider = createFakeLlmProvider(async (_messages, options) => ({
      text: '', toolCalls: [{ name: 'lookup', args: {} }], modelId: options.model,
    }), { models });
    const slot = createDraftProvider({ provider });
    const output = await slot.generateOnce(draftRequest());
    expect(output.functionCalls).toHaveLength(1);
  });

  test('empty or oversized draft text is an invalid response, never a draft', async () => {
    const empty = createDraftProvider({ provider: createFakeLlmProvider(async (_m, o) => ({ text: '   ', toolCalls: [], modelId: o.model }), { models }) });
    expect(await failure(empty.generateOnce(draftRequest()))).toMatchObject({ code: 'invalid_response' });
    const huge = createDraftProvider({ provider: createFakeLlmProvider(async (_m, o) => ({ text: 'x'.repeat(20_001), toolCalls: [], modelId: o.model }), { models }) });
    expect(await failure(huge.generateOnce(draftRequest()))).toMatchObject({ code: 'invalid_response' });
  });

  test('requests outside the draft contract are refused before any provider call', async () => {
    let calls = 0;
    const provider = createFakeLlmProvider(async (_m, o) => { calls += 1; return { text: '{}', toolCalls: [], modelId: o.model }; }, { models });
    const slot = createDraftProvider({ provider });
    expect(await failure(slot.generateOnce(draftRequest({ modelId: 'gemini-not-the-pin' })))).toMatchObject({ code: 'invalid_request' });
    expect(await failure(slot.generateOnce(draftRequest({ deadlineMs: 15_001 })))).toMatchObject({ code: 'invalid_request' });
    expect(await failure(slot.generateOnce(draftRequest({ maxOutputTokens: 2601 })))).toMatchObject({ code: 'invalid_request' });
    expect(calls).toBe(0);
  });

  test('a provider without the draft capability yields a typed unavailable refusal', async () => {
    const provider = createFakeLlmProvider(async () => ({ text: '{}', toolCalls: [] }), {
      models,
      capabilities: { toolCalling: true, jsonSchema: true, multimodal: true, groundedSearch: true, thinking: true, audioTranscription: true, draftGeneration: false },
    });
    const slot = createDraftProvider({ provider });
    expect(slot.available).toBe(false);
    expect(slot.unavailableReason).toContain('draftGeneration');
    expect(await failure(slot.generateOnce(draftRequest()))).toBeInstanceOf(DraftUnavailableError);
  });

  test('an unknown pinned model is fail-closed configuration, never a silent substitution', () => {
    const provider = createFakeLlmProvider(async () => ({ text: '{}', toolCalls: [] }), { models });
    const slot = createDraftProvider({ provider, modelId: 'model-from-another-era' });
    expect(slot.available).toBe(false);
    expect(slot.unavailableReason).toContain('model-from-another-era');
  });

  test('vertex options select the Vertex implementation with its exact pinning', async () => {
    const token = ['synthetic', 'bearer', 'never-live'].join('-');
    const urls: string[] = [];
    const slot = createDraftProvider({
      vertex: {
        projectId: 'synthetic-project',
        location: 'us-central1',
        modelId: 'gemini-synthetic-001',
        getAccessToken: () => Promise.resolve(token),
        fetch: (url) => {
          urls.push(url);
          return Promise.resolve(Response.json({
            modelVersion: 'gemini-synthetic-001',
            candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ text: '{"objective":"x"}' }] } }],
          }));
        },
      },
    });
    expect(slot.available).toBe(true);
    expect(slot.id).toBe('vertex-draft');
    expect(slot.modelId).toBe('gemini-synthetic-001');
    const output = await slot.generateOnce(draftRequest({ modelId: 'gemini-synthetic-001' }));
    expect(output.actualModelId).toBe('gemini-synthetic-001');
    expect(urls[0]).toContain('us-central1-aiplatform.googleapis.com');
  });

  test('invalid vertex configuration yields an unavailable slot with the reason, not a throw', () => {
    const slot = createDraftProvider({
      vertex: {
        projectId: 'not a project',
        location: 'us-central1',
        modelId: 'gemini-synthetic-001',
        getAccessToken: () => Promise.resolve('token'),
        fetch: () => Promise.resolve(Response.json({})),
      },
    });
    expect(slot.available).toBe(false);
    expect(slot.unavailableReason).toBeTruthy();
  });

  test('no provider and no vertex options is unavailable', async () => {
    const slot = createDraftProvider({});
    expect(slot.available).toBe(false);
    expect(await failure(slot.generateOnce(draftRequest()))).toBeInstanceOf(DraftUnavailableError);
  });
});
