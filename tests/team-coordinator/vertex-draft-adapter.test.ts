import { expect, test } from 'bun:test';
import type { DraftModelRequest } from '../../src/agent/team-coordinator/planner';
import { VertexDraftAdapter, type VertexDraftAdapterOptions } from '../../src/ai/providers/vertex-draft';

const modelId = 'gemini-synthetic-001';
const token = ['synthetic', 'bearer', 'never-live'].join('-');
const candidateText = '{"objective":"تقرير صناعي"}';

const modelRequest: DraftModelRequest = {
  modelId, inputJson: '{"brief":"Synthetic only"}', systemInstruction: 'Return an objective draft.',
  responseFormat: 'json', temperature: 0, maxOutputTokens: 2600, deadlineMs: 5000, signal: new AbortController().signal,
};

function response(parts: readonly unknown[] = [{ text: candidateText }], version = modelId, finishReason = 'STOP') {
  return Response.json({ modelVersion: version, candidates: [{ finishReason, content: { role: 'model', parts } }] });
}

function fixture(patch: Partial<VertexDraftAdapterOptions> = {}) {
  const calls: { url: string; init: RequestInit }[] = [];
  const tokenSignals: AbortSignal[] = [];
  const options: VertexDraftAdapterOptions = {
    projectId: 'synthetic-project', location: 'us-central1', modelId,
    getAccessToken(signal) { tokenSignals.push(signal); return Promise.resolve(token); },
    fetch(url, init) { calls.push({ url, init }); return Promise.resolve(response()); },
    ...patch,
  };
  return { adapter: new VertexDraftAdapter(options), calls, tokenSignals, options };
}

async function failure(run: Promise<unknown>): Promise<unknown> {
  try { await run; return undefined; }
  catch (error) { return error; }
}

test('posts once to the fixed official regional endpoint with an exact model, bearer and JSON-only contents', async () => {
  const { adapter, calls, tokenSignals, options } = fixture();
  expect(Reflect.set(options, 'location', 'europe-west1')).toBe(true);
  const output = await adapter.generateOnce(modelRequest);
  expect(output).toEqual({ text: candidateText, actualModelId: modelId });
  expect(calls).toHaveLength(1);
  expect(tokenSignals).toHaveLength(1);
  const first = calls[0];
  expect(first?.url).toBe('https://us-central1-aiplatform.googleapis.com/v1/projects/synthetic-project/locations/us-central1/publishers/google/models/gemini-synthetic-001:generateContent');
  expect(first?.init).toMatchObject({ method: 'POST', redirect: 'error', signal: tokenSignals[0] });
  expect(new Headers(first?.init.headers).get('Authorization')).toBe('Bearer ' + token);
  const body = first?.init.body;
  if (typeof body !== 'string') throw new Error('Expected serialized fixture request');
  expect(JSON.parse(body)).toEqual({
    systemInstruction: { parts: [{ text: modelRequest.systemInstruction }] },
    contents: [{ role: 'user', parts: [{ text: modelRequest.inputJson }] }],
    generationConfig: { candidateCount: 1, temperature: 0, maxOutputTokens: 2600, responseMimeType: 'application/json' },
  });
  const global = fixture({ location: 'global' });
  await global.adapter.generateOnce(modelRequest);
  expect(global.calls[0]?.url).toBe('https://aiplatform.googleapis.com/v1/projects/synthetic-project/locations/global/publishers/google/models/gemini-synthetic-001:generateContent');
});

test('rejects bad configuration and cross-model requests before acquiring credentials', async () => {
  const { adapter, calls, tokenSignals } = fixture();
  for (const patch of [{ projectId: '../elsewhere' }, { location: 'elsewhere.invalid' }, { modelId: 'gemini-x?api_key=1' }]) {
    expect(() => fixture(patch)).toThrow('invalid_config');
  }
  for (const patch of [{ modelId: 'different-approved-model' }, { deadlineMs: 0 }, { maxOutputTokens: 12_000 }]) {
    expect(await failure(adapter.generateOnce({ ...modelRequest, ...patch }))).toMatchObject({ code: 'invalid_request' });
  }
  expect(tokenSignals).toHaveLength(0);
  expect(calls).toHaveLength(0);
});

test('rejects missing or different model versions, truncation, tools and oversized body or text', async () => {
  const providerResponses = [
    Response.json({ candidates: [] }), response(undefined, 'gemini-synthetic-002'),
    response([{ text: candidateText }], modelId, 'MAX_TOKENS'),
    response([{ text: candidateText }, { functionCall: { name: 'fixture_tool' } }]),
    response([{ text: candidateText, executableCode: { code: 'not run' } }]),
    response([{ text: 'ع'.repeat(10_001) }]),
    new Response(' '.repeat(200_000), { headers: { 'content-type': 'application/json' } }),
  ];
  for (const providerResponse of providerResponses) {
    let requests = 0;
    const { adapter } = fixture({ fetch: () => { requests++; return Promise.resolve(providerResponse); } });
    const error = await failure(adapter.generateOnce(modelRequest));
    expect(error).toMatchObject({ code: 'invalid_response' });
    expect(requests).toBe(1);
  }
});

test('does not retry for HTTP or credential errors and never leaks the upstream exception or response body', async () => {
  for (const status of [401, 403, 404, 429]) {
    let requests = 0;
    const { adapter } = fixture({ fetch: () => {
      requests++;
      return Promise.resolve(new Response(token + ' private response', { status }));
    } });
    const error = await failure(adapter.generateOnce(modelRequest));
    expect(error).toMatchObject({ code: 'request_failed' });
    expect(String(error)).not.toContain(token);
    expect(String(error)).not.toContain('private response');
    expect(requests).toBe(1);
  }
  const tokenFail = fixture({ getAccessToken: () => Promise.reject(new Error(token)) });
  const error = await failure(tokenFail.adapter.generateOnce(modelRequest));
  expect(error).toMatchObject({ code: 'token_unavailable' });
  expect(String(error)).not.toContain(token);
  expect(tokenFail.calls).toHaveLength(0);
});

test('the single deadline covers token, fetch and response body; late credentials never dispatch', async () => {
  let completeToken: ((value: string) => void) | undefined;
  const noTokenYet = fixture({ getAccessToken: () => new Promise(resolve => { completeToken = resolve; }) });
  expect(await failure(noTokenYet.adapter.generateOnce({ ...modelRequest, deadlineMs: 15 }))).toMatchObject({ code: 'deadline' });
  if (!completeToken) throw new Error('Expected token provider to start');
  completeToken(token);
  await Promise.resolve();
  expect(noTokenYet.calls).toHaveLength(0);

  const stuckFetch = fixture({ fetch: () => new Promise(() => undefined) });
  expect(await failure(stuckFetch.adapter.generateOnce({ ...modelRequest, deadlineMs: 15 }))).toMatchObject({ code: 'deadline' });
  let cancelled = false;
  const stuckBody = fixture({ fetch: () => Promise.resolve(new Response(new ReadableStream<Uint8Array>({
    cancel() { cancelled = true; },
  }), { headers: { 'content-type': 'application/json' } })) });
  expect(await failure(stuckBody.adapter.generateOnce({ ...modelRequest, deadlineMs: 15 }))).toMatchObject({ code: 'deadline' });
  expect(cancelled).toBe(true);

  const alreadyAborted = fixture();
  expect(await failure(alreadyAborted.adapter.generateOnce({ ...modelRequest, signal: AbortSignal.abort(token) })))
    .toMatchObject({ code: 'deadline' });
  expect(alreadyAborted.tokenSignals).toHaveLength(0);
});
