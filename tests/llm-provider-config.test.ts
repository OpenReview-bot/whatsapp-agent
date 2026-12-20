import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createLlmProvider, resolveLlmProviderConfig } from '../src/ai/provider-config';
import { runDoctor, type DoctorProbes } from '../src/doctor';
import { createApiServer } from '../src/server/api';
import { MemoryStore } from '../src/domain/memory-store';
import { SSEBroadcaster } from '../src/server/sse';
import { DiagnosticsCore } from '../src/observability/diagnostics-core';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { createFakeLlmProvider } from '../src/ai/providers/fake-provider';

// Built dynamically so the secret scanner never sees a static key fixture.
const fixtureKey = ['fixture', 'gemini', 'key'].join('-');

describe('resolveLlmProviderConfig (#258)', () => {
  it('defaults to the Gemini provider when LLM_PROVIDER is unset', () => {
    expect(resolveLlmProviderConfig({}).providerId).toBe('gemini');
    expect(resolveLlmProviderConfig({ LLM_PROVIDER: ' gemini ' }).providerId).toBe('gemini');
    expect(resolveLlmProviderConfig({ LLM_PROVIDER: 'GEMINI' }).providerId).toBe('gemini');
  });

  it('fails closed at boot with a teaching error for an unknown provider', () => {
    expect(() => resolveLlmProviderConfig({ LLM_PROVIDER: 'openai' })).toThrow(/LLM_PROVIDER must be one of gemini, openai-compatible, claude/);
    expect(() => createLlmProvider({ LLM_PROVIDER: 'bogus', GEMINI_PROVIDER: 'api_key', GEMINI_API_KEY: fixtureKey })).toThrow(/LLM_PROVIDER/);
  });

  it('resolves the Claude selection through the shared factory (#258 slice 3)', () => {
    const config = resolveLlmProviderConfig({ LLM_PROVIDER: ' Claude ', ANTHROPIC_API_KEY: fixtureKey, ANTHROPIC_MODEL: 'claude-fixture' });
    expect(config.providerId).toBe('claude');
    expect(config.claude?.model).toBe('claude-fixture');
    const provider = createLlmProvider({ LLM_PROVIDER: 'claude', ANTHROPIC_API_KEY: fixtureKey, ANTHROPIC_MODEL: 'claude-fixture' });
    expect(provider.id).toBe('claude');
    expect(provider.capabilities.audioTranscription).toBe(false);
    expect(provider.models.defaultModel).toBe('claude-fixture');
    expect(() => resolveLlmProviderConfig({ LLM_PROVIDER: 'claude' })).toThrow(/ANTHROPIC_MODEL is required/);
  });

  it('builds the Gemini adapter through the shared factory', () => {
    const provider = createLlmProvider({ GEMINI_PROVIDER: 'api_key', GEMINI_API_KEY: fixtureKey });
    expect(provider.id).toBe('gemini');
    expect(provider.capabilities.groundedSearch).toBe(true);
    expect(provider.models.defaultModel).toBe('gemini-4-argon');
  });
});

describe('composition roots resolve the LLM provider from configuration (#258)', () => {
  const root = join(import.meta.dir, '..');
  for (const file of ['src/index.ts', 'src/cli.ts', 'src/mcp/cli.ts']) {
    it(`${file} builds its provider through createLlmProvider`, () => {
      const source = readFileSync(join(root, file), 'utf8');
      expect(source).toContain('createLlmProvider(');
      expect(source).not.toMatch(/new GeminiClient\(/);
      expect(source).not.toMatch(/new GeminiProvider\(/);
    });
  }

  it('no module outside src/ai/providers imports Gemini-specific types', () => {
    const offenders: string[] = [];
    const scan = (dir: string) => {
      for (const entry of require('node:fs').readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) { scan(path); continue; }
        if (!entry.name.endsWith('.ts')) continue;
        const rel = path.slice(root.length + 1);
        if (rel.startsWith('src/ai/providers/') || rel === 'src/ai/gemini-client.ts' || rel === 'src/ai/provider-config.ts') continue;
        const source = readFileSync(path, 'utf8');
        if (/from '[^']*gemini-client'/.test(source)) offenders.push(rel);
      }
    };
    scan(join(root, 'src'));
    expect(offenders).toEqual([]);
  });
});

function probes(env: Record<string, string | undefined>, overrides: Partial<DoctorProbes> = {}): DoctorProbes {
  return { bunVersion: '1.4.4', env, openStorage: () => 0, uiBuilt: () => true, gcloudAuthenticated: async () => false, sessionPaired: () => true, ...overrides };
}

describe('doctor names the active LLM provider (#258)', () => {
  it('passes naming gemini by default', async () => {
    const report = await runDoctor(probes({ GEMINI_PROVIDER: 'api_key', GEMINI_API_KEY: fixtureKey }, { verifyModelKey: async () => true }));
    const check = report.checks.find((c) => c.id === 'llm-provider');
    expect(check?.level).toBe('pass');
    expect(check?.label).toContain('gemini');
  });

  it('fails with the teaching error for an unknown LLM_PROVIDER', async () => {
    const report = await runDoctor(probes({ LLM_PROVIDER: 'openai', GEMINI_PROVIDER: 'api_key', GEMINI_API_KEY: fixtureKey }, { verifyModelKey: async () => true }));
    const check = report.checks.find((c) => c.id === 'llm-provider');
    expect(check?.level).toBe('fail');
    expect(check?.detail).toContain('LLM_PROVIDER must be one of gemini, openai-compatible, claude');
  });

  it('passes an OpenAI-compatible configuration without demanding Gemini auth (#258)', async () => {
    const report = await runDoctor(probes({
      LLM_PROVIDER: 'openai-compatible',
      OPENAI_COMPATIBLE_BASE_URL: 'https://compat.example.com/v1',
      OPENAI_COMPATIBLE_API_KEY: fixtureKey,
      OPENAI_COMPATIBLE_MODEL: 'compat-main',
    }));
    const providerCheck = report.checks.find((c) => c.id === 'llm-provider');
    expect(providerCheck?.level).toBe('pass');
    expect(providerCheck?.label).toContain('openai-compatible');
    const authCheck = report.checks.find((c) => c.id === 'model-auth');
    expect(authCheck?.level).toBe('pass');
    expect(authCheck?.label).toContain('compat.example.com');
    expect(JSON.stringify(report.checks)).not.toContain(fixtureKey);
  });

  it('fails an OpenAI-compatible selection with missing configuration (#258)', async () => {
    const report = await runDoctor(probes({ LLM_PROVIDER: 'openai-compatible' }));
    const check = report.checks.find((c) => c.id === 'llm-provider');
    expect(check?.level).toBe('fail');
    expect(check?.detail).toContain('OPENAI_COMPATIBLE_BASE_URL');
  });

  it('passes a Claude configuration without demanding Gemini auth and warns on speech slots (#258 slice 3)', async () => {
    const report = await runDoctor(probes({
      LLM_PROVIDER: 'claude',
      ANTHROPIC_API_KEY: fixtureKey,
      ANTHROPIC_MODEL: 'claude-fixture',
      GEMINI_PROVIDER: 'api_key',
    }));
    const providerCheck = report.checks.find((c) => c.id === 'llm-provider');
    expect(providerCheck?.level).toBe('pass');
    expect(providerCheck?.label).toContain('claude');
    const authCheck = report.checks.find((c) => c.id === 'model-auth');
    expect(authCheck?.level).toBe('pass');
    expect(authCheck?.label).toContain('api.anthropic.com');
    expect(authCheck?.label).toContain('claude-fixture');
    const transcriptionCheck = report.checks.find((c) => c.id === 'speech-transcription');
    expect(transcriptionCheck?.level).toBe('warn');
    expect(transcriptionCheck?.label).toContain('claude');
    const ttsCheck = report.checks.find((c) => c.id === 'speech-tts');
    expect(ttsCheck?.level).toBe('warn');
    expect(ttsCheck?.label).toContain('GEMINI_API_KEY');
    expect(JSON.stringify(report.checks)).not.toContain(fixtureKey);
  });

  it('reports speech slots available on the Gemini selection (#258 slice 3)', async () => {
    const report = await runDoctor(probes({ GEMINI_PROVIDER: 'api_key', GEMINI_API_KEY: fixtureKey }, { verifyModelKey: async () => true }));
    expect(report.checks.find((c) => c.id === 'speech-transcription')?.level).toBe('pass');
    expect(report.checks.find((c) => c.id === 'speech-tts')?.level).toBe('pass');
  });
});

describe('status names the active LLM provider (#258)', () => {
  it('serves llmProvider id, capabilities, and supported models on /api/status', async () => {
    const memoryStore = new MemoryStore({ dataDir: ':memory:' });
    const provider = createFakeLlmProvider(async () => ({ text: 'ok', toolCalls: [] }), {
      models: {
        catalog: [{ id: 'fake-1', name: 'Fake One', generation: 1, tier: 'workhorse', description: 'test model', recommendedRole: 'tests' }],
        defaultModel: 'fake-1',
        bypassModel: 'fake-1',
        tiers: { trivial: 'fake-1', standard: 'fake-1', complex: 'fake-1' },
        roles: { fastResponder: 'fake-1', multimodalSpecialist: 'fake-1', balancedWorkhorse: 'fake-1', deepReasoner: 'fake-1' },
        purposes: {
          transcription: 'fake-1', transcriptionFallback: 'fake-1', reflection: 'fake-1', reflectionFallback: 'fake-1',
          fold: '', planner: 'fake-1', groundedSearch: 'fake-1', sales: 'fake-1', proposal: 'fake-1',
          voiceDesign: 'fake-1', fablePatch: 'fake-1'
        },
        patchModels: ['fake-1'],
        contextProfiles: {}
      }
    });
    const app = createApiServer({
      memoryStore,
      moderatorAgent: new ModeratorAgent(provider, memoryStore),
      sse: new SSEBroadcaster(),
      diagnostics: new DiagnosticsCore(),
      llmProvider: {
        id: provider.id,
        capabilities: { ...provider.capabilities },
        supportedModels: provider.models.catalog.map((model) => ({ id: model.id, name: model.name })),
        webSearch: { available: false, provider: 'unavailable' },
        transcription: { available: true, provider: 'fake-transcription' },
        tts: { available: false, provider: 'unavailable' }
      }
    });
    const res = await app.request('/api/status');
    expect(res.status).toBe(200);
    const body: unknown = await res.json();
    expect(body).toMatchObject({
      llmProvider: {
        id: 'fake',
        supportedModels: [{ id: 'fake-1', name: 'Fake One' }],
        webSearch: { available: false, provider: 'unavailable' },
        transcription: { available: true, provider: 'fake-transcription' },
        tts: { available: false, provider: 'unavailable' },
      },
    });
  });
});
