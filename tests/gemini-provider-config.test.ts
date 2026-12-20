import { describe, expect, it, spyOn } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { rejects } from 'node:assert/strict';
import { createGeminiClient, resolveGeminiProviderConfig } from '../src/ai/provider-config';
import { runDoctor, type DoctorProbes } from '../src/doctor';

// Built dynamically so the secret scanner never sees a static key fixture.
const fixtureKey = ['fixture', 'gemini', 'key'].join('-');

function okModelResponse(): Response {
  return Response.json({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] });
}

describe('resolveGeminiProviderConfig (WA-AUDIT-01, #241)', () => {
  it('keeps vertex as the default when GEMINI_PROVIDER is unset', () => {
    expect(resolveGeminiProviderConfig({}).provider).toBe('vertex');
    expect(resolveGeminiProviderConfig({ GEMINI_API_KEY: fixtureKey }).provider).toBe('vertex');
  });

  it('selects api_key mode when configured with a key', () => {
    expect(resolveGeminiProviderConfig({ GEMINI_PROVIDER: 'api_key', GEMINI_API_KEY: fixtureKey }).provider).toBe('api_key');
    expect(resolveGeminiProviderConfig({ GEMINI_PROVIDER: ' API_KEY ', GEMINI_API_KEY: fixtureKey }).provider).toBe('api_key');
  });

  it('honors explicit vertex and auto modes', () => {
    expect(resolveGeminiProviderConfig({ GEMINI_PROVIDER: 'vertex', GEMINI_API_KEY: fixtureKey }).provider).toBe('vertex');
    expect(resolveGeminiProviderConfig({ GEMINI_PROVIDER: 'auto' }).provider).toBe('auto');
  });

  it('rejects impossible combinations explicitly', () => {
    expect(() => resolveGeminiProviderConfig({ GEMINI_PROVIDER: 'api_key' })).toThrow(/requires GEMINI_API_KEY/);
    expect(() => resolveGeminiProviderConfig({ GEMINI_PROVIDER: 'openai' })).toThrow(/must be one of vertex, api_key, auto/);
  });
});

describe('GeminiClient credential selection (WA-AUDIT-01, #241)', () => {
  it('authenticates with the API key and never spawns gcloud in api_key mode', async () => {
    const spawn = spyOn(Bun, 'spawn').mockImplementation(() => { throw new Error('gcloud is not installed in the image'); });
    const fetcher = spyOn(globalThis, 'fetch').mockResolvedValue(okModelResponse());
    try {
      const client = createGeminiClient({ GEMINI_PROVIDER: 'api_key', GEMINI_API_KEY: fixtureKey });
      const result = await client.generateContent([{ role: 'user', parts: [{ text: 'مرحبا' }] }]);
      expect(result.text).toBe('ok');
      expect(spawn).not.toHaveBeenCalled();
      const firstCall: unknown = fetcher.mock.calls[0]?.[0];
      const url = typeof firstCall === 'string' ? firstCall : '';
      expect(url).toStartWith('https://generativelanguage.googleapis.com/');
      expect(url).toContain(`key=${fixtureKey}`);
    } finally {
      fetcher.mockRestore();
      spawn.mockRestore();
    }
  });

  it('never uses the API key in vertex mode and reports the gcloud failure', async () => {
    const spawn = spyOn(Bun, 'spawn').mockImplementation(() => { throw new Error('gcloud missing'); });
    const fetcher = spyOn(globalThis, 'fetch').mockResolvedValue(okModelResponse());
    try {
      const client = createGeminiClient({ GEMINI_PROVIDER: 'vertex', GEMINI_API_KEY: fixtureKey });
      await rejects(client.generateContent([{ role: 'user', parts: [{ text: 'hi' }] }]), /Vertex AI authentication failed/);
      expect(fetcher).not.toHaveBeenCalled();
    } finally {
      fetcher.mockRestore();
      spawn.mockRestore();
    }
  });
});

describe('composition roots resolve the provider from configuration (WA-AUDIT-01, #241, #258)', () => {
  const root = join(import.meta.dir, '..');
  for (const file of ['src/index.ts', 'src/cli.ts', 'src/mcp/cli.ts']) {
    it(`${file} builds its LlmProvider through createLlmProvider`, () => {
      const source = readFileSync(join(root, file), 'utf8');
      expect(source).toContain('createLlmProvider(');
      expect(source).not.toMatch(/new GeminiClient\(/);
      expect(source).not.toMatch(/new GeminiProvider\(/);
      expect(source).not.toMatch(/GEMINI_PROVIDER:\s*'vertex'/);
      expect(source).not.toMatch(/vertexOnly:\s*true/);
    });
  }
});

function probes(env: Record<string, string | undefined>, overrides: Partial<DoctorProbes> = {}): DoctorProbes {
  return { bunVersion: '1.4.4', env, openStorage: () => 0, uiBuilt: () => true, gcloudAuthenticated: async () => false, sessionPaired: () => true, ...overrides };
}

describe('doctor checks the credential the runtime resolves (WA-AUDIT-01, #241)', () => {

  it('verifies the API key, without probing gcloud, in api_key mode', async () => {
    let gcloudProbed = false;
    const report = await runDoctor(probes({ GEMINI_PROVIDER: 'api_key', GEMINI_API_KEY: fixtureKey }, {
      verifyModelKey: async () => true,
      gcloudAuthenticated: async () => { gcloudProbed = true; return false; }
    }));
    const check = report.checks.find((c) => c.id === 'model-auth');
    expect(check?.level).toBe('pass');
    expect(check?.label).toContain('API key verified');
    expect(gcloudProbed).toBe(false);
  });

  it('probes gcloud and ignores the key in vertex mode', async () => {
    let keyVerified = false;
    const report = await runDoctor(probes({ GEMINI_PROVIDER: 'vertex', GEMINI_API_KEY: fixtureKey }, {
      verifyModelKey: async () => { keyVerified = true; return true; },
      gcloudAuthenticated: async () => true
    }));
    expect(report.checks.find((c) => c.id === 'model-auth')?.label).toContain('gcloud');
    expect(keyVerified).toBe(false);
  });

  it('prefers working gcloud credentials in auto mode even when the API key is rejected', async () => {
    const calls: string[] = [];
    const report = await runDoctor(probes({ GEMINI_PROVIDER: 'auto', GEMINI_API_KEY: fixtureKey }, {
      gcloudAuthenticated: async () => { calls.push('gcloud'); return true; },
      verifyModelKey: async () => { calls.push('key'); return false; }
    }));
    expect(report.checks.find((c) => c.id === 'model-auth')?.level).toBe('pass');
    expect(calls).toEqual(['gcloud']);
  });

  it('falls back to verifying the API key only after gcloud fails in auto mode', async () => {
    const calls: string[] = [];
    const report = await runDoctor(probes({ GEMINI_PROVIDER: 'auto', GEMINI_API_KEY: fixtureKey }, {
      gcloudAuthenticated: async () => { calls.push('gcloud'); return false; },
      verifyModelKey: async () => { calls.push('key'); return true; }
    }));
    expect(report.checks.find((c) => c.id === 'model-auth')?.level).toBe('pass');
    expect(calls).toEqual(['gcloud', 'key']);
  });

  it('fails with the resolver message for an impossible configuration', async () => {
    const report = await runDoctor(probes({ GEMINI_PROVIDER: 'api_key' }));
    const check = report.checks.find((c) => c.id === 'model-auth');
    expect(check?.level).toBe('fail');
    expect(check?.detail).toContain('requires GEMINI_API_KEY');
  });
});

describe('GeminiClient exactModel pinning (#258 slice 4)', () => {
  it('calls the pinned model once, ignores the unified override, and surfaces modelVersion', async () => {
    const fetcher = spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({
      modelVersion: 'gemini-pinned-001',
      candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }],
    }));
    try {
      const client = createGeminiClient({ GEMINI_PROVIDER: 'api_key', GEMINI_API_KEY: fixtureKey });
      client.setUnifiedModel(() => 'gemini-4-carbon');
      const result = await client.generateContent(
        [{ role: 'user', parts: [{ text: 'draft' }] }],
        { model: 'gemini-pinned-001', exactModel: true, temperature: 0 },
      );
      expect(result.modelVersion).toBe('gemini-pinned-001');
      expect(fetcher).toHaveBeenCalledTimes(1);
      const firstCall: unknown = fetcher.mock.calls[0]?.[0];
      const url = typeof firstCall === 'string' ? firstCall : '';
      expect(url).toContain('/models/gemini-pinned-001:generateContent');
    } finally {
      fetcher.mockRestore();
    }
  });

  it('never falls back to another model on 404 under a pin', async () => {
    const fetcher = spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(
      { error: { message: 'model not found' } },
      { status: 404 },
    ));
    try {
      const client = createGeminiClient({ GEMINI_PROVIDER: 'api_key', GEMINI_API_KEY: fixtureKey });
      await rejects(
        client.generateContent([{ role: 'user', parts: [{ text: 'draft' }] }], { model: 'gemini-pinned-001', exactModel: true }),
        /Gemini API Error \(404\)/,
      );
      expect(fetcher).toHaveBeenCalledTimes(1);
    } finally {
      fetcher.mockRestore();
    }
  });
});
