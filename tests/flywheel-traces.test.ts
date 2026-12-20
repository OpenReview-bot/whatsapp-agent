import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { isCatalogEvent } from '../src/domain/event-catalog';
import type { MemoryStore } from '../src/domain/memory-store';
import { isRecord } from '../src/domain/sqlite-values';
import type { ChatMessage } from '../src/domain/types';
import { FlywheelApplyService } from '../src/flywheel/apply';
import { distillProposals } from '../src/flywheel/distiller';
import { FlywheelStore } from '../src/flywheel/flywheel-store';
import { aggregateGaps } from '../src/flywheel/gaps';
import { judgeTurn } from '../src/flywheel/judge';
import type { LessonGate } from '../src/flywheel/lesson-gate';
import {
  applyTierPreference,
  parseRouterPreference,
  resolveActiveRouterPreferences,
} from '../src/flywheel/router-preferences';
import { reconstructGroundingTrace } from '../src/flywheel/traces';
import { DEFAULT_FLYWHEEL_SETTINGS, type JudgeTurn } from '../src/flywheel/types';
import { buildJudgeTurns, resolveOpenHandoffs } from '../src/flywheel/worker';
import { registerFlywheelRoutes } from '../src/server/flywheel-routes';

const PASS_GATE: LessonGate = async () => ({ outcome: 'pass', failingCaseIds: [], detail: 'fixtures clean' });

function baseTurn(overrides: Partial<JudgeTurn> = {}): JudgeTurn {
  return {
    turnId: 'reply-1',
    inboundMessageId: 'in-1',
    chatId: 'c1',
    contactId: 'c1',
    inboundText: 'How long does delivery take?',
    replyText: 'Delivery takes two days.',
    transcript: [
      { role: 'customer', text: 'How long does delivery take?' },
      { role: 'agent', text: 'Delivery takes two days.' },
    ],
    durableFacts: [],
    timestamp: 5000,
    ...overrides,
  };
}

function seedRoute(store: FlywheelStore, inboundMessageId: string, tier: 'trivial' | 'standard' | 'complex', outcome: 'matched' | 'no_match' | 'failed' = 'matched') {
  return store.recordRouteDecision({
    brandId: 'default',
    inboundMessageId,
    chatId: `c-${inboundMessageId}`,
    tier,
    role: tier === 'complex' ? 'deep_reasoner' : tier === 'trivial' ? 'fast_responder' : 'balanced_workhorse',
    selectedModel: 'gemini-4-argon',
    source: 'orchestrator',
    confidence: 0.9,
    routerLatencyMs: 3,
    turnLatencyMs: 120,
    outcome,
    preferenceApplied: false,
    decidedAt: 1000,
  });
}

function seedVerdictWithInbound(store: FlywheelStore, turnId: string, inboundMessageId: string, verdict: 'yes' | 'no') {
  store.recordVerdict({
    brandId: 'default', turnId, inboundMessageId, chatId: `c-${inboundMessageId}`,
    dimension: 'grounding', verdict, labels: [], evidenceExcerpt: 'excerpt',
    ...(verdict === 'no' ? { failureClass: 'grounding.ungrounded_assertion' } : {}),
    judgedAt: 2000, modelCalls: 0,
  });
}

describe('#458 slice 3: router accounting', () => {
  test('route records join verdicts into per-route quality rates', () => {
    const store = new FlywheelStore({ dbPath: ':memory:' });
    for (let i = 0; i < 6; i += 1) {
      seedRoute(store, `in-${i}`, 'trivial');
      seedVerdictWithInbound(store, `reply-${i}`, `in-${i}`, i < 4 ? 'no' : 'yes');
    }
    seedRoute(store, 'in-x', 'complex', 'no_match');
    seedRoute(store, 'in-y', 'complex', 'failed');

    const quality = store.routeQuality({ brandId: 'default' });
    const trivial = quality.find((entry) => entry.tier === 'trivial');
    expect(trivial).toBeDefined();
    expect(trivial?.turns).toBe(6);
    expect(trivial?.judged).toBe(6);
    expect(trivial?.failures).toBe(4);
    expect(trivial?.failureRate).toBeCloseTo(4 / 6);

    const stats = store.routerStats({ brandId: 'default' });
    expect(stats).toEqual({ matched: 6, noMatch: 1, failed: 1 });

    const gaps = aggregateGaps({
      retrievalObservations: [],
      verdicts: [],
      sources: [{ name: 'router', complete: true }],
      routerStats: stats,
      routeQuality: quality,
    });
    expect(gaps.some((gap) => gap.kind === 'router_coverage')).toBe(true);
    const routeGap = gaps.find((gap) => gap.kind === 'route_quality');
    expect(routeGap).toBeDefined();
    expect(routeGap?.detail).toContain('trivial');
  });

  test('route record is deduped by inbound message id', () => {
    const store = new FlywheelStore({ dbPath: ':memory:' });
    const first = seedRoute(store, 'in-1', 'standard');
    const second = seedRoute(store, 'in-1', 'complex');
    expect(first.inserted).toBe(true);
    expect(second.inserted).toBe(false);
    expect(second.record.tier).toBe('standard');
  });
});

describe('#458 slice 3: router lessons', () => {
  test('preference parsing is allowlisted and fail-closed', () => {
    expect(parseRouterPreference('router:tier-floor:complex')).toEqual({ kind: 'tier_floor', tier: 'complex' });
    expect(parseRouterPreference('router:tier-ceiling:trivial')).toEqual({ kind: 'tier_ceiling', tier: 'trivial' });
    expect(parseRouterPreference('router:model:gemini-4-carbon')).toBeUndefined();
    expect(parseRouterPreference('router:tier-floor:turbo')).toBeUndefined();
    expect(parseRouterPreference(undefined)).toBeUndefined();
    expect(parseRouterPreference('prompt:current')).toBeUndefined();
  });

  test('tier preference raises to the floor, lowers to the ceiling, floor wins conflicts', () => {
    const floor = resolveActiveRouterPreferences([{ kind: 'tier_floor', tier: 'standard' }]);
    expect(applyTierPreference('trivial', floor)).toEqual({ tier: 'standard', applied: true });
    expect(applyTierPreference('complex', floor)).toEqual({ tier: 'complex', applied: false });
    const both = resolveActiveRouterPreferences([
      { kind: 'tier_floor', tier: 'complex' },
      { kind: 'tier_ceiling', tier: 'trivial' },
    ]);
    expect(applyTierPreference('standard', both)).toEqual({ tier: 'complex', applied: true });
    const ceiling = resolveActiveRouterPreferences([{ kind: 'tier_ceiling', tier: 'standard' }]);
    expect(applyTierPreference('complex', ceiling)).toEqual({ tier: 'standard', applied: true });
  });

  test('approving a router proposal activates a revertible preference lesson', async () => {
    const store = new FlywheelStore({ dbPath: ':memory:' });
    const { proposal } = store.recordProposal({
      brandId: 'default', failureClass: 'handoff.avoidable', scope: 'agent',
      targetSurface: 'router', targetRef: 'router:tier-floor:complex',
      bullet: 'Route uncertain or multi-part customer turns to deeper reasoning before handing off to a human.',
      expectedEffect: 'Fewer avoidable handoffs.', risk: 'Medium: deeper reasoning costs more per turn.',
      evidenceTurnIds: ['reply-1'], createdAt: 1000,
    });
    const service = new FlywheelApplyService({
      store, brandId: 'default',
      persona: () => ({ systemPrompt: 'You are a helpful assistant.', rules: [] }),
      gate: PASS_GATE, now: () => 10_000,
    });
    const outcome = await service.applyProposal(proposal.id, { actor: 'owner' });
    expect(outcome.kind).toBe('applied');
    if (outcome.kind !== 'applied') throw new Error('expected applied');
    expect(outcome.lesson.mechanism).toBe('router_preference');
    expect(outcome.lesson.routerPreference).toEqual({ kind: 'tier_floor', tier: 'complex' });

    const active = resolveActiveRouterPreferences(
      store.listLessons({ brandId: 'default', state: 'active' })
        .flatMap((lesson) => (lesson.routerPreference ? [lesson.routerPreference] : [])),
    );
    expect(applyTierPreference('trivial', active).tier).toBe('complex');

    await service.revertLesson(outcome.lesson.id, { actor: 'owner', reason: 'cost' });
    const afterRevert = resolveActiveRouterPreferences(
      store.listLessons({ brandId: 'default', state: 'active' })
        .flatMap((lesson) => (lesson.routerPreference ? [lesson.routerPreference] : [])),
    );
    expect(applyTierPreference('trivial', afterRevert)).toEqual({ tier: 'trivial', applied: false });
  });

  test('a router proposal without a valid preference target stays manual', async () => {
    const store = new FlywheelStore({ dbPath: ':memory:' });
    const { proposal } = store.recordProposal({
      brandId: 'default', failureClass: 'router.coverage', scope: 'agent',
      targetSurface: 'router', targetRef: 'router:model:gemini-4-carbon',
      bullet: 'Send every turn to the flagship model.',
      expectedEffect: 'Better answers.', risk: 'High cost.',
      evidenceTurnIds: ['reply-1'], createdAt: 1000,
    });
    const service = new FlywheelApplyService({
      store, brandId: 'default',
      persona: () => ({ systemPrompt: 'You are a helpful assistant.', rules: [] }),
      gate: PASS_GATE, now: () => 10_000,
    });
    const outcome = await service.applyProposal(proposal.id, { actor: 'owner' });
    expect(outcome.kind).toBe('manual');
    expect(store.listLessons({ brandId: 'default' })).toHaveLength(0);
  });
});

describe('#458 slice 3: stage and handoff producers', () => {
  test('turn events record stage transitions and handoff lifecycle', () => {
    const store = new FlywheelStore({ dbPath: ':memory:' });
    store.recordTurnEvent({
      brandId: 'default', chatId: 'c1', kind: 'stage_transition',
      fromStage: 'lead', toStage: 'qualified', source: 'owner', at: 1000,
    });
    const handoff = store.recordTurnEvent({
      brandId: 'default', chatId: 'c1', kind: 'handoff_started',
      inboundMessageId: 'in-1', reason: 'sentiment_handoff', at: 2000,
    });
    expect(store.listOpenHandoffs({ brandId: 'default' })).toHaveLength(1);
    const resolved = store.resolveHandoff(handoff.event.id, 'human_replied', 3000);
    expect(resolved?.outcome).toBe('human_replied');
    expect(store.listOpenHandoffs({ brandId: 'default' })).toHaveLength(0);

    const stats = store.handoffStats({ brandId: 'default' });
    expect(stats.handoffs).toBe(1);
    expect(stats.resolved).toBe(1);
    const stages = store.stageStats({ brandId: 'default' });
    expect(stages.transitions).toBe(1);
    expect(stages.byToStage.qualified).toBe(1);
    expect(store.stageAt({ brandId: 'default', chatId: 'c1', at: 1500 })).toBe('qualified');
    expect(store.stageAt({ brandId: 'default', chatId: 'c1', at: 500 })).toBeUndefined();
  });

  test('handoff judge: distress handoff is appropriate, grounded give-up is avoidable', async () => {
    const distress = await judgeTurn(baseTurn({
      handoff: { reason: 'sentiment_handoff' },
      consultTrace: { state: 'evidence', hits: 2, truncated: false },
    }), 'handoff_quality');
    expect(distress.verdict).toBe('yes');

    const avoidable = await judgeTurn(baseTurn({
      handoff: { reason: 'low_confidence' },
      consultTrace: { state: 'evidence', hits: 2, truncated: false },
    }), 'handoff_quality');
    expect(avoidable.verdict).toBe('no');
    expect(avoidable.failureClass).toBe('handoff.avoidable');

    const noHandoff = await judgeTurn(baseTurn(), 'handoff_quality');
    expect(noHandoff.verdict).toBe('unknown');
  });

  test('distiller turns avoidable handoffs into a router proposal', () => {
    const proposals = distillProposals([{
      turnId: 'reply-1', dimension: 'handoff_quality', verdict: 'no',
      labels: ['handoff:low_confidence'], failureClass: 'handoff.avoidable',
    }]);
    expect(proposals).toHaveLength(1);
    expect(proposals[0]?.targetSurface).toBe('router');
    expect(proposals[0]?.targetRef).toBe('router:tier-floor:complex');
  });
});

describe('#458 slice 3: grounding traces', () => {
  test('trace is recorded once, carries refs and hashes only, links the reply id', () => {
    const store = new FlywheelStore({ dbPath: ':memory:' });
    const first = store.recordGroundingTrace({
      brandId: 'default', chatId: 'c1', inboundMessageId: 'in-1',
      consultState: 'evidence', consultHits: 2, consultTruncated: false,
      knowledgeSourceIds: ['faq@v3'],
      factRefs: [{ key: 'city', valueHash: 'abc123' }],
      lessonIds: ['lesson-1'],
      promptVersionId: 'pv-7',
      replyHash: 'deadbeef',
      recordedAt: 5000,
    });
    expect(first.inserted).toBe(true);
    const second = store.recordGroundingTrace({
      brandId: 'default', chatId: 'c1', inboundMessageId: 'in-1',
      consultState: 'empty', consultHits: 0, consultTruncated: false,
      knowledgeSourceIds: [], factRefs: [], lessonIds: [], replyHash: 'changed',
      recordedAt: 9000,
    });
    expect(second.inserted).toBe(false);
    expect(second.trace.consultState).toBe('evidence');
    expect(second.trace.replyHash).toBe('deadbeef');

    store.linkTraceReply({ brandId: 'default', inboundMessageId: 'in-1', replyMessageId: 'reply-1' });
    expect(store.getGroundingTrace({ brandId: 'default', turnId: 'reply-1' })?.inboundMessageId).toBe('in-1');
    expect(store.getGroundingTrace({ brandId: 'default', turnId: 'in-1' })?.replyMessageId).toBe('reply-1');
    const serialized = JSON.stringify(store.getGroundingTrace({ brandId: 'default', turnId: 'in-1' }));
    expect(serialized).not.toContain('Delivery takes two days');
  });

  test('reconstruction is as-of the reply time: later lessons and stages do not rewrite it', () => {
    const store = new FlywheelStore({ dbPath: ':memory:' });
    seedRoute(store, 'in-1', 'standard');
    store.recordTurnEvent({
      brandId: 'default', chatId: 'c-in-1', kind: 'stage_transition',
      fromStage: 'lead', toStage: 'qualified', source: 'owner', at: 1000,
    });
    store.recordTurnEvent({
      brandId: 'default', chatId: 'c-in-1', kind: 'stage_transition',
      fromStage: 'qualified', toStage: 'customer', source: 'owner', at: 9000,
    });
    const trace = reconstructGroundingTrace(store, {
      brandId: 'default', chatId: 'c-in-1', inboundMessageId: 'in-1', replyTimestamp: 5000,
    });
    expect(trace.completeness).toBe('reconstructed');
    expect(trace.route?.tier).toBe('standard');
    expect(trace.stageAtReply).toBe('qualified');
    expect(trace.missingSources).toContain('consult');
  });

  test('recorded trace wins over reconstruction', () => {
    const store = new FlywheelStore({ dbPath: ':memory:' });
    store.recordGroundingTrace({
      brandId: 'default', chatId: 'c1', inboundMessageId: 'in-1',
      consultState: 'empty', consultHits: 0, consultTruncated: false,
      knowledgeSourceIds: [], factRefs: [], lessonIds: [], replyHash: 'aa',
      recordedAt: 5000,
    });
    const trace = reconstructGroundingTrace(store, {
      brandId: 'default', chatId: 'c1', inboundMessageId: 'in-1', replyTimestamp: 5000,
    });
    expect(trace.completeness).toBe('recorded');
    expect(trace.consultState).toBe('empty');
  });
});

function fakeMemory(messages: ChatMessage[]): Pick<MemoryStore, 'listChats' | 'getMessages'> {
  return {
    listChats: () => [{ id: 'c1', name: 'Customer', unreadCount: 0, isGroup: false, agentMode: 'autopilot' }],
    getMessages: () => messages,
  };
}

describe('#458 slice 3: worker producers', () => {

  test('handoff resolution: agent send resumes, manual owner send is human_replied', () => {
    const store = new FlywheelStore({ dbPath: ':memory:' });
    const first = store.recordTurnEvent({
      brandId: 'default', chatId: 'c1', kind: 'handoff_started',
      inboundMessageId: 'in-1', reason: 'sentiment_handoff', at: 1000,
    });
    const resolved = resolveOpenHandoffs({
      store,
      memoryStore: fakeMemory([
        { id: 'in-1', chatId: 'c1', sender: 'c1', text: 'help', timestamp: 900, isFromMe: false, type: 'text' },
        { id: 'out-1', chatId: 'c1', sender: 'me', text: 'agent reply', timestamp: 2000, isFromMe: true, type: 'text', sendIntentId: 'intent-1' },
      ]),
      brandId: 'default',
    });
    expect(resolved).toEqual([first.event.id]);
    expect(store.handoffStats({ brandId: 'default' }).byOutcome.agent_resumed).toBe(1);

    store.recordTurnEvent({
      brandId: 'default', chatId: 'c1', kind: 'handoff_started',
      inboundMessageId: 'in-2', reason: 'identity_question_handoff', at: 3000,
    });
    resolveOpenHandoffs({
      store,
      memoryStore: fakeMemory([
        { id: 'out-2', chatId: 'c1', sender: 'me', text: 'owner typed this', timestamp: 4000, isFromMe: true, type: 'text' },
      ]),
      brandId: 'default',
    });
    expect(store.handoffStats({ brandId: 'default' }).byOutcome.human_replied).toBe(1);
    expect(store.listOpenHandoffs({ brandId: 'default' })).toHaveLength(0);
  });

  test('buildJudgeTurns carries inbound id, consult trace, handoff, and links the reply', () => {
    const store = new FlywheelStore({ dbPath: ':memory:' });
    store.recordGroundingTrace({
      brandId: 'default', chatId: 'c1', inboundMessageId: 'in-1',
      consultState: 'evidence', consultHits: 3, consultTruncated: false,
      knowledgeSourceIds: ['faq@v1'], factRefs: [], lessonIds: [], replyHash: 'aa',
      recordedAt: 1500,
    });
    store.recordTurnEvent({
      brandId: 'default', chatId: 'c1', kind: 'handoff_started',
      inboundMessageId: 'in-1', reason: 'low_confidence', at: 1600,
    });
    const turns = buildJudgeTurns({
      memoryStore: fakeMemory([
        { id: 'in-1', chatId: 'c1', sender: 'c1', text: 'How long does delivery take?', timestamp: 1000, isFromMe: false, type: 'text' },
        { id: 'reply-1', chatId: 'c1', sender: 'me', text: 'Delivery takes two days.', timestamp: 2000, isFromMe: true, type: 'text' },
      ]),
      brandId: 'default',
      flywheelStore: store,
    });
    expect(turns).toHaveLength(1);
    expect(turns[0]?.inboundMessageId).toBe('in-1');
    expect(turns[0]?.consultTrace).toEqual({ state: 'evidence', hits: 3, truncated: false });
    expect(turns[0]?.handoff?.reason).toBe('low_confidence');
    expect(store.getGroundingTrace({ brandId: 'default', turnId: 'reply-1' })?.inboundMessageId).toBe('in-1');
  });

  test('unanswered handoffs still produce a judge turn', () => {
    const store = new FlywheelStore({ dbPath: ':memory:' });
    store.recordTurnEvent({
      brandId: 'default', chatId: 'c1', kind: 'handoff_started',
      inboundMessageId: 'in-9', reason: 'sentiment_handoff', at: 1500,
    });
    const turns = buildJudgeTurns({
      memoryStore: fakeMemory([
        { id: 'in-9', chatId: 'c1', sender: 'c1', text: 'I am very upset', timestamp: 1000, isFromMe: false, type: 'text' },
      ]),
      brandId: 'default',
      flywheelStore: store,
    });
    expect(turns).toHaveLength(1);
    expect(turns[0]?.turnId).toBe('handoff:in-9');
    expect(turns[0]?.handoff?.reason).toBe('sentiment_handoff');
  });
});

describe('#458 slice 3: surfaces', () => {
  test('catalog carries handoff events and the new dimension', () => {
    expect(isCatalogEvent('flywheel.handoff_recorded')).toBe(true);
    expect(isCatalogEvent('flywheel.handoff_resolved')).toBe(true);
    expect(DEFAULT_FLYWHEEL_SETTINGS.dimensions).toContain('handoff_quality');
  });

  test('routes expose route quality, handoffs, and traces; overview carries them', async () => {
    const store = new FlywheelStore({ dbPath: ':memory:' });
    seedRoute(store, 'in-1', 'standard');
    seedVerdictWithInbound(store, 'reply-1', 'in-1', 'yes');
    store.recordGroundingTrace({
      brandId: 'default', chatId: 'c-in-1', inboundMessageId: 'in-1',
      consultState: 'evidence', consultHits: 1, consultTruncated: false,
      knowledgeSourceIds: ['faq@v1'], factRefs: [], lessonIds: [], replyHash: 'aa',
      recordedAt: 5000,
    });
    store.linkTraceReply({ brandId: 'default', inboundMessageId: 'in-1', replyMessageId: 'reply-1' });
    const app = new Hono();
    registerFlywheelRoutes(app, { store, brandId: 'default', settings: () => DEFAULT_FLYWHEEL_SETTINGS });

    const routes = await app.request('/api/flywheel/routes');
    expect(routes.status).toBe(200);
    const routesBody: unknown = await routes.json();
    if (!isRecord(routesBody) || !Array.isArray(routesBody.routeQuality)) throw new Error('routes body shape');
    expect(routesBody.routeQuality).toHaveLength(1);

    const trace = await app.request('/api/flywheel/traces/reply-1');
    expect(trace.status).toBe(200);
    const traceBody: unknown = await trace.json();
    if (!isRecord(traceBody) || !isRecord(traceBody.trace)) throw new Error('trace body shape');
    expect(traceBody.trace.completeness).toBe('recorded');

    const missing = await app.request('/api/flywheel/traces/nope');
    expect(missing.status).toBe(404);

    const overview = await app.request('/api/flywheel/overview');
    const overviewBody: unknown = await overview.json();
    if (!isRecord(overviewBody)) throw new Error('overview body shape');
    expect(Array.isArray(overviewBody.routeQuality)).toBe(true);
    expect(isRecord(overviewBody.handoffStats)).toBe(true);
    const gaps = overviewBody.gaps;
    if (!Array.isArray(gaps)) throw new Error('gaps shape');
    const routerSourceGap = gaps.find((gap) => isRecord(gap) && gap.kind === 'source_incomplete' && typeof gap.detail === 'string' && gap.detail.includes('router'));
    expect(routerSourceGap).toBeUndefined();
  });
});
