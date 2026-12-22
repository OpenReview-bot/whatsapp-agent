import { describe, expect, it } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { runDoctor, verifyBaileysPatch, verifyOfflineDrain, type DoctorProbes } from '../src/doctor';
import { MemoryStore } from '../src/domain/memory-store';

function baseProbes(overrides: Partial<DoctorProbes> = {}): DoctorProbes {
  return {
    bunVersion: '1.4.5',
    env: {},
    openStorage: () => 3,
    uiBuilt: () => true,
    gcloudAuthenticated: async () => false,
    sessionPaired: () => true,
    ...overrides
  };
}

describe('WA-011 doctor verification integrity', () => {
  it('a storage write probe returning false fails the check and the run', async () => {
    const report = await runDoctor(baseProbes({ testStorageWrite: () => false }));
    const check = report.checks.find((c) => c.id === 'storage-write');
    expect(check?.level).toBe('fail');
    expect(report.exitCode).toBe(1);
    expect(report.liveReady).toBe(false);
  });

  it('a storage write probe returning true passes', async () => {
    const report = await runDoctor(baseProbes({ testStorageWrite: () => true }));
    expect(report.checks.find((c) => c.id === 'storage-write')?.level).toBe('pass');
  });

  it('a present-but-invalid model key fails when verification rejects it', async () => {
    const report = await runDoctor(baseProbes({
      env: { GEMINI_API_KEY: 'AIza-invalid' },
      verifyModelKey: async () => false
    }));
    const check = report.checks.find((c) => c.id === 'model-auth');
    expect(check?.level).toBe('fail');
    expect(report.liveReady).toBe(false);
  });

  it('the verification probe is actually invoked for a configured key, and a verified key passes', async () => {
    let called = false;
    const report = await runDoctor(baseProbes({
      env: { GEMINI_API_KEY: 'AIza-valid' },
      verifyModelKey: async () => { called = true; return true; }
    }));
    expect(called).toBe(true);
    expect(report.checks.find((c) => c.id === 'model-auth')?.level).toBe('pass');
  });

  it('verifyBaileysPatch requires both patch targets, not just the passive flag', () => {
    const unpatched = 'const x = {\n        passive: true, pull: true,\n        lidDbMigrated: false\n};';
    const halfPatched = 'const x = {\n        passive: false,\n        pull: true,\n        lidDbMigrated: false\n};';
    const fullyPatched = 'const x = {\n        passive: false,\n        pull: true,\n        /* lidDbMigrated removed */\n};';
    expect(verifyBaileysPatch(unpatched)).toBe(false);
    expect(verifyBaileysPatch(halfPatched)).toBe(false);
    expect(verifyBaileysPatch(fullyPatched)).toBe(true);
  });

  it('verifyOfflineDrain requires the full upstream drain loop, not a one-shot batch (FL-057)', () => {
    const loop = [
      'let offlineCatchUpActive = false;',
      'const handleFrame = (frame) => { noteOfflineStanza(frame); };',
      'const requestOfflineBatch = async () => {};',
      "ws.on('CB:ib,,offline_preview', async () => { offlineCatchUpActive = true; });",
      "ws.on('CB:ib,,offline', () => { offlineCatchUpActive = false; });"
    ].join('\n');
    const oneShot = "content: [{ tag: 'offline_batch', attrs: { count: '100' } }]";
    const legacyPatched = "content: [{ tag: 'offline_batch', attrs: { count: String(Math.max(100, Number(getBinaryNodeChild(node, 'offline_preview')?.attrs?.count) || 100)) } }]";
    expect(verifyOfflineDrain(loop)).toBe(true);
    expect(verifyOfflineDrain(oneShot)).toBe(false);
    expect(verifyOfflineDrain(legacyPatched)).toBe(true);
    expect(verifyOfflineDrain('')).toBe(false);
  });

  it('MemoryStore exposes a real write-commit probe', () => {
    const store = new MemoryStore({ dataDir: ':memory:' });
    expect(store.verifyWriteCommit()).toBe(true);
  });
});

describe('draft slot doctor check (#258 slice 4)', () => {
  it('passes when the selected provider can honor pinned draft generation', async () => {
    const report = await runDoctor(baseProbes({ env: { LLM_PROVIDER: 'gemini' } }));
    const check = report.checks.find((c) => c.id === 'draft-generation');
    expect(check?.level).toBe('pass');
    expect(check?.label).toContain('gemini-draft');
  });

  it('warns with the reason when the provider configuration cannot build the slot', async () => {
    const report = await runDoctor(baseProbes({
      env: { LLM_PROVIDER: 'gemini', GEMINI_PROVIDER: 'api_key' },
    }));
    const check = report.checks.find((c) => c.id === 'draft-generation');
    expect(check?.level).toBe('warn');
    expect(check?.detail).toBeTruthy();
  });
});

function vertexDoctorEnv(): Record<string, string> {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    return {
      LLM_PROVIDER: 'gemini',
      VERTEX_DRAFT_PROJECT: 'synthetic-project',
      VERTEX_DRAFT_LOCATION: 'us-central1',
      VERTEX_DRAFT_MODEL: 'gemini-synthetic-001',
      VERTEX_DRAFT_SERVICE_ACCOUNT_JSON: JSON.stringify({
        type: 'service_account',
        private_key_id: 'synthetic-key-id',
        private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
        client_email: 'draft@synthetic-project.iam.gserviceaccount.com',
        token_uri: 'https://oauth2.googleapis.com/token',
      }),
  };
}

describe('Vertex draft mount doctor check (#258 slice 6)', () => {
  it('passes with mount facts when the token exchange probe verifies', async () => {
    const report = await runDoctor(baseProbes({
      env: vertexDoctorEnv(),
      vertexDraftFetch: () => Promise.resolve(new Response(JSON.stringify({
        access_token: ['synthetic', 'doctor', 'token'].join('-'), expires_in: 3600, token_type: 'Bearer',
      }), { headers: { 'content-type': 'application/json' } })),
    }));
    const check = report.checks.find((c) => c.id === 'draft-generation');
    expect(check?.level).toBe('pass');
    expect(check?.label).toContain('Vertex REST');
    expect(check?.label).toContain('token exchange verified');
    expect(check?.label).not.toContain('synthetic-doctor-token');
  });

  it('warns with the typed code when the token exchange is refused', async () => {
    const report = await runDoctor(baseProbes({
      env: vertexDoctorEnv(),
      vertexDraftFetch: () => Promise.resolve(new Response('upstream secret prose', { status: 400 })),
    }));
    const check = report.checks.find((c) => c.id === 'draft-generation');
    expect(check?.level).toBe('warn');
    expect(check?.detail).toContain('token_exchange_failed');
    expect(check?.detail).not.toContain('upstream secret prose');
  });

  it('warns naming the variables when explicit Vertex configuration is invalid', async () => {
    const report = await runDoctor(baseProbes({
      env: { LLM_PROVIDER: 'gemini', VERTEX_DRAFT_MODEL: 'gemini-synthetic-001' },
    }));
    const check = report.checks.find((c) => c.id === 'draft-generation');
    expect(check?.level).toBe('warn');
    expect(check?.detail).toContain('VERTEX_DRAFT_PROJECT');
  });
});
