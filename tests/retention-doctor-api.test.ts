import { afterEach, describe, expect, it } from 'bun:test';
import { runDoctor, type DoctorProbes, type StorageSizeProbe } from '../src/doctor';
import { MemoryStore } from '../src/domain/memory-store';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { GeminiClient } from '../src/ai/gemini-client';
import { createApiServer } from '../src/server/api';
import { SSEBroadcaster } from '../src/server/sse';
import type { ChatMessage } from '../src/domain/types';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

const base = (over: Partial<DoctorProbes> = {}): DoctorProbes => ({
  bunVersion: '1.4.5',
  env: { GEMINI_API_KEY: 'k' },
  openStorage: () => 2,
  uiBuilt: () => true,
  gcloudAuthenticated: async () => false,
  sessionPaired: () => true,
  ...over,
});

const size = (over: Partial<StorageSizeProbe> = {}): StorageSizeProbe => ({
  dbSizeBytes: 10 * 1024 * 1024,
  freelistBytes: 0,
  pageCount: 2560,
  tables: [{ name: 'messages', bytes: 4 * 1024 * 1024, rows: 100 }],
  ...over,
});

describe('doctor storage-size warnings (#452)', () => {
  it('passes quietly when the database and its tables are small', async () => {
    const report = await runDoctor(base({ storageSize: () => size() }));
    expect(report.checks.find((c) => c.id === 'storage-size')?.level).toBe('pass');
    expect(report.exitCode).toBe(0);
  });

  it('warns (never fails) when a table crosses the retention threshold, naming the remediation', async () => {
    const report = await runDoctor(base({
      storageSize: () => size({
        dbSizeBytes: 600 * 1024 * 1024,
        tables: [
          { name: 'inbound_jobs', bytes: 400 * 1024 * 1024, rows: 90_000 },
          { name: 'messages', bytes: 50 * 1024 * 1024, rows: 100 },
        ],
      }),
    }));
    const check = report.checks.find((c) => c.id === 'storage-size');
    expect(check?.level).toBe('warn');
    expect(check?.label).toContain('inbound_jobs');
    expect(check?.detail).toContain('/api/db/retention/run');
    expect(report.exitCode).toBe(0);
  });

  it('warns when the freelist holds a large share of the file, pointing at vacuum', async () => {
    const report = await runDoctor(base({
      storageSize: () => size({ dbSizeBytes: 100 * 1024 * 1024, freelistBytes: 60 * 1024 * 1024 }),
    }));
    const check = report.checks.find((c) => c.id === 'storage-size');
    expect(check?.level).toBe('warn');
    expect(check?.detail).toContain('vacuum');
  });

  it('honors operator thresholds from the environment', async () => {
    const report = await runDoctor(base({
      env: { GEMINI_API_KEY: 'k', WA_RETENTION_TABLE_WARN_MB: '1' },
      storageSize: () => size({ tables: [{ name: 'messages', bytes: 4 * 1024 * 1024, rows: 100 }] }),
    }));
    expect(report.checks.find((c) => c.id === 'storage-size')?.level).toBe('warn');
  });

  it('a throwing size probe warns instead of failing the doctor', async () => {
    const report = await runDoctor(base({ storageSize: () => { throw new Error('locked'); } }));
    expect(report.checks.find((c) => c.id === 'storage-size')?.level).toBe('warn');
    expect(report.exitCode).toBe(0);
  });

  it('omits the check entirely when no size probe is wired', async () => {
    const report = await runDoctor(base());
    expect(report.checks.find((c) => c.id === 'storage-size')).toBeUndefined();
  });
});

const stores: MemoryStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

function apiApp() {
  const memoryStore = new MemoryStore({ dataDir: ':memory:' });
  stores.push(memoryStore);
  const moderatorAgent = new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memoryStore);
  const app = createApiServer({ memoryStore, moderatorAgent, sse: new SSEBroadcaster() });
  return { app, memoryStore };
}

describe('retention API (#452)', () => {
  it('GET /api/db/health gains a local table-size breakdown', async () => {
    const { app } = apiApp();
    const res = await app.request('/api/db/health');
    expect(res.status).toBe(200);
    const body: unknown = await res.json();
    expect(body).toMatchObject({ local: { tables: expect.arrayContaining([
      expect.objectContaining({ name: 'inbound_jobs', rows: expect.any(Number), bytes: expect.any(Number) }),
    ]) } });
  });

  it('GET /api/db/retention reports the resolved policy and no sweep yet', async () => {
    const { app } = apiApp();
    const res = await app.request('/api/db/retention');
    expect(res.status).toBe(200);
    const body: unknown = await res.json();
    expect(body).toMatchObject({ policy: { enabled: true, tables: { inbound_jobs: { deleteAfterMs: 90 * 86_400_000 } } }, lastSweep: null });
  });

  it('POST /api/db/retention/run dry-runs, then a real run empties aged media', async () => {
    const { app, memoryStore } = apiApp();
    const now = Date.now();
    const message: ChatMessage = {
      id: 'm-retention-api', chatId: '201000000001@s.whatsapp.net', sender: '201000000001@s.whatsapp.net',
      text: 'photo', timestamp: now - 100 * 86_400_000, isFromMe: false, type: 'image',
      mediaBuffer: Buffer.alloc(128, 3),
    };
    const saved = memoryStore.saveInboundMessageWithJob(message, { createJob: true });
    const job = saved.job;
    if (!job) throw new Error('expected job');
    memoryStore.getInboundJobLedger().claim(job.id, 'worker', now - 100 * 86_400_000);
    memoryStore.getInboundJobLedger().complete(job.id, now - 100 * 86_400_000 + 1_000);

    const dry = await app.request('/api/db/retention/run', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ dryRun: true }),
    });
    expect(dry.status).toBe(200);
    const dryBody: unknown = await dry.json();
    expect(dryBody).toMatchObject({ ok: true, dryRun: true });
    expect(memoryStore.getInboundJobLedger().getJob(job.id)).toBeDefined();

    const real = await app.request('/api/db/retention/run', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}),
    });
    expect(real.status).toBe(200);
    const realBody: unknown = await real.json();
    expect(realBody).toMatchObject({ ok: true, tables: expect.arrayContaining([expect.objectContaining({ table: 'inbound_jobs', deleted: 1 })]) });
    expect(memoryStore.getInboundJobLedger().getJob(job.id)).toBeUndefined();

    const after = await app.request('/api/db/retention');
    const afterBody: unknown = await after.json();
    expect(afterBody).toMatchObject({ lastSweep: { ok: true } });
  });
});
