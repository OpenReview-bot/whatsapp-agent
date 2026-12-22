import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { BrandKnowledgeStore } from '../src/agent/brand-knowledge';
import { isPersonaPatch } from '../src/domain/assistant-settings';
import { isCatalogEvent } from '../src/domain/event-catalog';
import { isRecord } from '../src/domain/sqlite-values';
import { FlywheelStore } from '../src/flywheel/flywheel-store';
import { DEFAULT_FLYWHEEL_SETTINGS } from '../src/flywheel/types';
import { registerFlywheelRoutes } from '../src/server/flywheel-routes';

describe('#458 flywheel surfaces', () => {
  test('settings parity: persona patch accepts flywheel fields and rejects out-of-range values', () => {
    expect(isPersonaPatch({ flywheelEnabled: false, flywheelSamplingRate: 0.5, flywheelMaxJudgeCallsPerDay: 50 })).toBe(true);
    expect(isPersonaPatch({ flywheelSamplingRate: 2 })).toBe(false);
    expect(isPersonaPatch({ flywheelMaxJudgeCallsPerRun: -1 })).toBe(false);
    expect(isPersonaPatch({ flywheelEnabled: 'yes' })).toBe(false);
  });

  test('catalog carries the three flywheel events', () => {
    expect(isCatalogEvent('flywheel.verdict_recorded')).toBe(true);
    expect(isCatalogEvent('flywheel.proposal_created')).toBe(true);
    expect(isCatalogEvent('flywheel.proposal_reviewed')).toBe(true);
  });

  test('retrieve is additive: bestCandidateScore + threshold ride along, evidence unchanged', async () => {
    const store = new BrandKnowledgeStore({ dbPath: ':memory:' });
    await store.ingest({ brandId: 'default', type: 'faq', locator: 'faq-1', content: 'Delivery takes two days within Cairo.', authority: 'official' });
    const observations: Array<{ evidenceCount: number }> = [];
    store.setObservationSink((observation) => observations.push(observation));
    const hit = await store.retrieve({ brandId: 'default', question: 'How long does delivery take?' });
    expect(hit.evidence.length).toBeGreaterThan(0);
    expect(hit.matchThreshold).toBe(0.65);
    expect(hit.bestCandidateScore).toBeGreaterThan(0);
    const miss = await store.retrieve({ brandId: 'default', question: 'What is the warranty on laptops?' });
    expect(miss.evidence).toHaveLength(0);
    expect(miss.bestCandidateScore).toBeGreaterThanOrEqual(0);
    expect(observations).toHaveLength(2);
  });

  test('routes: overview, review queue states, apply disabled without the apply service wired', async () => {
    const store = new FlywheelStore({ dbPath: ':memory:' });
    store.recordVerdict({
      brandId: 'default', turnId: 't1', chatId: 'c1', dimension: 'grounding', verdict: 'no',
      labels: ['ungrounded_assertion:empty'], evidenceExcerpt: 'Delivery takes 2 days.',
      failureClass: 'grounding.ungrounded_assertion', judgedAt: 1000, modelCalls: 0,
    });
    const { proposal } = store.recordProposal({
      brandId: 'default', failureClass: 'grounding.ungrounded_assertion', scope: 'agent',
      targetSurface: 'prompt', targetRef: 'prompt:current',
      bullet: 'State delivery facts only when approved excerpts support them.',
      expectedEffect: 'Fewer ungrounded assertions.', risk: 'Low.', evidenceTurnIds: ['t1'], createdAt: 1000,
    });
    const emitted: string[] = [];
    const app = new Hono();
    registerFlywheelRoutes(app, {
      store,
      brandId: 'default',
      settings: () => DEFAULT_FLYWHEEL_SETTINGS,
      emitCatalog: (emission) => emitted.push(emission.event),
    });

    const overview = await app.request('/api/flywheel/overview');
    expect(overview.status).toBe(200);
    const overviewBody: unknown = await overview.json();
    if (!isRecord(overviewBody) || !isRecord(overviewBody.verdictCounts)) throw new Error('overview body shape');
    expect(overviewBody.applyEnabled).toBe(false);
    expect(Array.isArray(overviewBody.proposals) ? overviewBody.proposals.length : -1).toBe(1);
    expect(overviewBody.verdictCounts.total).toBe(1);

    const apply = await app.request(`/api/flywheel/proposals/${proposal.id}/apply`, { method: 'POST' });
    expect(apply.status).toBe(409);
    const applyBody: unknown = await apply.json();
    if (!isRecord(applyBody)) throw new Error('apply body shape');
    expect(applyBody.error).toBe('apply_disabled');
    expect(typeof applyBody.reason === 'string' ? applyBody.reason : '').toContain('not wired');

    const review = await app.request(`/api/flywheel/proposals/${proposal.id}/review`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ state: 'reviewed' }),
    });
    expect(review.status).toBe(200);
    expect(emitted).toContain('flywheel.proposal_reviewed');

    const badReview = await app.request(`/api/flywheel/proposals/${proposal.id}/review`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ state: 'applied' }),
    });
    expect(badReview.status).toBe(400);

    const missing = await app.request('/api/flywheel/proposals/nope/review', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ state: 'rejected' }),
    });
    expect(missing.status).toBe(404);
  });
});
