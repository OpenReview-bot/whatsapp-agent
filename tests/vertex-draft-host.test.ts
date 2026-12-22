import { describe, expect, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { createFakeLlmProvider } from '../src/ai/providers/fake-provider';
import { createHostDraftProvider, resolveVertexDraftMount } from '../src/ai/providers/vertex-draft-host';

const accessToken = ['synthetic', 'host', 'token', 'never-live'].join('-');
const modelId = 'gemini-synthetic-001';

function serviceAccountJson(): string {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return JSON.stringify({
    type: 'service_account',
    project_id: 'synthetic-project',
    private_key_id: 'synthetic-key-id',
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    client_email: 'draft@synthetic-project.iam.gserviceaccount.com',
    token_uri: 'https://oauth2.googleapis.com/token',
  });
}

function vertexEnv(patch: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    VERTEX_DRAFT_PROJECT: 'synthetic-project',
    VERTEX_DRAFT_LOCATION: 'us-central1',
    VERTEX_DRAFT_MODEL: modelId,
    VERTEX_DRAFT_SERVICE_ACCOUNT_JSON: serviceAccountJson(),
    ...patch,
  };
}

function fakeFetch(vertexCalls: { url: string; init: RequestInit }[]) {
  return (url: string, init: RequestInit) => {
    if (url === 'https://oauth2.googleapis.com/token') {
      return Promise.resolve(new Response(JSON.stringify({ access_token: accessToken, expires_in: 3600, token_type: 'Bearer' }), {
        headers: { 'content-type': 'application/json' },
      }));
    }
    vertexCalls.push({ url, init });
    return Promise.resolve(Response.json({
      modelVersion: modelId,
      candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ text: '{"objective":"صناعي"}' }] } }],
    }));
  };
}

const draftRequest = {
  modelId, inputJson: '{"brief":"Synthetic only"}', systemInstruction: 'Return an objective draft.',
  responseFormat: 'json' as const, temperature: 0 as const, maxOutputTokens: 2600, deadlineMs: 5000,
  signal: new AbortController().signal,
};

describe('production Vertex draft mount (#258 slice 6)', () => {
  test('unconfigured Vertex leaves the provider-backed slot as the default', () => {
    const mount = resolveVertexDraftMount({});
    expect(mount.status).toBe('not_configured');
    const provider = createFakeLlmProvider(async (_m, o) => ({ text: '{}', toolCalls: [], modelId: o.model }));
    const slot = createHostDraftProvider({ provider, env: {} });
    expect(slot.available).toBe(true);
    expect(slot.id).not.toBe('vertex-draft');
    expect(slot.mount?.implementation).toBe('provider-backed');
  });

  test('explicit Vertex config mounts the REST implementation end to end through the slot', async () => {
    const vertexCalls: { url: string; init: RequestInit }[] = [];
    const slot = createHostDraftProvider({ env: vertexEnv(), fetch: fakeFetch(vertexCalls) });
    expect(slot.available).toBe(true);
    expect(slot.id).toBe('vertex-draft');
    expect(slot.modelId).toBe(modelId);
    expect(slot.mount).toMatchObject({ implementation: 'vertex-rest', tokenSource: 'service_account', projectId: 'synthetic-project', location: 'us-central1' });
    const out = await slot.generateOnce(draftRequest);
    expect(out).toEqual({ text: '{"objective":"صناعي"}', actualModelId: modelId });
    expect(vertexCalls).toHaveLength(1);
    expect(new Headers(vertexCalls[0]?.init.headers).get('Authorization')).toBe(`Bearer ${accessToken}`);
    expect(slot.health?.()).toMatchObject({ implementation: 'vertex-rest', tokenCached: true });
    expect(JSON.stringify(slot.health?.())).not.toContain(accessToken);
  });

  test('partial or invalid explicit Vertex config fails closed instead of substituting the provider slot', async () => {
    const provider = createFakeLlmProvider(async (_m, o) => ({ text: '{}', toolCalls: [], modelId: o.model }));
    for (const env of [
      vertexEnv({ VERTEX_DRAFT_MODEL: undefined }),
      vertexEnv({ VERTEX_DRAFT_SERVICE_ACCOUNT_JSON: 'not json' }),
      vertexEnv({ VERTEX_DRAFT_PROJECT: '../elsewhere' }),
      vertexEnv({ VERTEX_DRAFT_TOKEN_SOURCE: 'carrier-pigeon' }),
      { VERTEX_DRAFT_MODEL: modelId },
    ]) {
      const slot = createHostDraftProvider({ provider, env, fetch: fakeFetch([]) });
      expect(slot.available).toBe(false);
      expect(slot.unavailableReason).toContain('Vertex');
      const error = await slot.generateOnce(draftRequest).catch((e: unknown) => e);
      expect(String(error)).toContain('unavailable');
      expect(JSON.stringify(slot.unavailableReason)).not.toContain('private_key');
    }
  });

  test('service-account file and metadata token sources resolve through the same mount', async () => {
    const json = serviceAccountJson();
    const fileMount = resolveVertexDraftMount(
      vertexEnv({ VERTEX_DRAFT_SERVICE_ACCOUNT_JSON: undefined, VERTEX_DRAFT_SERVICE_ACCOUNT_FILE: '/synthetic/sa.json' }),
      { readFile: (path) => { expect(path).toBe('/synthetic/sa.json'); return json; } },
    );
    expect(fileMount.status).toBe('ready');
    const metadataMount = resolveVertexDraftMount(
      vertexEnv({ VERTEX_DRAFT_SERVICE_ACCOUNT_JSON: undefined, VERTEX_DRAFT_TOKEN_SOURCE: 'metadata' }),
    );
    expect(metadataMount.status).toBe('ready');
    if (metadataMount.status === 'ready') expect(metadataMount.describe.tokenSource).toBe('metadata');
    const adcMount = resolveVertexDraftMount(
      { VERTEX_DRAFT_MODEL: modelId, GOOGLE_CLOUD_PROJECT: 'synthetic-project', GOOGLE_APPLICATION_CREDENTIALS: '/synthetic/adc.json' },
      { readFile: () => json },
    );
    expect(adcMount.status).toBe('ready');
  });

  test('token exchange failure surfaces as the slot token refusal with no Vertex dispatch', async () => {
    const vertexCalls: { url: string; init: RequestInit }[] = [];
    const failingFetch = (url: string, init: RequestInit) => url === 'https://oauth2.googleapis.com/token'
      ? Promise.resolve(new Response('upstream secret prose', { status: 500 }))
      : fakeFetch(vertexCalls)(url, init);
    const slot = createHostDraftProvider({ env: vertexEnv(), fetch: failingFetch });
    const error = await slot.generateOnce(draftRequest).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'token_unavailable' });
    expect(String(error)).not.toContain('upstream secret prose');
    expect(vertexCalls).toHaveLength(0);
  });
});
