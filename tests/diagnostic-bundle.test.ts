import { afterEach, describe, expect, test } from 'bun:test';
import { GeminiClient } from '../src/ai/gemini-client';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { MemoryStore } from '../src/domain/memory-store';
import {
  buildDiagnosticBundle,
  diagnosticBundleFileName,
  MAX_DIAGNOSTIC_BUNDLE_BYTES,
  readAppVersion,
  redactDiagnosticValue,
} from '../src/observability/diagnostic-bundle';
import { createApiServer } from '../src/server/api';
import { SSEBroadcaster } from '../src/server/sse';
import { WhatsAppSocketClient } from '../src/transport/whatsapp-socket';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

// #212 / AC-17: a redacted bundle an operator can attach to a support
// request. Canary secrets injected anywhere must never appear in it.

const CANARIES = {
  // Built from parts so the repo's secret scanner does not flag the fixture.
  googleKey: ['AI', 'za', 'SyD-CANARY', '0'.repeat(25)].join(''),
  openAiKey: ['s', 'k-', 'CANARY'.repeat(5)].join(''),
  metaToken: 'EAAG-canary-meta-access-token-value-123',
  appSecret: 'canary-app-secret-value',
  chatJid: '201001112223@s.whatsapp.net',
  groupJid: '120363000000000000@g.us',
  phone: '+20 100 111 2223',
  email: 'owner.canary@example.com',
};

function sources() {
  return {
    appVersion: '1.12.0',
    bunVersion: '1.4.5',
    platform: 'linux-x64',
    runtimeProfile: 'FULL',
    transport: 'baileys',
    generatedAt: Date.UTC(2026, 11, 22, 10, 0, 0),
    env: {
      GEMINI_API_KEY: CANARIES.googleKey,
      META_CLOUD_ACCESS_TOKEN: CANARIES.metaToken,
      META_CLOUD_APP_SECRET: CANARIES.appSecret,
      DATA_DIR: '/srv/data',
      EMPTY_UNLISTED: 'x',
      AGENT_AUTOPILOT_BRAND_ID: '',
    },
    doctor: {
      checks: [
        { id: 'model-auth', section: 'live', level: 'fail', label: 'Model auth', detail: `rejected key ${CANARIES.openAiKey}` },
        { id: 'meta', section: 'live', level: 'warn', label: 'Meta', detail: `token=${CANARIES.metaToken} for ${CANARIES.phone}` },
        { id: 'retention', section: 'preflight', level: 'pass', label: 'Retention', detail: 'last sweep 2026-12-22, 512 MB' },
      ],
      failures: 1,
      warnings: 1,
      preflightOk: true,
      liveReady: false,
    },
    sections: {
      ledger: { queued: 3, lastError: `send to ${CANARIES.chatJid} failed`, nested: { accessToken: CANARIES.metaToken, owner: CANARIES.email } },
      groups: [{ id: CANARIES.groupJid, members: 4 }],
      weird: { when: new Date(), fn: () => 1, big: 10n, inf: Number.POSITIVE_INFINITY },
    },
  };
}

describe('#212 diagnostic bundle redaction', () => {
  test('no canary secret, chat id, phone number or email survives', () => {
    const text = JSON.stringify(buildDiagnosticBundle(sources()));
    for (const canary of Object.values(CANARIES)) expect(text).not.toContain(canary);
    expect(text).not.toContain('201001112223');
    expect(text).not.toContain('/srv/data');
  });

  test('reports which config variables are set, never their values', () => {
    const bundle = buildDiagnosticBundle(sources());
    expect(bundle.configuredEnv).toEqual({
      AGENT_AUTOPILOT_BRAND_ID: false,
      DATA_DIR: true,
      GEMINI_API_KEY: true,
      META_CLOUD_ACCESS_TOKEN: true,
      META_CLOUD_APP_SECRET: true,
    });
  });

  test('reports only documented names, so unrelated host variables stay out', () => {
    const bundle = buildDiagnosticBundle({ ...sources(), env: { DATA_DIR: '/x', HOST_ONLY_SECRET: 'y' }, documentedEnv: new Set(['DATA_DIR']) });
    expect(bundle.configuredEnv).toEqual({ DATA_DIR: true });
  });

  test('keeps the useful structure: levels, counts, dates and sizes', () => {
    const bundle = buildDiagnosticBundle(sources());
    expect(bundle.doctor?.checks.map((check) => check.level)).toEqual(['fail', 'warn', 'pass']);
    expect(bundle.doctor?.checks[2]?.detail).toBe('last sweep 2026-12-22, 512 MB');
    expect(bundle.sections.groups).toEqual([{ id: '[REDACTED_ID]', members: 4 }]);
    expect(bundle.app).toEqual({ version: '1.12.0', bun: '1.4.5', platform: 'linux-x64', runtimeProfile: 'FULL', transport: 'baileys' });
  });

  test('drops anything that is not plain JSON data', () => {
    expect(redactDiagnosticValue({ when: new Date(), fn: () => 1, big: 10n, inf: Number.NaN, ok: 2 })).toEqual({ ok: 2, inf: null });
  });

  test('secret-named keys lose their value whatever its shape', () => {
    expect(redactDiagnosticValue({ apiKey: 42, cookie: ['a'], Authorization: { b: 1 }, name: 'x' }))
      .toEqual({ apiKey: '[REDACTED]', cookie: '[REDACTED]', Authorization: '[REDACTED]', name: 'x' });
  });

  test('stays under the size bound by dropping whole sections, largest first', () => {
    const rows = Array.from({ length: 200 }, (_, i) => ({ i, text: 'x'.repeat(1_900) }));
    const huge = { a: rows, b: rows, c: rows };
    const bundle = buildDiagnosticBundle({ ...sources(), sections: { huge, small: { ok: 1 } } });
    expect(new TextEncoder().encode(JSON.stringify(bundle)).length).toBeLessThanOrEqual(MAX_DIAGNOSTIC_BUNDLE_BYTES);
    expect(bundle.redaction.droppedSections).toEqual(['huge']);
    expect(bundle.sections.small).toEqual({ ok: 1 });
  });

  test('file names are stable and filesystem safe', () => {
    expect(diagnosticBundleFileName(Date.UTC(2026, 11, 22, 10, 0, 0))).toBe('whatsapp-agent-diagnostics-2026-12-22T10-00-00-000Z.json');
    expect(readAppVersion()).toMatch(/^\d+\.\d+\.\d+/);
  });
});

const stores: MemoryStore[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); });

describe('#212 diagnostic export route', () => {
  test('requires the owner session when dashboard auth is on', async () => {
    const memoryStore = new MemoryStore({ dataDir: ':memory:' });
    stores.push(memoryStore);
    const server = createApiServer({
      dashboardToken: 'test-owner-token-with-adequate-entropy-123456',
      memoryStore,
      whatsappClient: new WhatsAppSocketClient(),
      moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memoryStore),
      sse: new SSEBroadcaster(),
    });
    expect((await server.request('/api/diagnostics/export')).status).toBe(401);
  });

  test('returns a redacted attachment with no upload', async () => {
    const memoryStore = new MemoryStore({ dataDir: ':memory:' });
    stores.push(memoryStore);
    const server = createApiServer({
      memoryStore,
      whatsappClient: new WhatsAppSocketClient(),
      moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memoryStore),
      sse: new SSEBroadcaster(),
    });
    const previous = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = CANARIES.googleKey;
    try {
      const res = await server.request('/api/diagnostics/export');
      expect(res.status).toBe(200);
      expect(res.headers.get('content-disposition')).toContain('attachment; filename="whatsapp-agent-diagnostics-');
      expect(res.headers.get('cache-control')).toBe('no-store');
      const text = await res.text();
      expect(text).not.toContain(CANARIES.googleKey);
      const body: unknown = JSON.parse(text);
      expect(body).toMatchObject({ bundleVersion: 1, configuredEnv: { GEMINI_API_KEY: true }, sections: { inboundJobs: { failed: 0 } } });
    } finally {
      if (previous === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = previous;
    }
  });
});
