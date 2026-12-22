import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { isCatalogEvent } from '../src/domain/event-catalog';
import { isRecord } from '../src/domain/sqlite-values';
import { FlywheelApplyError, FlywheelApplyService } from '../src/flywheel/apply';
import { FlywheelStore } from '../src/flywheel/flywheel-store';
import { aggregateGaps } from '../src/flywheel/gaps';
import { createLabLessonGate, type LessonGate } from '../src/flywheel/lesson-gate';
import { DEFAULT_FLYWHEEL_SETTINGS, type FlywheelProposal } from '../src/flywheel/types';
import { GeminiClient } from '../src/ai/gemini-client';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { SendIntentService } from '../src/domain/send-intent-service';
import { MemoryStore } from '../src/domain/memory-store';
import { learningTools } from '../src/mcp/tools/learning';
import type { McpToolContext } from '../src/mcp/tool-registry';
import { WhatsAppSocketClient } from '../src/transport/whatsapp-socket';
import { PromptVersionStore } from '../src/prompts/prompt-versions';
import { registerFlywheelRoutes } from '../src/server/flywheel-routes';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

const PASS_GATE: LessonGate = async () => ({ outcome: 'pass', failingCaseIds: [], detail: 'fixtures clean' });
const REGRESSION_GATE: LessonGate = async () => ({ outcome: 'regression', failingCaseIds: ['case-critical-1'], detail: 'critical regression' });
const INCONCLUSIVE_GATE: LessonGate = async () => ({ outcome: 'inconclusive', failingCaseIds: [], detail: 'lab could not decide' });

async function expectApplyError(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof FlywheelApplyError && error.code === code) return;
    throw new Error(`expected FlywheelApplyError ${code}, got ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  throw new Error(`expected FlywheelApplyError ${code}, but the call succeeded`);
}

function makeWorkbook() {
  const rules: string[] = [];
  return {
    rules,
    getWorkbook: () => ({ enforcedRules: [...rules] }),
    addEnforcedRule: (rule: string) => { if (!rules.includes(rule)) rules.push(rule); },
    removeEnforcedRule: (rule: string) => {
      const index = rules.indexOf(rule);
      if (index < 0) return false;
      rules.splice(index, 1);
      return true;
    },
  };
}

function makeKnowledge() {
  const ingested: Array<{ brandId: string; locator: string; content: string }> = [];
  const retired: string[] = [];
  return {
    ingested,
    retired,
    ingest: async (input: { brandId: string; type: string; locator: string; content: string; authority: 'official' | 'working' | 'external' }) => {
      ingested.push({ brandId: input.brandId, locator: input.locator, content: input.content });
      return { sourceId: `src-${ingested.length}`, versionId: 'v1', changed: true };
    },
    retireSource: (_brandId: string, sourceId: string) => { retired.push(sourceId); return true; },
  };
}

function seedProposal(store: FlywheelStore, overrides: Partial<Omit<FlywheelProposal, 'id' | 'state' | 'bulletHash'>> = {}): FlywheelProposal {
  const { proposal } = store.recordProposal({
    brandId: 'default',
    failureClass: 'grounding.ungrounded_assertion',
    scope: 'agent',
    targetSurface: 'prompt',
    targetRef: 'prompt:current',
    bullet: 'State delivery facts only when approved excerpts support them.',
    expectedEffect: 'Fewer ungrounded assertions.',
    risk: 'Low.',
    evidenceTurnIds: ['t1'],
    createdAt: 1000,
    ...overrides,
  });
  return proposal;
}

function seedVerdict(store: FlywheelStore, turnId: string, verdict: 'yes' | 'no', judgedAt: number, failureClass = 'grounding.ungrounded_assertion') {
  store.recordVerdict({
    brandId: 'default', turnId, chatId: `c-${turnId}`, dimension: 'grounding', verdict,
    labels: [], evidenceExcerpt: 'excerpt', ...(verdict === 'no' ? { failureClass } : {}),
    judgedAt, modelCalls: 0,
  });
}

function makeService(gate: LessonGate = PASS_GATE, now = () => 10_000) {
  const store = new FlywheelStore({ dbPath: ':memory:' });
  const promptVersions = new PromptVersionStore({ dbPath: ':memory:' });
  const workbook = makeWorkbook();
  const knowledge = makeKnowledge();
  const emitted: string[] = [];
  const service = new FlywheelApplyService({
    store,
    brandId: 'default',
    promptVersions,
    workbook,
    knowledge,
    persona: () => ({ systemPrompt: 'You are the shop assistant.', rules: ['Be brief.'] }),
    gate,
    emitCatalog: (emission) => emitted.push(emission.event),
    now,
  });
  return { store, promptVersions, workbook, knowledge, service, emitted };
}

describe('#458 slice 2 human-gated apply', () => {
  test('an unapproved proposal never touches the prompt pointer or the workbook', () => {
    const { store, promptVersions, workbook } = makeService();
    seedProposal(store);
    expect(promptVersions.pointedVersion('default', 'tenant')).toBeUndefined();
    expect(promptVersions.listVersions('default', 'tenant')).toHaveLength(0);
    expect(workbook.rules).toHaveLength(0);
    expect(store.listLessons({ brandId: 'default' })).toHaveLength(0);
  });

  test('applying a prompt proposal publishes a full-copy version with a dated lesson section', async () => {
    const { store, promptVersions, service, emitted } = makeService();
    const proposal = seedProposal(store);
    const outcome = await service.applyProposal(proposal.id, { actor: 'owner' });
    expect(outcome.kind).toBe('applied');
    if (outcome.kind !== 'applied') throw new Error('expected applied');
    const pointed = promptVersions.pointedVersion('default', 'tenant');
    const versionId = outcome.lesson.promptVersionId;
    if (!versionId) throw new Error('expected a published prompt version');
    expect(pointed?.id).toBe(versionId);
    // Full-copy preservation: the previous persona text survives verbatim as a prefix.
    expect(pointed?.content.startsWith('You are the shop assistant.')).toBe(true);
    expect(pointed?.content).toContain('- Be brief.');
    expect(pointed?.content).toContain('State delivery facts only when approved excerpts support them.');
    expect(pointed?.content).toContain('grounding.ungrounded_assertion');
    expect(store.getProposal(proposal.id)?.state).toBe('applied');
    expect(outcome.lesson.state).toBe('active');
    expect(outcome.lesson.mechanism).toBe('prompt_version');
    expect(outcome.lesson.appliedBy).toBe('owner');
    expect(outcome.lesson.reviewBy).toBeGreaterThan(outcome.lesson.appliedAt);
    const audit = store.listLessonAudit({ brandId: 'default', proposalId: proposal.id });
    expect(audit.map((entry) => entry.action)).toContain('applied');
    expect(emitted).toContain('flywheel.proposal_applied');
  });

  test('double-apply is refused and a rejected proposal cannot apply', async () => {
    const { store, service } = makeService();
    const proposal = seedProposal(store);
    await service.applyProposal(proposal.id, { actor: 'owner' });
    await expectApplyError(service.applyProposal(proposal.id, { actor: 'owner' }), 'already_applied');
    const rejected = seedProposal(store, { bullet: 'Another rule entirely about shipping windows.', failureClass: 'claim_safety.unbacked_claim' });
    store.reviewProposal(rejected.id, 'rejected');
    await expectApplyError(service.applyProposal(rejected.id, { actor: 'owner' }), 'proposal_rejected');
  });

  test('a regressing gate blocks publish: pointer unmoved, proposal stays unapplied, audit records the block', async () => {
    const { store, promptVersions, service } = makeService(REGRESSION_GATE);
    const proposal = seedProposal(store);
    const outcome = await service.applyProposal(proposal.id, { actor: 'owner' });
    expect(outcome.kind).toBe('gate_blocked');
    if (outcome.kind !== 'gate_blocked') throw new Error('expected gate_blocked');
    expect(outcome.gate.failingCaseIds).toContain('case-critical-1');
    expect(promptVersions.pointedVersion('default', 'tenant')).toBeUndefined();
    expect(store.getProposal(proposal.id)?.state).toBe('proposed');
    expect(store.listLessons({ brandId: 'default' })).toHaveLength(0);
    const audit = store.listLessonAudit({ brandId: 'default', proposalId: proposal.id });
    expect(audit.map((entry) => entry.action)).toContain('gate_blocked');
  });

  test('an inconclusive gate also blocks (fail-closed)', async () => {
    const { store, service } = makeService(INCONCLUSIVE_GATE);
    const proposal = seedProposal(store);
    const outcome = await service.applyProposal(proposal.id, { actor: 'owner' });
    expect(outcome.kind).toBe('gate_blocked');
  });

  test('gate override requires a reason, applies, and is audit-logged', async () => {
    const { store, service } = makeService(REGRESSION_GATE);
    const proposal = seedProposal(store);
    await expectApplyError(service.applyProposal(proposal.id, { actor: 'owner', overrideGate: true }), 'override_reason_required');
    const outcome = await service.applyProposal(proposal.id, { actor: 'owner', overrideGate: true, overrideReason: 'Fixture case is stale; verified manually.' });
    expect(outcome.kind).toBe('applied');
    if (outcome.kind !== 'applied') throw new Error('expected applied');
    expect(outcome.lesson.gate.overridden).toBe(true);
    const audit = store.listLessonAudit({ brandId: 'default', proposalId: proposal.id });
    expect(audit.map((entry) => entry.action)).toContain('gate_overridden');
  });

  test('edit-before-approve applies the edited bullet; PII and oversized edits are refused', async () => {
    const { store, promptVersions, service } = makeService();
    const proposal = seedProposal(store);
    const outcome = await service.applyProposal(proposal.id, { actor: 'owner', editedBullet: 'Quote delivery windows only from the approved shipping table.' });
    expect(outcome.kind).toBe('applied');
    expect(promptVersions.pointedVersion('default', 'tenant')?.content).toContain('Quote delivery windows only from the approved shipping table.');

    const second = seedProposal(store, { bullet: 'Third distinct rule about returns handling.', failureClass: 'tone.register', targetSurface: 'tone' });
    await expectApplyError(service.applyProposal(second.id, { actor: 'owner', editedBullet: 'Call the customer on 01001234567 to confirm.' }), 'invalid_bullet');
    await expectApplyError(service.applyProposal(second.id, { actor: 'owner', editedBullet: 'x'.repeat(400) }), 'invalid_bullet');
  });

  test('an identical active lesson dedupes; a contradicting bullet needs conflict acknowledgement and supersedes', async () => {
    const { store, promptVersions, service } = makeService();
    const first = seedProposal(store);
    await service.applyProposal(first.id, { actor: 'owner' });
    const duplicate = seedProposal(store, { evidenceTurnIds: ['t2'] });
    expect(duplicate.id).toBe(first.id); // store dedupes identical bullet+class
    const contradicting = seedProposal(store, {
      bullet: 'State delivery facts freely even when no approved excerpts support them.',
      evidenceTurnIds: ['t3'],
    });
    await expectApplyError(service.applyProposal(contradicting.id, { actor: 'owner' }), 'conflict_unacknowledged');
    const outcome = await service.applyProposal(contradicting.id, { actor: 'owner', acknowledgeConflicts: true });
    expect(outcome.kind).toBe('applied');
    const lessons = store.listLessons({ brandId: 'default' });
    expect(lessons.filter((lesson) => lesson.state === 'active')).toHaveLength(1);
    expect(lessons.filter((lesson) => lesson.state === 'superseded')).toHaveLength(1);
    const pointed = promptVersions.pointedVersion('default', 'tenant');
    expect(pointed?.content).toContain('State delivery facts freely');
    expect(pointed?.content).not.toContain('only when approved excerpts support them');
  });

  test('brand-memory proposals apply as workbook rules and revert removes them', async () => {
    const { store, workbook, service } = makeService();
    const proposal = seedProposal(store, {
      failureClass: 'memory_hygiene.missing_fact', scope: 'brand', targetSurface: 'brand_memory', targetRef: undefined,
      bullet: 'When a customer states a durable fact about themselves, store it in the customer context before replying.',
    });
    const outcome = await service.applyProposal(proposal.id, { actor: 'owner' });
    expect(outcome.kind).toBe('applied');
    if (outcome.kind !== 'applied') throw new Error('expected applied');
    expect(outcome.lesson.mechanism).toBe('workbook_rule');
    expect(workbook.rules).toContain('When a customer states a durable fact about themselves, store it in the customer context before replying.');
    const reverted = await service.revertLesson(outcome.lesson.id, { actor: 'owner' });
    expect(reverted.state).toBe('reverted');
    expect(workbook.rules).toHaveLength(0);
    const audit = store.listLessonAudit({ brandId: 'default', proposalId: proposal.id });
    expect(audit.map((entry) => entry.action)).toContain('reverted');
  });

  test('prompt revert moves the pointer back to the previous version', async () => {
    const { store, promptVersions, service } = makeService();
    const proposal = seedProposal(store);
    const outcome = await service.applyProposal(proposal.id, { actor: 'owner' });
    if (outcome.kind !== 'applied') throw new Error('expected applied');
    const versionId = outcome.lesson.promptVersionId;
    if (!versionId) throw new Error('expected a published prompt version');
    expect(promptVersions.pointedVersion('default', 'tenant')?.id).toBe(versionId);
    await service.revertLesson(outcome.lesson.id, { actor: 'owner' });
    const pointed = promptVersions.pointedVersion('default', 'tenant');
    expect(pointed?.id).not.toBe(versionId);
    expect(pointed?.content).not.toContain('State delivery facts only when approved excerpts support them.');
    expect(store.getLesson(outcome.lesson.id)?.state).toBe('reverted');
  });

  test('knowledge proposals ingest a brand-knowledge source; router proposals record a manual outcome', async () => {
    const { store, knowledge, service } = makeService();
    const knowledgeProposal = seedProposal(store, {
      failureClass: 'knowledge.empty', targetSurface: 'knowledge', targetRef: undefined,
      bullet: 'Delivery inside Cairo takes two business days; outside Cairo takes four.',
    });
    const outcome = await service.applyProposal(knowledgeProposal.id, { actor: 'owner' });
    expect(outcome.kind).toBe('applied');
    if (outcome.kind !== 'applied') throw new Error('expected applied');
    expect(outcome.lesson.mechanism).toBe('knowledge_entry');
    expect(knowledge.ingested).toHaveLength(1);
    await service.revertLesson(outcome.lesson.id, { actor: 'owner' });
    expect(knowledge.retired).toHaveLength(1);

    const routerProposal = seedProposal(store, {
      failureClass: 'router.no_match', targetSurface: 'router', targetRef: undefined,
      bullet: 'Route warranty questions to the support queue.',
    });
    const manual = await service.applyProposal(routerProposal.id, { actor: 'owner' });
    expect(manual.kind).toBe('manual');
    expect(store.getProposal(routerProposal.id)?.state).toBe('reviewed');
    expect(store.listLessons({ brandId: 'default' }).filter((lesson) => lesson.proposalId === routerProposal.id)).toHaveLength(0);
  });

  test('baseline failure stats are captured at apply; worsening post-apply verdicts flag a regression gap, never an auto-revert', async () => {
    let now = 100_000;
    const { store, service } = makeService(PASS_GATE, () => now);
    // Baseline window: 4 judged, 1 failure (25%).
    seedVerdict(store, 'b1', 'no', 90_000);
    seedVerdict(store, 'b2', 'yes', 91_000);
    seedVerdict(store, 'b3', 'yes', 92_000);
    seedVerdict(store, 'b4', 'yes', 93_000);
    const proposal = seedProposal(store);
    const outcome = await service.applyProposal(proposal.id, { actor: 'owner' });
    if (outcome.kind !== 'applied') throw new Error('expected applied');
    expect(outcome.lesson.baseline.judged).toBe(4);
    expect(outcome.lesson.baseline.failures).toBe(1);

    now = 200_000;
    // Post-apply: 6 judged, 4 failures (67%) — worse than baseline.
    seedVerdict(store, 'p1', 'no', 150_000);
    seedVerdict(store, 'p2', 'no', 151_000);
    seedVerdict(store, 'p3', 'no', 152_000);
    seedVerdict(store, 'p4', 'no', 153_000);
    seedVerdict(store, 'p5', 'yes', 154_000);
    seedVerdict(store, 'p6', 'yes', 155_000);
    const evaluation = service.evaluateLessons();
    expect(evaluation.regressionsFlagged).toContain(outcome.lesson.id);
    const lesson = store.getLesson(outcome.lesson.id);
    expect(lesson?.state).toBe('active'); // flagged, not auto-reverted
    expect(lesson?.regressionSuspectedAt).toBeDefined();
    const gaps = aggregateGaps({
      retrievalObservations: [], verdicts: [], sources: [],
      lessonStats: [{ lessonId: outcome.lesson.id, failureClass: lesson?.failureClass ?? '', state: 'active', regressionSuspected: true, reviewDue: false }],
    });
    expect(gaps.map((gap) => gap.kind)).toContain('lesson_regression');
  });

  test('lessons past their review date surface as review-due gaps', async () => {
    let now = 100_000;
    const { store, service } = makeService(PASS_GATE, () => now);
    const proposal = seedProposal(store);
    const outcome = await service.applyProposal(proposal.id, { actor: 'owner', reviewByDays: 1 });
    if (outcome.kind !== 'applied') throw new Error('expected applied');
    now = 100_000 + 2 * 24 * 60 * 60 * 1000;
    const evaluation = service.evaluateLessons();
    expect(evaluation.reviewDue).toContain(outcome.lesson.id);
    const gaps = aggregateGaps({
      retrievalObservations: [], verdicts: [], sources: [],
      lessonStats: [{ lessonId: outcome.lesson.id, failureClass: 'grounding.ungrounded_assertion', state: 'active', regressionSuspected: false, reviewDue: true }],
    });
    expect(gaps.map((gap) => gap.kind)).toContain('lesson_review_due');
  });

  test('catalog carries the apply events', () => {
    expect(isCatalogEvent('flywheel.proposal_applied')).toBe(true);
    expect(isCatalogEvent('flywheel.lesson_reverted')).toBe(true);
    expect(isCatalogEvent('flywheel.lesson_regression_flagged')).toBe(true);
  });
});

describe('#458 slice 2 lab gate mapping', () => {
  test('promotable passes; candidate-only blocking regresses; baseline-blocked and lab errors are inconclusive', async () => {
    const base = { blocking_case_ids: [] as string[], baseline_violations: [] as string[], inconclusive_case_ids: [] as string[], unreviewed_critical_case_ids: [] as string[], results: [] as Array<{ case_id: string; baseline_changed: boolean; human_review: string }> };
    const personas = { bullet: 'b', candidatePersona: { systemPrompt: 'c', rules: [] }, approvedPersona: { systemPrompt: 'a', rules: [] } };
    const pass = createLabLessonGate({ lab: async () => ({ ...base, status: 'promotable' as const }) });
    expect((await pass(personas)).outcome).toBe('pass');
    const regression = createLabLessonGate({ lab: async () => ({ ...base, status: 'blocked' as const, blocking_case_ids: ['x1'] }) });
    const regressionVerdict = await regression(personas);
    expect(regressionVerdict.outcome).toBe('regression');
    expect(regressionVerdict.failingCaseIds).toContain('x1');
    const baselineBlocked = createLabLessonGate({ lab: async () => ({ ...base, status: 'blocked' as const, blocking_case_ids: ['x1'], baseline_violations: ['x1'] }) });
    expect((await baselineBlocked(personas)).outcome).toBe('inconclusive');
    const broken = createLabLessonGate({ lab: async () => { throw new Error('lab down'); } });
    expect((await broken(personas)).outcome).toBe('inconclusive');
  });
});

describe('#458 slice 2 routes', () => {
  test('apply, lessons, audit and revert routes serve the owner surface', async () => {
    const { store, service } = makeService();
    const proposal = seedProposal(store);
    const app = new Hono();
    registerFlywheelRoutes(app, {
      store, brandId: 'default', settings: () => DEFAULT_FLYWHEEL_SETTINGS, apply: service,
    });

    const overview = await app.request('/api/flywheel/overview');
    const overviewBody: unknown = await overview.json();
    if (!isRecord(overviewBody)) throw new Error('overview shape');
    expect(overviewBody.applyEnabled).toBe(true);
    expect(Array.isArray(overviewBody.lessons)).toBe(true);

    const apply = await app.request(`/api/flywheel/proposals/${proposal.id}/apply`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}),
    });
    expect(apply.status).toBe(200);
    const applyBody: unknown = await apply.json();
    if (!isRecord(applyBody) || !isRecord(applyBody.lesson)) throw new Error('apply shape');
    const lessonId = applyBody.lesson.id;
    expect(typeof lessonId).toBe('string');

    const again = await app.request(`/api/flywheel/proposals/${proposal.id}/apply`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}),
    });
    expect(again.status).toBe(409);

    const audit = await app.request(`/api/flywheel/lessons/${String(lessonId)}/audit`);
    expect(audit.status).toBe(200);

    const revert = await app.request(`/api/flywheel/lessons/${String(lessonId)}/revert`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}),
    });
    expect(revert.status).toBe(200);
    const revertBody: unknown = await revert.json();
    if (!isRecord(revertBody) || !isRecord(revertBody.lesson)) throw new Error('revert shape');
    expect(revertBody.lesson.state).toBe('reverted');
  });

  test('gate-blocked apply answers 422 with the verdict; missing apply service stays 409', async () => {
    const blocked = makeService(REGRESSION_GATE);
    const proposal = seedProposal(blocked.store);
    const app = new Hono();
    registerFlywheelRoutes(app, {
      store: blocked.store, brandId: 'default', settings: () => DEFAULT_FLYWHEEL_SETTINGS, apply: blocked.service,
    });
    const apply = await app.request(`/api/flywheel/proposals/${proposal.id}/apply`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}),
    });
    expect(apply.status).toBe(422);
    const body: unknown = await apply.json();
    if (!isRecord(body)) throw new Error('shape');
    expect(body.error).toBe('gate_blocked');

    const bare = new Hono();
    registerFlywheelRoutes(bare, {
      store: blocked.store, brandId: 'default', settings: () => DEFAULT_FLYWHEEL_SETTINGS,
    });
    const disabled = await bare.request(`/api/flywheel/proposals/${proposal.id}/apply`, { method: 'POST' });
    expect(disabled.status).toBe(409);
  });

  test('apply errors carry stable codes', async () => {
    const { service } = makeService();
    await expectApplyError(service.applyProposal('missing', { actor: 'owner' }), 'not_found');
  });
});

describe('#458 slice 2 MCP tools', () => {
  test('apply and revert tools are write-tier owner actions wired to the service', async () => {
    const { store, service } = makeService();
    const proposal = seedProposal(store);
    const applyTool = learningTools.find((tool) => tool.name === 'whatsapp_apply_flywheel_proposal');
    const revertTool = learningTools.find((tool) => tool.name === 'whatsapp_revert_flywheel_lesson');
    if (!applyTool || !revertTool) throw new Error('flywheel MCP tools missing');
    expect(applyTool.readOnly).toBe(false);
    expect(revertTool.readOnly).toBe(false);
    const memoryStore = new MemoryStore({ dataDir: ':memory:' });
    const moderatorAgent = new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memoryStore);
    const ctx: McpToolContext = {
      memoryStore,
      moderatorAgent,
      whatsappClient: new WhatsAppSocketClient(),
      getDelivery: () => new SendIntentService({ memoryStore, sendText: async () => ({ messageId: 'mcp-test' }) }),
      flywheelStore: store,
      flywheelBrandId: 'default',
      flywheelApply: service,
    };
    const applied: unknown = await applyTool.handler({ proposalId: proposal.id }, ctx);
    if (!isRecord(applied) || !isRecord(applied.lesson)) throw new Error('apply tool shape');
    expect(applied.outcome).toBe('applied');
    const reverted: unknown = await revertTool.handler({ lessonId: applied.lesson.id }, ctx);
    if (!isRecord(reverted) || !isRecord(reverted.lesson)) throw new Error('revert tool shape');
    expect(reverted.lesson.state).toBe('reverted');
    const again: unknown = await applyTool.handler({ proposalId: proposal.id }, ctx);
    if (!isRecord(again)) throw new Error('shape');
    expect(again.outcome).toBe('already_applied');
  });
});
