import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { planFablePatch } from '../src/ai/fable-patch-planner';
import {
  buildFablePatchDocument,
  computeEffectivePatchConfig,
  parseFablePatchDocument,
} from '../src/domain/fable-patch';
import { DualMemoryManager } from '../src/domain/learning-memory';
import { MemoryStore } from '../src/domain/memory-store';
import { SalesPipelineStore } from '../src/sales/pipeline-store';
import { createApiServer } from '../src/server/api';
import { FablePatchSnapshotStore } from '../src/domain/fable-patch-store';
import { SSEBroadcaster } from '../src/server/sse';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

const cleanupPaths: string[] = [];
const stores: MemoryStore[] = [];
const salesStores: SalesPipelineStore[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const s of salesStores.splice(0)) s.close();
  for (const dir of cleanupPaths.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createHarness() {
  const dir = mkdtempSync(join(tmpdir(), 'fable-patch-test-'));
  cleanupPaths.push(dir);
  const memoryStore = new MemoryStore({ dataDir: dir });
  stores.push(memoryStore);
  const dualMemoryManager = new DualMemoryManager({ storageDir: join(dir, 'learning') });
  const salesPipeline = new SalesPipelineStore({ dbPath: join(dir, 'sales.sqlite') });
  salesStores.push(salesPipeline);
  const moderatorAgent = new ModeratorAgent(
    llmProviderFromGeminiStub({ generateContent: async () => ({ text: '{}' }) }),
    memoryStore,
    { dualMemoryManager },
  );
  const sse = new SSEBroadcaster();
  return { dir, memoryStore, dualMemoryManager, salesPipeline, moderatorAgent, sse };
}

test('parseFablePatchDocument validates strict schema, rejects unknown keys, and scrubs secrets', () => {
  const dummyKey = ['sk', 'live', '1234567890abcdefghijklmno'].join('-');
  const validDoc = buildFablePatchDocument(
    {
      persona: {
        name: 'Support Pro',
        tone: `Friendly with ${dummyKey}`,
        rules: ['Always greet first'],
      },
      policy: {
        defaultAction: 'draft',
        minConfidence: 0.8,
      },
      learning: {
        enforcedRules: ['Never invent prices'],
      },
      sales: {
        enabled: true,
        personaStyle: 'warm_advisor',
        dialect: 'ar-EG',
        maxDiscountPct: 15,
      },
    },
    { name: 'Retail Preset', tags: ['retail', 'ar'] },
  );

  expect(validDoc.config.persona?.tone).toContain('[REDACTED_CREDENTIAL]');
  expect(validDoc.config.persona?.tone).not.toContain(dummyKey);

  const parsed = parseFablePatchDocument(validDoc);
  expect(parsed.ok).toBe(true);
  if (parsed.ok) {
    expect(parsed.checksumVerified).toBe(true);
    expect(parsed.warnings).toHaveLength(0);
  }

  const tampered = { ...validDoc, config: { persona: { name: 'Edited Manually' } } };
  const tamperedParsed = parseFablePatchDocument(tampered);
  expect(tamperedParsed.ok).toBe(true);
  if (tamperedParsed.ok) {
    expect(tamperedParsed.checksumVerified).toBe(false);
    expect(tamperedParsed.warnings.length).toBeGreaterThan(0);
  }

  const badUnknown = parseFablePatchDocument({ ...validDoc, extraField: true });
  expect(badUnknown.ok).toBe(false);

  const badEmpty = parseFablePatchDocument({ format: 'fable-patch', schemaVersion: 1, config: {} });
  expect(badEmpty.ok).toBe(false);
});

test('computeEffectivePatchConfig supports merge vs replace and rejects inverted typing delay', () => {
  const current = {
    persona: { name: 'Old', rules: ['R1'], minTypingDelayMs: 500, maxTypingDelayMs: 2000 },
    learning: { enforcedRules: ['L1'], bestPractices: ['B1'] },
  };
  const incoming = {
    persona: { name: 'New', rules: ['R2'] },
    learning: { enforcedRules: ['L2'] },
  };

  const merged = computeEffectivePatchConfig(current, incoming, 'merge');
  expect(merged.errors).toHaveLength(0);
  expect(merged.effective.persona?.rules).toEqual(['R1', 'R2']);
  expect(merged.effective.learning?.enforcedRules).toEqual(['L1', 'L2']);

  const replaced = computeEffectivePatchConfig(current, incoming, 'replace');
  expect(replaced.errors).toHaveLength(0);
  expect(replaced.effective.persona?.rules).toEqual(['R2']);
  expect(replaced.effective.learning?.enforcedRules).toEqual(['L2']);

  const invalidDelay = computeEffectivePatchConfig(
    current,
    { persona: { minTypingDelayMs: 5000, maxTypingDelayMs: 1000 } },
    'merge',
  );
  expect(invalidDelay.errors.length).toBeGreaterThan(0);
});

test('API export, preview, apply, snapshots, and 1-click rollback restore all 4 config sections', async () => {
  const h = createHarness();
  h.moderatorAgent.updateSettings({
    persona: { name: 'Original Bot', language: 'ar-EG', rules: ['Rule A'] },
    policy: { defaultAction: 'draft', minConfidence: 0.75 },
  });
  h.dualMemoryManager.replaceWorkbookRules(['Workbook A'], ['Practice A']);
  h.salesPipeline.saveConfig('default', {
    enabled: false,
    personaStyle: 'warm_advisor',
    dialect: 'ar-EG',
    maxDiscountPct: 5,
  });

  const app = createApiServer({
    memoryStore: h.memoryStore,
    moderatorAgent: h.moderatorAgent,
    dualMemoryManager: h.dualMemoryManager,
    dataDir: h.dir,
    sse: h.sse,
    salesPipeline: h.salesPipeline,
  });

  const exportRes = await app.request('/api/fable-patch/export?name=Baseline');
  expect(exportRes.status).toBe(200);
  const exported = await exportRes.json();
  expect(exported.format).toBe('fable-patch');
  expect(exported.schemaVersion).toBe(1);
  expect(exported.config.persona.name).toBe('Original Bot');
  expect(exported.config.learning.enforcedRules).toEqual(['Workbook A']);
  expect(exported.config.sales.maxDiscountPct).toBe(5);

  const schemaRes = await app.request('/api/fable-patch/schema');
  expect(schemaRes.status).toBe(200);
  const schemaBody = await schemaRes.json();
  expect(schemaBody.schemaVersion).toBe(1);
  expect(schemaBody.aiPromptTemplate).toContain('fable-patch');

  const incomingPatch = {
    format: 'fable-patch',
    schemaVersion: 1,
    metadata: { name: 'Closer Mode', tags: ['sales'] },
    config: {
      persona: { name: 'Closer Bot', rules: ['Rule B'] },
      policy: { defaultAction: 'reply', minConfidence: 0.9 },
      learning: { enforcedRules: ['Workbook B'], bestPractices: ['Practice B'] },
      sales: { enabled: true, personaStyle: 'direct_deal_maker', maxDiscountPct: 20 },
    },
  };

  const previewRes = await app.request('/api/fable-patch/preview', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ patch: incomingPatch, mode: 'replace' }),
  });
  expect(previewRes.status).toBe(200);
  const previewBody = await previewRes.json();
  expect(previewBody.valid).toBe(true);
  expect(previewBody.diff.length).toBeGreaterThan(0);

  const applyRes = await app.request('/api/fable-patch/apply', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ patch: incomingPatch, mode: 'replace' }),
  });
  expect(applyRes.status).toBe(200);
  const applyBody = await applyRes.json();
  expect(applyBody.success).toBe(true);
  expect(h.moderatorAgent.getPersona().name).toBe('Closer Bot');
  expect(h.moderatorAgent.getPolicy().defaultAction).toBe('reply');
  expect(h.dualMemoryManager.getWorkbook().enforcedRules).toEqual(['Workbook B']);
  expect(h.salesPipeline.getConfig('default').maxDiscountPct).toBe(20);

  const snapsRes = await app.request('/api/fable-patch/snapshots');
  expect(snapsRes.status).toBe(200);
  const snapsBody = await snapsRes.json();
  expect(snapsBody.snapshots).toHaveLength(1);

  for (const invalidBody of ['{', '[]', '{"snapshotId":42}', '{"snapshotId":""}']) {
    const response = await app.request('/api/fable-patch/rollback', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: invalidBody,
    });
    expect(response.status).toBe(400);
    expect(h.moderatorAgent.getPersona().name).toBe('Closer Bot');
  }
  const oversized = await app.request('/api/fable-patch/rollback', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ snapshotId: 'x'.repeat(9000) }),
  });
  expect(oversized.status).toBe(413);
  expect(h.moderatorAgent.getPersona().name).toBe('Closer Bot');

  const rollbackRes = await app.request('/api/fable-patch/rollback', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ snapshotId: applyBody.snapshotId }),
  });
  expect(rollbackRes.status).toBe(200);
  expect(h.moderatorAgent.getPersona().name).toBe('Original Bot');
  expect(h.moderatorAgent.getPolicy().defaultAction).toBe('draft');
  expect(h.dualMemoryManager.getWorkbook().enforcedRules).toEqual(['Workbook A']);
  expect(h.salesPipeline.getConfig('default').maxDiscountPct).toBe(5);
});

test('POST /api/fable-patch/generate returns 503 when planner absent and generates valid patch with planner', async () => {
  const h = createHarness();
  const appWithoutPlanner = createApiServer({
    memoryStore: h.memoryStore,
    moderatorAgent: h.moderatorAgent,
    dualMemoryManager: h.dualMemoryManager,
    dataDir: h.dir,
    sse: h.sse,
  });
  const missingRes = await appWithoutPlanner.request('/api/fable-patch/generate', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: 'Create friendly support preset' }),
  });
  expect(missingRes.status).toBe(503);

  const appWithPlanner = createApiServer({
    memoryStore: h.memoryStore,
    moderatorAgent: h.moderatorAgent,
    dualMemoryManager: h.dualMemoryManager,
    dataDir: h.dir,
    sse: h.sse,
    fablePatchPlanner: (brief, current) =>
      planFablePatch(
        llmProviderFromGeminiStub({
          generateContent: async () => ({
            text: JSON.stringify({
              name: 'AI Retail Closer',
              description: brief,
              tags: ['ai', 'retail'],
              config: {
                persona: {
                  name: 'Nour Assistant',
                  tone: 'Warm Egyptian Arabic',
                  rules: ['Confirm city before shipping quote'],
                },
                sales: {
                  enabled: true,
                  personaStyle: 'consultative_closer',
                  dialect: 'ar-EG',
                  maxDiscountPct: 10,
                },
              },
            }),
          }),
        }),
        brief,
        current,
      ),
  });

  const genRes = await appWithPlanner.request('/api/fable-patch/generate', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: 'Configure Egyptian retail assistant', includeCurrentContext: true }),
  });
  expect(genRes.status).toBe(200);
  const genBody = await genRes.json();
  expect(genBody.patch.format).toBe('fable-patch');
  expect(genBody.patch.metadata.source).toBe('ai');
  expect(genBody.preview.valid).toBe(true);
  expect(genBody.preview.diff.length).toBeGreaterThan(0);
});


test('raw patch policy strings and model-bound context are credential scrubbed', async () => {
  const dummyKey = ['sk', 'live', '1234567890abcdefghijklmno'].join('-');
  const rule = { id: 'billing ' + dummyKey, intent: 'financial_transaction', effect: 'deny' as const };
  const parsed = parseFablePatchDocument({
    format: 'fable-patch', schemaVersion: 1, metadata: { name: 'Raw' },
    config: { policy: { rules: [rule] } },
  });
  expect(parsed.ok).toBe(true);
  if (parsed.ok) {
    expect(parsed.patch.config.policy?.rules?.[0]?.id).toBe('billing [REDACTED_CREDENTIAL]');
    expect(parsed.patch.config.policy?.rules?.[0]?.effect).toBe('deny');
  }
  let sent = '';
  await planFablePatch(llmProviderFromGeminiStub({
    generateContent: async (messages) => {
      sent = JSON.stringify(messages);
      return { text: JSON.stringify({ name: 'Preset', config: { persona: { name: 'Assistant' } } }) };
    },
  }), 'Configure ' + dummyKey, { policy: { rules: [rule] }, persona: { tone: dummyKey } });
  expect(sent).not.toContain(dummyKey);
  expect(sent).toContain('Configure [REDACTED_CREDENTIAL]');
  expect(sent).toContain('billing [REDACTED_CREDENTIAL]');
  expect(rule.id).toContain(dummyKey);
});

test('apply rejects an unavailable sales store before modifying persona or snapshots', async () => {
  const h = createHarness();
  const original = h.moderatorAgent.getPersona().name;
  const app = createApiServer({
    memoryStore: h.memoryStore, moderatorAgent: h.moderatorAgent, dataDir: h.dir, sse: h.sse,
  });
  const patch = buildFablePatchDocument({ persona: { name: 'Changed' }, sales: { enabled: true } });
  const response = await app.request('/api/fable-patch/apply', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ patch, mode: 'merge' }),
  });
  expect(response.status).toBe(503);
  expect(h.moderatorAgent.getPersona().name).toBe(original);
  const snapshots = await app.request('/api/fable-patch/snapshots');
  expect((await snapshots.json()).snapshots).toHaveLength(0);
});

test('generated preview compares against current settings after the asynchronous planner completes', async () => {
  const h = createHarness();
  h.moderatorAgent.updateSettings({ persona: { name: 'Original' } });
  const app = createApiServer({
    memoryStore: h.memoryStore, moderatorAgent: h.moderatorAgent, dataDir: h.dir, sse: h.sse,
    fablePatchPlanner: async () => {
      h.moderatorAgent.updateSettings({ persona: { name: 'Newer' } });
      return buildFablePatchDocument({ persona: { name: 'Proposed' } });
    },
  });
  const response = await app.request('/api/fable-patch/generate', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: 'Rename assistant', includeCurrentContext: true }),
  });
  expect(response.status).toBe(200);
  const result = await response.json();
  expect(result.preview.diff).toContainEqual({
    path: 'persona.name', section: 'persona', kind: 'changed', before: 'Newer', after: 'Proposed',
  });
});

test('#317: rolling back to a snapshot saved with a retired rule intent drops that rule and restores the rest', async () => {
  const h = createHarness();
  new FablePatchSnapshotStore(h.dir).save({
    label: 'Older preset',
    config: { policy: { defaultAction: 'draft', rules: [{ id: 'consent', intent: 'consent_request', effect: 'require_approval', action: 'draft' }] } },
  });
  const app = createApiServer({
    memoryStore: h.memoryStore, moderatorAgent: h.moderatorAgent, dualMemoryManager: h.dualMemoryManager,
    dataDir: h.dir, sse: h.sse, salesPipeline: h.salesPipeline,
  });

  const rollbackRes = await app.request('/api/fable-patch/rollback', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}),
  });

  expect(rollbackRes.status).toBe(200);
  expect(h.moderatorAgent.getPolicy().rules).toEqual([]);
});

test('#317: an imported rule with an unknown intent names the allowed intents', () => {
  const parsed = parseFablePatchDocument({
    format: 'fable-patch', schemaVersion: 1, metadata: { name: 'Old' },
    config: { policy: { rules: [{ id: 'r', intent: 'recipient_confusion', effect: 'deny' }] } },
  });
  expect(parsed.ok).toBe(false);
  if (!parsed.ok) expect(parsed.errors.join(' ')).toContain('financial_transaction');
});

function withTemplate(followUpTemplate: string) {
  return parseFablePatchDocument({ format: 'fable-patch', schemaVersion: 1, config: { sales: { followUpTemplate } } });
}

test('#290: a patch carries the sales follow-up template and refuses a name Meta would reject', async () => {
  const h = createHarness();
  h.salesPipeline.saveConfig('default', { followUpTemplate: 'sales_followup' });
  const app = createApiServer({
    memoryStore: h.memoryStore,
    moderatorAgent: h.moderatorAgent,
    dualMemoryManager: h.dualMemoryManager,
    dataDir: h.dir,
    sse: h.sse,
    salesPipeline: h.salesPipeline,
  });

  const exported = await (await app.request('/api/fable-patch/export?name=Baseline')).json();
  expect(exported.config.sales.followUpTemplate).toBe('sales_followup');

  expect(withTemplate('order_update_v2')).toMatchObject({ ok: true });
  expect(withTemplate('')).toMatchObject({ ok: true });
  expect(withTemplate('Order Update')).toEqual({
    ok: false, errors: ['config.sales.followUpTemplate must be a Meta template name (lowercase letters, digits, underscores)'],
  });

  const schema = await (await app.request('/api/fable-patch/schema')).json();
  expect(JSON.stringify(schema)).toContain('followUpTemplate');
});
