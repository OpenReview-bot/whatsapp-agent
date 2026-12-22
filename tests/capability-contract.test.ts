import { describe, expect, it } from 'bun:test';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Hono } from 'hono';
import { testDataDir } from './helpers/test-data-dir';
import { createCapabilities, registerCapabilityRoutes } from '../src/agent/capabilities-api';
import { WebScout } from '../src/agent/web-scout';
import { createWebSearchProvider } from '../src/ai/providers/web-search';
import { createUnavailableTranscription, createUnavailableTts } from '../src/ai/providers/speech';
import { createUnavailableDraft } from '../src/ai/providers/draft';
import { createFakeLlmProvider } from '../src/ai/providers/fake-provider';
import {
  CAPABILITY_CONTRACT_VERSION, CAPABILITY_DECLARATIONS, describeCapabilities, negotiateCapabilityContract,
} from '../src/agent/capability-contract';

// #208: a caller negotiates the capability contract before using it. A missing dependency is reported
// per capability instead of crashing the caller, an incompatible version is refused, and a caller that
// names no version keeps the legacy contract.
const OWNER_TOKEN = ['test', 'owner', 'token'].join('-');

function app(capabilities: ReturnType<typeof createCapabilities>) {
  const server = new Hono();
  registerCapabilityRoutes(server, capabilities, OWNER_TOKEN);
  const request = (path: string, headers: Record<string, string> = {}, init: { method?: string; body?: string } = {}) =>
    server.request(path, { ...init, headers: { 'x-agent-owner-token': OWNER_TOKEN, ...headers } });
  return { request };
}

describe('capability contract negotiation (#208)', () => {
  it('serves the recorded compatibility fixture, so a shape change cannot pass unnoticed', () => {
    const fixture = JSON.parse(readFileSync(join(import.meta.dir, '..', 'fixtures', 'capability-contract', 'v1.json'), 'utf8'));
    expect(fixture.contractVersion).toBe(CAPABILITY_CONTRACT_VERSION);
    expect(CAPABILITY_DECLARATIONS.map(({ id, version, requires }) => ({ id, version, requires: [...requires] })))
      .toEqual(fixture.capabilities);
  });

  it('keeps the legacy caller working and refuses a version it does not serve', () => {
    expect(negotiateCapabilityContract(undefined)).toEqual({ ok: true, version: CAPABILITY_CONTRACT_VERSION });
    expect(negotiateCapabilityContract('1')).toEqual({ ok: true, version: CAPABILITY_CONTRACT_VERSION });
    expect(negotiateCapabilityContract(1)).toEqual({ ok: true, version: CAPABILITY_CONTRACT_VERSION });
    expect(negotiateCapabilityContract(2)).toEqual({ ok: false, code: 'VERSION_MISMATCH' });
    expect(negotiateCapabilityContract('99')).toEqual({ ok: false, code: 'VERSION_MISMATCH' });
    expect(negotiateCapabilityContract('v1')).toEqual({ ok: false, code: 'INVALID_VERSION' });
    expect(negotiateCapabilityContract(0)).toEqual({ ok: false, code: 'INVALID_VERSION' });
    expect(negotiateCapabilityContract(1.5)).toEqual({ ok: false, code: 'INVALID_VERSION' });
  });

  it('reports a missing dependency per capability instead of crashing', () => {
    const full = describeCapabilities(() => true);
    expect(full.every((capability) => capability.available)).toBe(true);

    const withoutSales = describeCapabilities((key) => key !== 'salesAgent');
    expect(withoutSales.find((capability) => capability.id === 'sales')).toEqual({ id: 'sales', version: 1, available: false, missing: ['salesAgent'] });
    expect(withoutSales.find((capability) => capability.id === 'documents')?.available).toBe(true);

    // A dependency check that throws is a missing dependency, never an available capability.
    const throwing = describeCapabilities((key) => {
      if (key === 'registry') throw new Error('store unavailable');
      return true;
    });
    expect(throwing.find((capability) => capability.id === 'operator')).toEqual({ id: 'operator', version: 1, available: false, missing: ['registry'] });
  });

  it('answers the capability route for a legacy caller, refuses a wrong version, and survives a partial install', async () => {
    const fullDir = testDataDir('capabilities-full');
    const full = createCapabilities(fullDir, llmProviderFromGeminiStub({ generateContent: async () => ({text: '{}'}) }));
    try {
      const { request } = app(full);
      const legacy = await request('/api/agent/capabilities');
      expect(legacy.status).toBe(200);
      const body: { contractVersion: number; capabilities: Array<{ id: string; available: boolean }> } = await legacy.json();
      expect(body.contractVersion).toBe(1);
      expect(body.capabilities.map((capability) => capability.id)).toContain('knowledge');
      expect(body.capabilities.every((capability) => capability.available)).toBe(true);
      const noScout = await app({ ...full, webScout: undefined }).request('/api/agent/capabilities');
      const { capabilities: partial }: typeof body = await noScout.json();
      expect(partial.find((item) => item.id === 'web_scout')?.available).toBe(false);
      expect(partial.find((item) => item.id === 'planner')?.available).toBe(true);

      // #258: a scout whose WebSearch slot is unavailable reports web_scout
      // unavailable instead of claiming grounded search it cannot perform.
      const unavailableScout = new WebScout(createWebSearchProvider(createFakeLlmProvider(async () => ({ text: 'x', toolCalls: [] }), {
        capabilities: { toolCalling: true, jsonSchema: true, multimodal: true, groundedSearch: false, thinking: false, audioTranscription: false, draftGeneration: true },
      })));
      const unavailable = await app({ ...full, webScout: unavailableScout }).request('/api/agent/capabilities');
      const { capabilities: degraded }: typeof body = await unavailable.json();
      expect(degraded.find((item) => item.id === 'web_scout')?.available).toBe(false);
      const search = await app({ ...full, webScout: unavailableScout }).request('/api/brands/default/web/search', { 'content-type': 'application/json' }, {
        method: 'POST',
        body: JSON.stringify({ question: 'ما آخر أخبار الطرق اليوم؟' }),
      });
      expect(search.status).toBe(503);

      // #258 slice 3: speech capabilities negotiate from their slots — the
      // Gemini-backed runtime offers both; an unavailable slot reports its
      // capability unavailable instead of claiming speech it cannot do.
      expect(body.capabilities.find((item) => item.id === 'voice_transcription')?.available).toBe(true);
      expect(body.capabilities.find((item) => item.id === 'voice_synthesis')?.available).toBe(true);
      const noSpeech = await app({
        ...full,
        transcription: createUnavailableTranscription('provider cannot take audio'),
        tts: createUnavailableTts('no Google TTS credentials'),
      }).request('/api/agent/capabilities');
      const speechlessBody: { capabilities: Array<{ id: string; version: number; available: boolean; missing: string[] }> } = await noSpeech.json();
      const speechless = speechlessBody.capabilities;
      expect(speechless.find((item) => item.id === 'voice_transcription')).toEqual({ id: 'voice_transcription', version: 1, available: false, missing: ['voiceTranscription'] });
      expect(speechless.find((item) => item.id === 'voice_synthesis')).toEqual({ id: 'voice_synthesis', version: 1, available: false, missing: ['voiceSynthesis'] });
      expect(speechless.find((item) => item.id === 'knowledge')?.available).toBe(true);

      // #258 slice 4: objective drafting negotiates from the draft slot.
      expect(body.capabilities.find((item) => item.id === 'objective_draft')?.available).toBe(true);
      const noDraft = await app({
        ...full,
        draft: createUnavailableDraft('provider cannot pin draft generation'),
      }).request('/api/agent/capabilities');
      const draftlessBody: { capabilities: Array<{ id: string; version: number; available: boolean; missing: string[] }> } = await noDraft.json();
      expect(draftlessBody.capabilities.find((item) => item.id === 'objective_draft')).toEqual({ id: 'objective_draft', version: 1, available: false, missing: ['draftGeneration'] });

      expect((await request('/api/agent/capabilities', { 'x-agent-contract-version': '2' })).status).toBe(409);
      expect((await request('/api/agent/capabilities', { 'x-agent-contract-version': 'nope' })).status).toBe(400);

      // The status route keeps its old fields and adds the contract version.
      const status: { available: boolean; contractVersion: number; configuredTools: number } = await (await request('/api/agent/status')).json();
      expect(status.available).toBe(true);
      expect(status.contractVersion).toBe(1);
      expect(typeof status.configuredTools).toBe('number');
    } finally {
      full.close();
      rmSync(fullDir, { recursive: true, force: true });
    }

    // No model configured: the model-backed capabilities report the missing dependency, the route
    // still answers 200, and nothing throws.
    const emptyDir = testDataDir('capabilities-empty');
    const withoutModel = createCapabilities(emptyDir);
    try {
      const { request } = app(withoutModel);
      const response = await request('/api/agent/capabilities');
      expect(response.status).toBe(200);
      const body: { capabilities: Array<{ id: string; available: boolean; missing: string[] }> } = await response.json();
      const sales = body.capabilities.find((capability) => capability.id === 'sales');
      expect(sales?.available).toBe(false);
      expect(sales?.missing).toEqual(['salesAgent']);
      expect(body.capabilities.find((capability) => capability.id === 'knowledge')?.available).toBe(true);
    } finally {
      withoutModel.close();
      rmSync(emptyDir, { recursive: true, force: true });
    }
  });
});
