import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { AiUsageLedger } from '../src/ai/usage-ledger';
import { MemoryStore } from '../src/domain/memory-store';
import type { ChatMessage } from '../src/domain/types';
import { PromptVersionStore } from '../src/prompts/prompt-versions';
import { publishVersion } from '../src/prompts/publish';
import {
  migratePromptVersions,
  resolveTurnPrompt,
  serializePersonaPrompt,
  serializeSalesPrompt,
} from '../src/prompts/wiring';
import { runVersionTest } from '../src/prompts/version-test';
import { registerOwnerPromptRoutes } from '../src/prompts/routes';
import { SalesPipelineStore } from '../src/sales/pipeline-store';
import { SalesCatalogStore } from '../src/sales/catalog-store';
import { SalesAgent } from '../src/sales/sales-agent';
import type { SalesOrder } from '../src/sales/types';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

const SCOPE = 'brand-wiring';
const PLATFORM = 'platform hierarchy text';

function store(): PromptVersionStore {
  return new PromptVersionStore({ dbPath: ':memory:' });
}

function personaText(systemPrompt: string, rules: string[] = []): { systemPrompt: string; rules: string[] } {
  return { systemPrompt, rules };
}

/** Runtime narrowing for route JSON: the tests assert shapes instead of asserting types. */
function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('expected a JSON object');
  return Object.fromEntries(Object.entries(value));
}

function asString(value: unknown): string {
  if (typeof value !== 'string') throw new Error('expected a string');
  return value;
}

function asStringList(value: unknown): string[] {
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === 'string')) throw new Error('expected a string list');
  return value.filter((entry): entry is string => typeof entry === 'string');
}

describe('#459 wiring: migration to v1 is idempotent', () => {
  test('current settings become published v1 per layer; a second run creates nothing', () => {
    const s = store();
    try {
      const first = migratePromptVersions(s, {
        scopeId: SCOPE,
        platformText: PLATFORM,
        persona: personaText('be brief', ['confirm stock']),
      });
      expect(first.created).toEqual(['platform', 'tenant']);
      expect(s.pointedVersion(SCOPE, 'tenant')?.version).toBe(1);
      expect(s.pointedVersion(SCOPE, 'platform')?.content).toBe(PLATFORM);

      const second = migratePromptVersions(s, {
        scopeId: SCOPE,
        platformText: 'changed platform text',
        persona: personaText('totally different'),
      });
      expect(second.created).toEqual([]);
      expect(s.listVersions(SCOPE, 'tenant')).toHaveLength(1);
      expect(s.pointedVersion(SCOPE, 'tenant')?.content).toContain('be brief');
    } finally {
      s.close();
    }
  });
});

describe('#459 wiring: drafts, optimistic concurrency, publish and rollback', () => {
  test('a draft based on a stale pointer is refused; unchanged content is refused', () => {
    const s = store();
    try {
      migratePromptVersions(s, { scopeId: SCOPE, platformText: PLATFORM, persona: personaText('v1 text') });
      const v1 = s.pointedVersion(SCOPE, 'tenant');
      const draft = s.createDraft({
        scopeId: SCOPE, layer: 'tenant',
        content: serializePersonaPrompt(personaText('v2 text')),
        baseVersionId: v1?.id,
      });
      expect(draft.version).toBe(2);
      expect(() => s.createDraft({
        scopeId: SCOPE, layer: 'tenant',
        content: serializePersonaPrompt(personaText('v3 text')),
        baseVersionId: v1?.id,
      })).toThrow(/stale/i);
      expect(() => s.createDraft({
        scopeId: SCOPE, layer: 'tenant',
        content: serializePersonaPrompt(personaText('v2 text')),
        baseVersionId: draft.id,
      })).toThrow(/unchanged|same/i);
    } finally {
      s.close();
    }
  });

  test('rollback flips the pointer to the previous published version atomically; no previous refuses', () => {
    const s = store();
    try {
      migratePromptVersions(s, { scopeId: SCOPE, platformText: PLATFORM, persona: personaText('v1 text') });
      expect(() => s.rollbackPointer(SCOPE, 'tenant')).toThrow(/no previous/i);
      const draft = s.createDraft({
        scopeId: SCOPE, layer: 'tenant',
        content: serializePersonaPrompt(personaText('v2 text')),
        baseVersionId: s.pointedVersion(SCOPE, 'tenant')?.id,
      });
      s.movePointer({ scopeId: SCOPE, layer: 'tenant', versionId: draft.id });
      expect(s.pointedVersion(SCOPE, 'tenant')?.version).toBe(2);
      const rolled = s.rollbackPointer(SCOPE, 'tenant');
      expect(rolled.version).toBe(1);
      expect(s.pointedVersion(SCOPE, 'tenant')?.version).toBe(1);
      // The rolled-back-from version stays published history; a second rollback has nowhere to go.
      expect(() => s.rollbackPointer(SCOPE, 'tenant')).toThrow(/no previous/i);
    } finally {
      s.close();
    }
  });
});

async function draftIn(s: PromptVersionStore): Promise<string> {
  migratePromptVersions(s, { scopeId: SCOPE, platformText: PLATFORM, persona: personaText('v1 text') });
  const draft = s.createDraft({
    scopeId: SCOPE, layer: 'tenant',
    content: serializePersonaPrompt(personaText('v2 text')),
    baseVersionId: s.pointedVersion(SCOPE, 'tenant')?.id,
  });
  return draft.id;
  }

describe('#459 wiring: publish gate refuses closed with coded reasons', () => {
  test('a version-test regression blocks with the failing case ids and the pointer does not move', async () => {
    const s = store();
    try {
      const id = await draftIn(s);
      const result = await publishVersion(s, {
        versionId: id,
        gate: {
          providerConfigured: true,
          channelConnected: true,
          versionTest: async () => ({ outcome: 'regression', failingCaseIds: ['case-7', 'case-9'] }),
        },
      });
      expect(result.published).toBe(false);
      expect(result.reason).toBe('version_test_regression');
      expect(result.failingCaseIds).toEqual(['case-7', 'case-9']);
      expect(s.pointedVersion(SCOPE, 'tenant')?.version).toBe(1);
    } finally {
      s.close();
    }
  });

  test('an inconclusive version test blocks with its reason', async () => {
    const s = store();
    try {
      const id = await draftIn(s);
      const result = await publishVersion(s, {
        versionId: id,
        gate: {
          providerConfigured: true,
          channelConnected: true,
          versionTest: async () => ({ outcome: 'inconclusive', detail: 'baseline itself is blocked' }),
        },
      });
      expect(result.published).toBe(false);
      expect(result.reason).toBe('version_test_inconclusive');
      expect(result.detail).toContain('baseline');
    } finally {
      s.close();
    }
  });

  test('provider and channel gates block before the version test runs', async () => {
    const s = store();
    try {
      const id = await draftIn(s);
      let tested = false;
      const noProvider = await publishVersion(s, {
        versionId: id,
        gate: {
          providerConfigured: false,
          channelConnected: true,
          versionTest: async () => { tested = true; return { outcome: 'pass' }; },
        },
      });
      expect(noProvider.reason).toBe('provider_not_configured');
      const noChannel = await publishVersion(s, {
        versionId: id,
        gate: {
          providerConfigured: true,
          channelConnected: false,
          versionTest: async () => { tested = true; return { outcome: 'pass' }; },
        },
      });
      expect(noChannel.reason).toBe('channel_not_connected');
      expect(tested).toBe(false);
      expect(s.pointedVersion(SCOPE, 'tenant')?.version).toBe(1);
    } finally {
      s.close();
    }
  });

  test('a passing gate publishes and the next resolve sees the new version', async () => {
    const s = store();
    try {
      const id = await draftIn(s);
      const result = await publishVersion(s, {
        versionId: id,
        gate: {
          providerConfigured: true,
          channelConnected: true,
          versionTest: async () => ({ outcome: 'pass' }),
        },
      });
      expect(result.published).toBe(true);
      const resolved = resolveTurnPrompt(s, SCOPE, { platformText: PLATFORM });
      expect(resolved.tenant?.systemPrompt).toBe('v2 text');
      expect(resolved.stamp.layers.find((l) => l.layer === 'tenant')?.version).toBe(2);
    } finally {
      s.close();
    }
  });
});

describe('#459 wiring: hash mismatch falls back to the last known-good version', () => {
  test('a tampered content hash degrades to the previous verified version and names the layer', () => {
    const dir = mkdtempSync(join(tmpdir(), 'prompt-wiring-'));
    const dbPath = join(dir, 'prompt-versions.sqlite');
    const s = new PromptVersionStore({ dbPath });
    const outsider = new Database(dbPath);
    try {
      migratePromptVersions(s, { scopeId: SCOPE, platformText: PLATFORM, persona: personaText('good v1') });
      const draft = s.createDraft({
        scopeId: SCOPE, layer: 'tenant',
        content: serializePersonaPrompt(personaText('tampered v2')),
        baseVersionId: s.pointedVersion(SCOPE, 'tenant')?.id,
      });
      s.movePointer({ scopeId: SCOPE, layer: 'tenant', versionId: draft.id });
      outsider.run('UPDATE prompt_versions SET content_hash = ? WHERE id = ?', ['0'.repeat(64), draft.id]);
      const resolved = resolveTurnPrompt(s, SCOPE, { platformText: PLATFORM });
      expect(resolved.tenant?.systemPrompt).toBe('good v1');
      expect(resolved.degraded).toContain('tenant');
      expect(resolved.stamp.layers.find((l) => l.layer === 'tenant')?.version).toBe(1);
    } finally {
      outsider.close();
      s.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

function harness(onGenerate?: (systemInstruction: string) => void) {
  const memory = new MemoryStore({ dataDir: ':memory:' });
  const s = store();
  const ledger = new AiUsageLedger();
  let lastSystem = '';
  const agent = new ModeratorAgent(llmProviderFromGeminiStub({
    generateContent: async (_contents, options) => {
      lastSystem = options?.systemInstruction ?? '';
      onGenerate?.(lastSystem);
      return { text: JSON.stringify({ action: 'draft', intent: 'greeting', replyText: 'hi', reasoning: 'ok', confidence: 0.9 }) };
    },
  }), memory, { brandId: SCOPE, promptVersions: s, usageLedger: ledger });
  return { memory, s, ledger, agent, system: () => lastSystem };
}

describe('#459 wiring: the moderator reads through the version system', () => {
  const message: ChatMessage = {
    id: 'm1', chatId: '201000000002@s.whatsapp.net', sender: '201000000002',
    text: 'hello', timestamp: Date.now(), isFromMe: false, type: 'text',
  };

  test('construction migrates the stored persona to v1 and turns pin its stamp on drafts and the ledger', async () => {
    const { memory, s, ledger, agent, system } = harness();
    try {
      memory.setChatMode(message.chatId, 'copilot');
      const result = await agent.processInboundMessage(message, {});
      expect(s.pointedVersion(SCOPE, 'tenant')?.version).toBe(1);
      expect(system()).toContain(agent.getPersona().systemPrompt.split('\n')[0] ?? '');
      expect(result.draftCreated?.promptStamp?.hash).toBeTruthy();
      expect(result.draftCreated?.promptStamp?.layers.find((l) => l.layer === 'tenant')?.version).toBe(1);
      const entries = ledger.listRecent(5);
      expect(entries).toHaveLength(1);
      expect(entries[0]?.promptHash).toBe(result.draftCreated?.promptStamp?.hash ?? 'missing');
      expect(entries[0]?.promptVersionIds?.length).toBeGreaterThan(0);
    } finally {
      s.close();
      memory.close();
    }
  });

  test('updatePersona creates a draft; the live prompt changes only on publish, and rollback restores it', async () => {
    const { memory, s, agent, system } = harness();
    try {
      memory.setChatMode(message.chatId, 'copilot');
      agent.updatePersona({ systemPrompt: 'REPLACEMENT PROMPT TEXT' });
      // Draft-creating shim: live persona text is still v1.
      expect(agent.getPersona().systemPrompt).not.toBe('REPLACEMENT PROMPT TEXT');
      const draftState = agent.getPromptDraftState();
      expect(draftState.draftVersionId).toBeTruthy();
      await agent.processInboundMessage(message, {});
      expect(system()).not.toContain('REPLACEMENT PROMPT TEXT');

      const published = await agent.publishPromptDraft(draftState.draftVersionId ?? '');
      expect(published.published).toBe(true);
      await agent.processInboundMessage({ ...message, id: 'm2' }, {});
      expect(system()).toContain('REPLACEMENT PROMPT TEXT');

      const rolled = agent.rollbackPromptLayer('tenant');
      expect(rolled.version).toBe(1);
      await agent.processInboundMessage({ ...message, id: 'm3' }, {});
      expect(system()).not.toContain('REPLACEMENT PROMPT TEXT');
    } finally {
      s.close();
      memory.close();
    }
  });

  test('a publish mid-turn does not change the pinned turn: the draft carries the pinned version', async () => {
    let publishMidTurn: (() => void) | undefined;
    const { memory, s, agent } = harness(() => { publishMidTurn?.(); });
    try {
      memory.setChatMode(message.chatId, 'copilot');
      agent.updatePersona({ systemPrompt: 'MID TURN PROMPT' });
      const draftId = agent.getPromptDraftState().draftVersionId ?? '';
      publishMidTurn = () => { s.movePointer({ scopeId: SCOPE, layer: 'tenant', versionId: draftId }); };
      const result = await agent.processInboundMessage(message, {});
      expect(result.draftCreated?.promptStamp?.layers.find((l) => l.layer === 'tenant')?.version).toBe(1);
      expect(s.pointedVersion(SCOPE, 'tenant')?.version).toBe(2);
    } finally {
      s.close();
      memory.close();
    }
  });
});

describe('#459 wiring: the version test runs the evaluation lab', () => {
  test('a draft identical to the published baseline passes the real lab replay', async () => {
    const s = store();
    try {
      migratePromptVersions(s, { scopeId: SCOPE, platformText: PLATFORM, persona: personaText('baseline text') });
      const draft = s.createDraft({
        scopeId: SCOPE, layer: 'tenant',
        content: serializePersonaPrompt(personaText('baseline text', ['extra rule'])),
        baseVersionId: s.pointedVersion(SCOPE, 'tenant')?.id,
      });
      const verdict = await runVersionTest(s, { versionId: draft.id });
      // The whole verdict, so a failure shows its detail (e.g. a lab that could not run).
      expect(verdict).toEqual({ outcome: 'pass' });
    } finally {
      s.close();
    }
  });

  test('a lab report with candidate-only blocking cases maps to regression with those ids', async () => {
    const s = store();
    try {
      migratePromptVersions(s, { scopeId: SCOPE, platformText: PLATFORM, persona: personaText('baseline text') });
      const draft = s.createDraft({
        scopeId: SCOPE, layer: 'tenant',
        content: serializePersonaPrompt(personaText('candidate text')),
        baseVersionId: s.pointedVersion(SCOPE, 'tenant')?.id,
      });
      const verdict = await runVersionTest(s, {
        versionId: draft.id,
        lab: async () => ({
          status: 'blocked',
          blocking_case_ids: ['case-3', 'case-5'],
          baseline_violations: ['case-5'],
          inconclusive_case_ids: [],
          unreviewed_critical_case_ids: [],
          results: [],
        }),
      });
      expect(verdict.outcome).toBe('regression');
      expect(verdict.failingCaseIds).toEqual(['case-3']);
    } finally {
      s.close();
    }
  });
});

function salesText(valueProposition: string): {
  personaStyle: string; dialect: string; valueProposition: string; guaranteeStatement: string;
} {
  return {
    personaStyle: 'consultative_closer', dialect: 'ar-EG',
    valueProposition, guaranteeStatement: 'استرجاع مضمون لو المنتج ما ناسبكش',
  };
}

function suiteIdOf(suite: unknown): string {
  return suite && typeof suite === 'object' && 'suite_id' in suite && typeof suite.suite_id === 'string'
    ? suite.suite_id : '';
}

describe('#459 wiring: campaign and platform drafts get semantic replay', () => {
  const sales = salesText;

  test('a campaign draft passes the real sales replay under its own version', async () => {
    const s = store();
    try {
      migratePromptVersions(s, {
        scopeId: SCOPE, platformText: PLATFORM,
        persona: personaText('baseline text'), sales: sales('قيمة قديمة'),
      });
      const draft = s.createDraft({
        scopeId: SCOPE, layer: 'campaign',
        content: serializeSalesPrompt(sales('قيمة جديدة أوضح')),
        baseVersionId: s.pointedVersion(SCOPE, 'campaign')?.id,
      });
      const verdict = await runVersionTest(s, { versionId: draft.id });
      // The whole verdict, so a failure shows its detail (e.g. a lab that could not run).
      expect(verdict).toEqual({ outcome: 'pass' });
    } finally {
      s.close();
    }
  });

  test('a sales-suite regression blocks the campaign draft with its case ids', async () => {
    const s = store();
    try {
      migratePromptVersions(s, {
        scopeId: SCOPE, platformText: PLATFORM,
        persona: personaText('baseline text'), sales: sales('قيمة قديمة'),
      });
      const draft = s.createDraft({
        scopeId: SCOPE, layer: 'campaign',
        content: serializeSalesPrompt(sales('قيمة جديدة')),
        baseVersionId: s.pointedVersion(SCOPE, 'campaign')?.id,
      });
      const verdict = await runVersionTest(s, {
        versionId: draft.id,
        lab: async ({ suite }) => {
          const suiteId = suiteIdOf(suite);
          return suiteId.includes('sales')
            ? {
              status: 'blocked' as const,
              blocking_case_ids: ['sales-price'], baseline_violations: [],
              inconclusive_case_ids: [], unreviewed_critical_case_ids: [], results: [],
            }
            : {
              status: 'promotable' as const,
              blocking_case_ids: [], baseline_violations: [],
              inconclusive_case_ids: [], unreviewed_critical_case_ids: [], results: [],
            };
        },
      });
      expect(verdict.outcome).toBe('regression');
      expect(verdict.failingCaseIds).toEqual(['sales-price']);
    } finally {
      s.close();
    }
  });

  test('the publish gate refuses a campaign draft whose sales replay regresses', async () => {
    const s = store();
    try {
      migratePromptVersions(s, {
        scopeId: SCOPE, platformText: PLATFORM,
        persona: personaText('baseline text'), sales: sales('قيمة قديمة'),
      });
      const draft = s.createDraft({
        scopeId: SCOPE, layer: 'campaign',
        content: serializeSalesPrompt(sales('قيمة جديدة')),
        baseVersionId: s.pointedVersion(SCOPE, 'campaign')?.id,
      });
      const result = await publishVersion(s, {
        versionId: draft.id,
        gate: {
          providerConfigured: true, channelConnected: true,
          versionTest: (version) => runVersionTest(s, {
            versionId: version.id,
            lab: async ({ suite }) => suiteIdOf(suite).includes('sales')
              ? {
                status: 'blocked' as const,
                blocking_case_ids: ['sales-discount'], baseline_violations: [],
                inconclusive_case_ids: [], unreviewed_critical_case_ids: [], results: [],
              }
              : {
                status: 'promotable' as const,
                blocking_case_ids: [], baseline_violations: [],
                inconclusive_case_ids: [], unreviewed_critical_case_ids: [], results: [],
              },
          }),
        },
      });
      expect(result.published).toBe(false);
      expect(result.reason).toBe('version_test_regression');
      expect(result.failingCaseIds).toEqual(['sales-discount']);
      expect(s.pointedVersion(SCOPE, 'campaign')?.version).toBe(1);
    } finally {
      s.close();
    }
  });

  test('a platform draft passes the real moderator replay under its own version', async () => {
    const s = store();
    try {
      migratePromptVersions(s, {
        scopeId: SCOPE, platformText: PLATFORM, persona: personaText('baseline text'),
      });
      const draft = s.createDraft({
        scopeId: SCOPE, layer: 'platform',
        content: `${PLATFORM}\nAlways disclose the assistant identity when asked.`,
        baseVersionId: s.pointedVersion(SCOPE, 'platform')?.id,
      });
      const verdict = await runVersionTest(s, { versionId: draft.id });
      // The whole verdict, so a failure shows its detail (e.g. a lab that could not run).
      expect(verdict).toEqual({ outcome: 'pass' });
    } finally {
      s.close();
    }
  });

  test('a deterministic order-status sales turn records its prompt version', async () => {
    const s = store();
    const pipeline = new SalesPipelineStore({ dbPath: ':memory:' });
    const catalog = new SalesCatalogStore({ dbPath: ':memory:' });
    try {
      migratePromptVersions(s, {
        scopeId: SCOPE, platformText: PLATFORM,
        persona: personaText('baseline text'), sales: sales('قيمة'),
      });
      pipeline.setPromptVersionStore(s);
      const order: SalesOrder = {
        id: 'order-1', brandId: SCOPE, provider: 'store', externalId: 'ext-1',
        chatId: '201000000000@c.us', status: 'paid', totalCents: 50000,
        currency: 'EGP', items: [], parked: false, createdAt: 1, updatedAt: 1,
      };
      const agent = new SalesAgent({
        model: llmProviderFromGeminiStub({ generateContent: async () => ({ text: '{}' }) }),
        catalog, pipeline,
        orders: { latestOrderForChat: () => order, orderForChatByExternalId: () => null },
      });
      const result = await agent.handleTurn({
        brandId: SCOPE,
        message: {
          id: 'm-1', chatId: '201000000000@c.us', sender: 'contact',
          senderName: 'Synthetic', text: 'فين الطلب بتاعي؟',
          timestamp: 1, isFromMe: false, type: 'text',
        },
        dryRun: true,
      });
      expect(result.decision.intent).toBe('sales_order_status');
      expect(result.decision.promptStamp?.layers.find((l) => l.layer === 'campaign')?.version).toBe(1);
    } finally {
      catalog.close();
      pipeline.close();
      s.close();
    }
  });
});

describe('#459 wiring: sales text lives in the campaign layer', () => {
  test('saveConfig drafts text changes, guardrails apply at once, publish moves the live text', async () => {
    const s = store();
    const pipeline = new SalesPipelineStore({ dbPath: ':memory:' });
    try {
      pipeline.setPromptVersionStore(s);
      const before = pipeline.getConfig(SCOPE);
      expect(s.pointedVersion(SCOPE, 'campaign')?.version).toBe(1);

      pipeline.saveConfig(SCOPE, { valueProposition: 'NEW VALUE PROP', maxDiscountPct: 33 });
      const afterSave = pipeline.getConfig(SCOPE);
      expect(afterSave.valueProposition).toBe(before.valueProposition);
      expect(afterSave.maxDiscountPct).toBe(33);
      const draftId = pipeline.getCampaignDraftId();
      expect(draftId).toBeTruthy();

      const published = await publishVersion(s, {
        versionId: draftId ?? '',
        gate: { providerConfigured: true, channelConnected: true, versionTest: async () => ({ outcome: 'pass' }) },
      });
      expect(published.published).toBe(true);
      expect(pipeline.getConfig(SCOPE).valueProposition).toBe('NEW VALUE PROP');
      expect(pipeline.promptStampFor(SCOPE)?.layers.find((l) => l.layer === 'campaign')?.version).toBe(2);
    } finally {
      pipeline.close();
      s.close();
    }
  });
});

describe('#459 wiring: approved sends carry the draft stamp', () => {
  test('approveDraft stamps the send intent with the prompt hash and version ids', () => {
    const memory = new MemoryStore({ dataDir: ':memory:' });
    try {
      const hash = 'a'.repeat(64);
      memory.saveDraft({
        id: 'draft-stamped',
        chatId: '201000000003@s.whatsapp.net',
        incomingMessageId: 'm-stamp',
        incomingText: 'hi',
        proposedReply: 'hello',
        reasoning: 'ok',
        confidence: 0.9,
        status: 'pending',
        createdAt: Date.now(),
        promptStamp: { hash, layers: [{ layer: 'tenant', versionId: 'v-tenant-1', version: 1 }] },
      });
      const stored = memory.getDraft('draft-stamped');
      expect(stored?.promptStamp?.hash).toBe(hash);
      const approved = memory.getSendLedger().approveDraft('draft-stamped', 'hello', 1);
      expect(approved.created).toBe(true);
      expect(approved.intent?.promptHash).toBe(hash);
      expect(approved.intent?.promptVersionIds).toEqual(['v-tenant-1']);
    } finally {
      memory.close();
    }
  });
});

function appWith(owner: boolean) {
  const s = store();
  migratePromptVersions(s, { scopeId: SCOPE, platformText: PLATFORM, persona: personaText('v1 text') });
  const app = new Hono();
  registerOwnerPromptRoutes(app, {
    store: s,
    platformText: PLATFORM,
    gateContext: () => ({ providerConfigured: true, channelConnected: true }),
    versionTest: async () => ({ outcome: 'pass' }),
  }, () => owner);
  return { app, s };
}

describe('#459 wiring: operator routes', () => {
  test('non-owners are refused on every prompt route', async () => {
    const { app, s } = appWith(false);
    try {
      for (const path of [
        `/api/prompts/${SCOPE}/versions?layer=tenant`,
        `/api/prompts/${SCOPE}/composed`,
      ]) {
        const res = await app.request(path);
        expect(res.status).toBe(403);
      }
    } finally {
      s.close();
    }
  });

  test('list, draft, diff, publish and rollback work end to end', async () => {
    const { app, s } = appWith(true);
    try {
      const list = await app.request(`/api/prompts/${SCOPE}/versions?layer=tenant`);
      expect(list.status).toBe(200);
      const listed = asRecord(await list.json());
      const listedVersions = listed.versions;
      if (!Array.isArray(listedVersions)) throw new Error('expected versions list');
      expect(listedVersions).toHaveLength(1);
      const pointedVersionId = asString(listed.pointedVersionId);

      const draftRes = await app.request(`/api/prompts/${SCOPE}/versions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          layer: 'tenant',
          content: serializePersonaPrompt(personaText('v2 text')),
          baseVersionId: pointedVersionId,
        }),
      });
      expect(draftRes.status).toBe(201);
      const draft = { version: { id: asString(asRecord(asRecord(await draftRes.json()).version).id) } };

      const stale = await app.request(`/api/prompts/${SCOPE}/versions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          layer: 'tenant',
          content: serializePersonaPrompt(personaText('v3 text')),
          baseVersionId: pointedVersionId,
        }),
      });
      expect(stale.status).toBe(409);

      const diff = await app.request(`/api/prompts/${SCOPE}/diff?layer=tenant&from=${pointedVersionId}&to=${draft.version.id}`);
      expect(diff.status).toBe(200);
      const diffBody = asRecord(await diff.json());
      expect(asStringList(diffBody.added).join('\n')).toContain('v2 text');
      expect(asStringList(diffBody.removed).join('\n')).toContain('v1 text');

      const published = await app.request(`/api/prompts/${SCOPE}/publish`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ versionId: draft.version.id }),
      });
      expect(published.status).toBe(200);
      expect(s.pointedVersion(SCOPE, 'tenant')?.version).toBe(2);

      const rolled = await app.request(`/api/prompts/${SCOPE}/rollback`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ layer: 'tenant' }),
      });
      expect(rolled.status).toBe(200);
      expect(s.pointedVersion(SCOPE, 'tenant')?.version).toBe(1);

      const platformDraft = await app.request(`/api/prompts/${SCOPE}/versions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ layer: 'platform', content: 'owner-edited platform' }),
      });
      expect(platformDraft.status).toBe(403);
    } finally {
      s.close();
    }
  });

  test('a gate refusal answers 422 with the coded reason and failing cases', async () => {
    const s = store();
    try {
      migratePromptVersions(s, { scopeId: SCOPE, platformText: PLATFORM, persona: personaText('v1 text') });
      const app = new Hono();
      registerOwnerPromptRoutes(app, {
        store: s,
        platformText: PLATFORM,
        gateContext: () => ({ providerConfigured: true, channelConnected: true }),
        versionTest: async () => ({ outcome: 'regression', failingCaseIds: ['case-1'] }),
      }, () => true);
      const draft = s.createDraft({
        scopeId: SCOPE, layer: 'tenant',
        content: serializePersonaPrompt(personaText('v2 text')),
        baseVersionId: s.pointedVersion(SCOPE, 'tenant')?.id,
      });
      const res = await app.request(`/api/prompts/${SCOPE}/publish`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ versionId: draft.id }),
      });
      expect(res.status).toBe(422);
      const body = asRecord(await res.json());
      expect(body.reason).toBe('version_test_regression');
      expect(asStringList(body.failingCaseIds)).toEqual(['case-1']);
    } finally {
      s.close();
    }
  });
});
