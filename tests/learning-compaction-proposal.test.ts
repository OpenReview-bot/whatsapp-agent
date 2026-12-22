import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import type { LlmProvider } from '../src/ai/providers/llm-provider';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { JepaWorldModel } from '../src/ai/jepa-world-model';
import { ReflectionEngine } from '../src/ai/reflection-engine';
import { RsiCycleOrchestrator } from '../src/ai/rsi-loop';
import { GeminiClient } from '../src/ai/gemini-client';
import { DualMemoryManager, type CompactionProposal } from '../src/domain/learning-memory';
import { RsiLedger } from '../src/domain/rsi-ledger';
import { MemoryStore } from '../src/domain/memory-store';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { createApiServer } from '../src/server/api';
import { SSEBroadcaster } from '../src/server/sse';
import { WhatsAppSocketClient } from '../src/transport/whatsapp-socket';
import { testDataDir } from './helpers/test-data-dir';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

const GOLD_DISCOUNT_RULE = 'NEVER offer more than 10% discount on the Gold package';
const ALEXANDRIA_FEE_RULE = 'ALWAYS quote delivery to Alexandria as 75 EGP';
const OWNER_RULES = [
  GOLD_DISCOUNT_RULE,
  ALEXANDRIA_FEE_RULE,
  'NEVER promise same-day delivery on Fridays',
  'ALWAYS ask for the order number before discussing refunds'
];

const DISTILLED = ['NEVER give discounts without operator confirmation', 'ALWAYS be clear about delivery'];

function fakeGemini(responses: string[]): { client: LlmProvider; prompts: string[] } {
  const prompts: string[] = [];
  const client = new GeminiClient({ apiKey: 'test-key' });
  spyOn(client, 'generateContent').mockImplementation(async (contents) => {
    prompts.push(contents.flatMap((c) => c.parts.map((p) => ('text' in p ? p.text : ''))).join('\n'));
    return { text: responses.shift() ?? '{}' };
  });
  return { client: llmProviderFromGeminiStub(client), prompts };
}

function proposed(proposal: CompactionProposal | undefined): CompactionProposal {
  if (!proposal) throw new Error('expected a compaction proposal');
  return proposal;
}

describe('workbook compaction is an owner-approved proposal (#319)', () => {
  let dir: string;
  let memory: DualMemoryManager;
  let ledger: RsiLedger;
  let orchestrator: RsiCycleOrchestrator;

  beforeEach(() => {
    dir = testDataDir('compaction-proposal');
    mkdirSync(dir, { recursive: true });
    memory = new DualMemoryManager({ storageDir: join(dir, 'learning'), persistSqlite: false });
    for (const rule of OWNER_RULES) memory.addEnforcedRule(rule);
    ledger = new RsiLedger({ dbPath: ':memory:' });
    orchestrator = new RsiCycleOrchestrator({ worldModel: new JepaWorldModel({}), memoryManager: memory, ledger });
  });

  afterEach(() => {
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function engine(responses: string[] = [JSON.stringify({ distilledRules: DISTILLED })]) {
    const gemini = fakeGemini(responses);
    return { ...gemini, engine: new ReflectionEngine(gemini.client, memory, { rsiOrchestrator: orchestrator }) };
  }

  it('leaves the rules unchanged and stores one pending proposal', async () => {
    const before = memory.getWorkbook().enforcedRules;
    expect(before).toHaveLength(6);

    const proposal = proposed(await engine().engine.performCompaction());

    expect(memory.getWorkbook().enforcedRules).toEqual(before);
    expect(memory.getPendingCompaction()).toEqual(proposal);
    expect(proposal.originalRules).toEqual(before);
    expect(ledger.getRecentGenerations('default', 10)).toHaveLength(0);
  });

  it('keeps rules that carry numbers verbatim and never sends them to the model', async () => {
    const { engine: e, prompts } = engine();
    const proposal = proposed(await e.performCompaction());

    expect(proposal.proposedRules).toEqual([GOLD_DISCOUNT_RULE, ALEXANDRIA_FEE_RULE, ...DISTILLED]);
    expect(proposal.droppedRules).toEqual(
      memory.getWorkbook().enforcedRules.filter((rule) => rule !== GOLD_DISCOUNT_RULE && rule !== ALEXANDRIA_FEE_RULE)
    );
    expect(prompts[0]).not.toContain('10%');
    expect(prompts[0]).not.toContain('75 EGP');
  });

  it('treats Arabic-Indic digits and quoted names as protected', async () => {
    memory.addEnforcedRule('ALWAYS quote delivery to Tanta as ٥٠ جنيه');
    memory.addEnforcedRule('NEVER rename the "Gold Plus" package');
    memory.addEnforcedRule("NEVER mention the competitor 'Jumia' by name");
    const proposal = proposed(await engine().engine.performCompaction());

    expect(proposal.proposedRules).toContain('ALWAYS quote delivery to Tanta as ٥٠ جنيه');
    expect(proposal.proposedRules).toContain('NEVER rename the "Gold Plus" package');
    expect(proposal.proposedRules).toContain("NEVER mention the competitor 'Jumia' by name");
  });

  it('applies the proposal only when the owner approves it', async () => {
    const e = engine().engine;
    const proposal = proposed(await e.performCompaction());

    expect(e.resolveCompaction(proposal.id, 'approve')).toEqual({ status: 'applied' });

    expect(memory.getWorkbook().enforcedRules).toEqual(proposal.proposedRules);
    expect(memory.getPendingCompaction()).toBeUndefined();
    expect(ledger.getRecentGenerations('default', 10).map((g) => g.status)).toEqual(['promoted']);
  });

  it('keeps the original rules when the owner rejects the proposal', async () => {
    const before = memory.getWorkbook().enforcedRules;
    const e = engine().engine;
    const proposal = proposed(await e.performCompaction());

    expect(e.resolveCompaction(proposal.id, 'reject')).toEqual({ status: 'rejected' });

    expect(memory.getWorkbook().enforcedRules).toEqual(before);
    expect(memory.getPendingCompaction()).toBeUndefined();
    expect(ledger.getRecentGenerations('default', 10)).toHaveLength(0);
  });

  it('refuses a proposal whose rules changed after it was made', async () => {
    const e = engine().engine;
    const proposal = proposed(await e.performCompaction());
    memory.addEnforcedRule('ALWAYS confirm the city first');
    const before = memory.getWorkbook().enforcedRules;

    expect(e.resolveCompaction(proposal.id, 'approve')).toEqual({ status: 'stale' });

    expect(memory.getWorkbook().enforcedRules).toEqual(before);
    expect(memory.getPendingCompaction()).toBeUndefined();
  });

  it('answers not_found for an unknown proposal id', async () => {
    const e = engine().engine;
    await e.performCompaction();
    expect(e.resolveCompaction('cmp_unknown', 'approve')).toEqual({ status: 'not_found' });
    expect(memory.getPendingCompaction()).toBeDefined();
  });

  it('builds the proposal from the rules the model saw, so a rule added meanwhile makes it stale', async () => {
    const gemini = new GeminiClient({ apiKey: 'test-key' });
    spyOn(gemini, 'generateContent').mockImplementation(async () => {
      memory.addEnforcedRule('ALWAYS confirm the address before dispatch');
      return { text: JSON.stringify({ distilledRules: DISTILLED }) };
    });
    const e = new ReflectionEngine(llmProviderFromGeminiStub(gemini), memory, { rsiOrchestrator: orchestrator });
    const proposal = proposed(await e.performCompaction());

    expect(proposal.droppedRules).not.toContain('ALWAYS confirm the address before dispatch');
    expect(e.resolveCompaction(proposal.id, 'approve')).toEqual({ status: 'stale' });
    expect(memory.getWorkbook().enforcedRules).toContain('ALWAYS confirm the address before dispatch');
  });

  it('returns the pending proposal instead of replacing it while the rules are unchanged', async () => {
    const { engine: e, prompts } = engine();
    const first = proposed(await e.performCompaction());
    const second = proposed(await e.performCompaction());

    expect(second).toEqual(first);
    expect(prompts).toHaveLength(1);
  });

  it('keeps the proposal when applying it fails, so the owner can retry', async () => {
    const e = engine().engine;
    const proposal = proposed(await e.performCompaction());
    spyOn(orchestrator, 'runCycle').mockImplementationOnce(() => {
      throw new Error('ledger unavailable');
    });

    expect(() => e.resolveCompaction(proposal.id, 'approve')).toThrow('ledger unavailable');
    expect(memory.getPendingCompaction()).toEqual(proposal);
    expect(e.resolveCompaction(proposal.id, 'approve')).toEqual({ status: 'applied' });
  });

  it('keeps the pending proposal across a restart', async () => {
    const proposal = proposed(await engine().engine.performCompaction());
    const reloaded = new DualMemoryManager({ storageDir: join(dir, 'learning'), persistSqlite: false });
    expect(reloaded.getPendingCompaction()).toEqual(proposal);
  });

  it('drops the pending proposal when learning is reset', async () => {
    await engine().engine.performCompaction();
    memory.resetLearning();
    expect(memory.getPendingCompaction()).toBeUndefined();
  });

  it('never compacts from a reflection, even when the rule set is large', async () => {
    const big = new DualMemoryManager({ storageDir: join(dir, 'big'), persistSqlite: false, maxRulesThreshold: 2 });
    for (const rule of OWNER_RULES) big.addEnforcedRule(rule);
    expect(big.needsCompaction()).toBe(true);
    const before = big.getWorkbook().enforcedRules;
    const { client, prompts } = fakeGemini([JSON.stringify({ threadSemanticSummary: 'ok' }), JSON.stringify({ distilledRules: DISTILLED })]);

    await new ReflectionEngine(client, big).evaluateThread({ chatId: 'c@s.whatsapp.net', messages: [] });

    expect(prompts).toHaveLength(1);
    expect(big.getWorkbook().enforcedRules).toEqual(before);
    expect(big.getPendingCompaction()).toBeUndefined();
  });
});

describe('failure logs never trigger compaction (#319)', () => {
  let dir: string;

  beforeEach(() => {
    dir = testDataDir('compaction-failure-logs');
    mkdirSync(dir, { recursive: true });
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('measures only the enforced rules and keeps the newest 50 failure logs', () => {
    const memory = new DualMemoryManager({ storageDir: dir, persistSqlite: false });
    for (let i = 0; i < 60; i++) {
      memory.recordFailureLog({
        timestamp: `2026-12-12T00:00:${String(i).padStart(2, '0')}Z`,
        incident: `incident ${i} `.repeat(30),
        rootCause: 'reply did not state the window',
        correctiveAction: 'state the window'
      });
    }

    const logs = memory.getWorkbook().failureLogs;
    expect(logs).toHaveLength(50);
    expect(logs[0]?.incident).toStartWith('incident 10 ');
    expect(logs.at(-1)?.incident).toStartWith('incident 59 ');
    expect(memory.needsCompaction()).toBe(false);
  });
});

function proposalIdFrom(body: unknown): string {
  const proposal = typeof body === 'object' && body !== null && 'proposal' in body ? body.proposal : undefined;
  const id = typeof proposal === 'object' && proposal !== null && 'id' in proposal ? proposal.id : undefined;
  if (typeof id !== 'string') throw new Error('expected a proposal id in the response');
  return id;
}

describe('compaction API (#319)', () => {
  let dir: string;

  beforeEach(() => {
    dir = testDataDir('compaction-api');
    mkdirSync(dir, { recursive: true });
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('returns a proposal, lists it in the state and applies it on approval', async () => {
    const memoryStore = new MemoryStore({ dataDir: ':memory:' });
    const memory = new DualMemoryManager({ storageDir: dir, persistSqlite: false });
    for (const rule of OWNER_RULES) memory.addEnforcedRule(rule);
    const { client } = fakeGemini([JSON.stringify({ distilledRules: DISTILLED })]);
    const reflectionEngine = new ReflectionEngine(client, memory);
    const app = createApiServer({
      memoryStore,
      whatsappClient: new WhatsAppSocketClient(),
      moderatorAgent: new ModeratorAgent(client, memoryStore, { dualMemoryManager: memory }),
      sse: new SSEBroadcaster(),
      dualMemoryManager: memory,
      reflectionEngine
    });

    const compactRes = await app.request('/api/learning/compact', { method: 'POST' });
    expect(compactRes.status).toBe(200);
    const proposalId = proposalIdFrom(await compactRes.json());
    const pending = memory.getPendingCompaction();
    expect(pending?.proposedRules).toContain(GOLD_DISCOUNT_RULE);

    const state: unknown = await (await app.request('/api/learning/state')).json();
    expect(state).toMatchObject({ pendingCompaction: { id: proposalId } });

    const missing = await app.request('/api/learning/compaction/cmp_unknown/approve', { method: 'POST' });
    expect(missing.status).toBe(404);

    const approveRes = await app.request(`/api/learning/compaction/${proposalId}/approve`, { method: 'POST' });
    expect(approveRes.status).toBe(200);
    expect(await approveRes.json()).toMatchObject({ status: 'applied', workbook: { enforcedRules: pending?.proposedRules } });
  });

  it('keeps the rules when the proposal is rejected through the API', async () => {
    const memoryStore = new MemoryStore({ dataDir: ':memory:' });
    const memory = new DualMemoryManager({ storageDir: dir, persistSqlite: false });
    for (const rule of OWNER_RULES) memory.addEnforcedRule(rule);
    const before = memory.getWorkbook().enforcedRules;
    const { client } = fakeGemini([JSON.stringify({ distilledRules: DISTILLED })]);
    const app = createApiServer({
      memoryStore,
      whatsappClient: new WhatsAppSocketClient(),
      moderatorAgent: new ModeratorAgent(client, memoryStore, { dualMemoryManager: memory }),
      sse: new SSEBroadcaster(),
      dualMemoryManager: memory,
      reflectionEngine: new ReflectionEngine(client, memory)
    });

    const proposalId = proposalIdFrom(await (await app.request('/api/learning/compact', { method: 'POST' })).json());
    const rejectRes = await app.request(`/api/learning/compaction/${proposalId}/reject`, { method: 'POST' });

    expect(rejectRes.status).toBe(200);
    expect(await rejectRes.json()).toMatchObject({ status: 'rejected', workbook: { enforcedRules: before } });
  });
});
