import { describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MemoryStore } from '../src/domain/memory-store';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { GeminiClient } from '../src/ai/gemini-client';
import {
  DraftOutcomeStore,
  ensureDraftOutcomesSchema,
  evaluateShadowScope,
  wilsonLowerBound,
  wilsonUpperBound,
} from '../src/domain/draft-outcomes';
import { evaluatePermission } from '../src/domain/permission-engine';
import type { PolicyConfig } from '../src/domain/types';
import { chatsExtendedTools } from '../src/mcp/tools/chats-extended';
import { createApiServer } from '../src/server/api';
import { SSEBroadcaster } from '../src/server/sse';
import { WhatsAppSocketClient } from '../src/transport/whatsapp-socket';
import { runDoctor, type DoctorProbes } from '../src/doctor';
import { isRecord } from '../src/domain/sqlite-values';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

// #297 slice 1c: the shadow calibrator evaluates would-be calibrated thresholds
// from recorded draft outcomes without applying them. Activation (picks 1A +
// 2A + 3A) lives in src/domain/calibrated-gate.ts; these tests pin the
// evidence math and that the report itself never writes or decides.

const CHAT = '201000000001@s.whatsapp.net';
const T0 = 1_700_000_000_000;

function makeStore(): { db: Database; store: DraftOutcomeStore } {
  const db = new Database(':memory:');
  ensureDraftOutcomesSchema(db);
  return { db, store: new DraftOutcomeStore(db) };
}

let seedSeq = 0;
/** Seeds decided drafts: `asIs` accepted unchanged, `errors` edited or rejected. */
function seed(store: DraftOutcomeStore, intent: string, confidence: number, asIs: number, errors: number): void {
  for (let i = 0; i < asIs + errors; i++) {
    seedSeq += 1;
    const key = `seed-${seedSeq}`;
    store.recordDecision({
      decisionKey: key, draftId: key, brandId: 'default', chatId: CHAT,
      inboundMessageId: `in-${seedSeq}`, intent, modelConfidence: confidence,
      gateAction: 'draft', gateReason: 'approval_required', minConfidence: 0.75,
      agentMode: 'copilot', decidedAt: T0 + seedSeq,
    });
    store.recordOwnerOutcome({
      decisionKey: key,
      outcome: i < asIs ? 'accepted_as_is' : i % 2 === 0 ? 'accepted_edited' : 'rejected',
      editRatio: i < asIs ? 0 : 0.2, source: 'test', decidedAt: T0 + 10_000 + seedSeq,
    });
  }
}

describe('#297 shadow calibrator math', () => {
  it('computes the Wilson upper bound as the complement of the lower bound', () => {
    expect(wilsonUpperBound(0, 0)).toBe(1);
    expect(wilsonUpperBound(0, 100)).toBeCloseTo(1 - wilsonLowerBound(100, 100), 10);
    expect(wilsonUpperBound(11, 100)).toBeCloseTo(1 - wilsonLowerBound(89, 100), 10);
    // Zero errors still carry uncertainty: 60 clean rows cannot prove a 5% bound.
    expect(wilsonUpperBound(0, 60)).toBeGreaterThan(0.05);
    expect(wilsonUpperBound(0, 80)).toBeLessThan(0.05);
  });

  it('picks the lowest candidate whose Wilson error bound meets the target', () => {
    const { db, store } = makeStore();
    seed(store, 'faq', 0.75, 20, 10);
    seed(store, 'faq', 0.9, 80, 0);
    const report = store.shadowCalibration({ now: T0 + 100_000 });
    expect(report.mode).toBe('shadow');
    expect(report.applied).toBe(false);
    expect(report.targetErrorRate).toBe(0.05);
    expect(report.currentThreshold).toBe(0.75);
    const faq = report.intents.find((s) => s.intent === 'faq');
    expect(faq?.status).toBe('candidate_found');
    expect(faq?.candidateThreshold).toBe(0.8);
    expect(faq?.direction).toBe('raise');
    expect(faq?.clampedByRaiseOnlyFloor).toBe(false);
    // Current 0.75 would have auto-sent all 110 decided drafts, 10 of them errors.
    expect(faq?.current.decidedAtOrAbove).toBe(110);
    expect(faq?.current.errorsAtOrAbove).toBe(10);
    expect(faq?.current.coverage).toBeCloseTo(1, 5);
    // Candidate 0.8 keeps the 80 clean drafts: coverage falls, error falls to 0.
    expect(faq?.candidate?.decidedAtOrAbove).toBe(80);
    expect(faq?.candidate?.errorsAtOrAbove).toBe(0);
    expect(faq?.candidate?.errorUpperBound).toBeLessThanOrEqual(0.05);
    expect(faq?.deltas?.coverageDelta).toBeCloseTo(80 / 110 - 1, 5);
    expect(faq?.deltas?.errorRateDelta).toBeCloseTo(-10 / 110, 5);
    // The frontier explains the pick: 0.75 fails the bound, 0.8 qualifies.
    const at75 = faq?.frontier.find((f) => f.threshold === 0.75);
    expect(at75?.meetsSample).toBe(true);
    expect(at75?.meetsTarget).toBe(false);
    expect(at75?.qualifies).toBe(false);
    expect(faq?.frontier.find((f) => f.threshold === 0.8)?.qualifies).toBe(true);
    // One intent, so the global scope mirrors it.
    expect(report.global.candidateThreshold).toBe(0.8);
    expect(report.candidateIntents).toBe(1);
    db.close();
  });

  it('reports insufficient data below the 50-outcome minimum, never a candidate', () => {
    const { db, store } = makeStore();
    seed(store, 'faq', 0.95, 49, 0);
    const report = store.shadowCalibration({ now: T0 + 100_000 });
    const faq = report.intents.find((s) => s.intent === 'faq');
    expect(faq?.status).toBe('insufficient_data');
    expect(faq?.decided).toBe(49);
    expect(faq?.candidateThreshold).toBeNull();
    expect(faq?.candidate).toBeNull();
    expect(faq?.deltas).toBeNull();
    expect(faq?.frontier.every((f) => !f.meetsSample)).toBe(true);
    expect(report.global.status).toBe('insufficient_data');
    expect(report.candidateIntents).toBe(0);
    db.close();

    const empty = makeStore();
    const emptyReport = empty.store.shadowCalibration({ now: T0 });
    expect(emptyReport.global.status).toBe('insufficient_data');
    expect(emptyReport.global.decided).toBe(0);
    expect(emptyReport.global.current.coverage).toBeNull();
    expect(emptyReport.global.current.errorRate).toBeNull();
    expect(emptyReport.intents).toEqual([]);
    empty.db.close();
  });

  it('reports no qualifying threshold when errors persist at every candidate', () => {
    const { db, store } = makeStore();
    seed(store, 'faq', 0.9, 170, 30);
    const report = store.shadowCalibration({ now: T0 + 100_000 });
    const faq = report.intents.find((s) => s.intent === 'faq');
    expect(faq?.status).toBe('no_qualifying_threshold');
    expect(faq?.candidateThreshold).toBeNull();
    const at90 = faq?.frontier.find((f) => f.threshold === 0.9);
    expect(at90?.sample).toBe(200);
    expect(at90?.meetsSample).toBe(true);
    expect(at90?.meetsTarget).toBe(false);
    db.close();
  });

  it('guards each candidate with its own sample, not just the scope total', () => {
    const { db, store } = makeStore();
    // 60 decided overall, but only 5 sit above 0.75 — the clean tail is too
    // thin to prove anything, and the dirty bulk fails the bound.
    seed(store, 'faq', 0.7, 30, 25);
    seed(store, 'faq', 0.95, 5, 0);
    const report = store.shadowCalibration({ now: T0 + 100_000 });
    const faq = report.intents.find((s) => s.intent === 'faq');
    expect(faq?.decided).toBe(60);
    expect(faq?.status).toBe('no_qualifying_threshold');
    expect(faq?.frontier.find((f) => f.threshold === 0.95)?.meetsSample).toBe(false);
    expect(faq?.frontier.find((f) => f.threshold === 0.7)?.meetsTarget).toBe(false);
    db.close();
  });

  it('moves the candidate with the target error rate', () => {
    const { db, store } = makeStore();
    seed(store, 'faq', 0.85, 92, 8);
    const strict = store.shadowCalibration({ now: T0 + 100_000, targetErrorRate: 0.05 });
    expect(strict.intents[0]?.status).toBe('no_qualifying_threshold');
    const loose = store.shadowCalibration({ now: T0 + 100_000, targetErrorRate: 0.2 });
    expect(loose.intents[0]?.status).toBe('candidate_found');
    // Every candidate at or below 0.85 sees the same 100-row sample; the
    // lowest qualifying candidate wins, so the pick lands on 0.5.
    expect(loose.intents[0]?.candidateThreshold).toBe(0.5);
    db.close();
  });

  it('flags a candidate below the current threshold as clamped by the raise-only floor', () => {
    const { db, store } = makeStore();
    seed(store, 'faq', 0.6, 100, 0);
    const report = store.shadowCalibration({ now: T0 + 100_000, currentThreshold: 0.75 });
    const faq = report.intents[0];
    expect(faq?.candidateThreshold).toBe(0.5);
    expect(faq?.direction).toBe('lower');
    expect(faq?.clampedByRaiseOnlyFloor).toBe(true);
    // At the current 0.75 nothing would have auto-sent; the shadow candidate
    // projects full coverage — evidence only, the floor would clamp it.
    expect(faq?.current.decidedAtOrAbove).toBe(0);
    expect(faq?.deltas?.coverageDelta).toBeCloseTo(1, 5);
    db.close();
  });

  it('keeps per-intent verdicts independent of the pooled global scope', () => {
    const { db, store } = makeStore();
    seed(store, 'faq', 0.9, 80, 0);
    seed(store, 'complaint', 0.9, 20, 0);
    const report = store.shadowCalibration({ now: T0 + 100_000 });
    expect(report.intents.find((s) => s.intent === 'faq')?.status).toBe('candidate_found');
    expect(report.intents.find((s) => s.intent === 'complaint')?.status).toBe('insufficient_data');
    expect(report.global.status).toBe('candidate_found');
    expect(report.candidateIntents).toBe(1);
    db.close();
  });

  it('picks a threshold whose held-out error stays at or under the target', () => {
    // Deterministic synthetic ground truth: acceptance rises with confidence.
    let state = 42;
    const rand = (): number => {
      state = (state * 1103515245 + 12345) % 2147483648;
      return state / 2147483648;
    };
    const acceptance: Record<string, number> = { '0.6': 0.5, '0.7': 0.7, '0.8': 0.9, '0.9': 0.98, '0.95': 1 };
    const confidences = [0.6, 0.7, 0.8, 0.9, 0.95];
    const train: Array<{ confidence: number; acceptedAsIs: boolean }> = [];
    const heldOut: Array<{ confidence: number; acceptedAsIs: boolean }> = [];
    for (let i = 0; i < 600; i++) {
      const confidence = confidences[i % confidences.length] ?? 0.6;
      const acceptedAsIs = rand() < (acceptance[String(confidence)] ?? 0);
      (i % 2 === 0 ? train : heldOut).push({ confidence, acceptedAsIs });
    }
    const scope = evaluateShadowScope(train, { targetErrorRate: 0.05, currentThreshold: 0.75 });
    expect(scope.status).toBe('candidate_found');
    // 0.85 and 0.9 see the same train rows (0.9/0.95 confidences); the
    // lowest qualifying candidate wins.
    expect(scope.candidateThreshold).toBe(0.85);
    const above = heldOut.filter((r) => r.confidence >= (scope.candidateThreshold ?? 1));
    const heldOutError = above.filter((r) => !r.acceptedAsIs).length / above.length;
    expect(heldOutError).toBeLessThanOrEqual(0.05);
  });
});

describe('#297 shadow calibrator never applies', () => {
  const policy: PolicyConfig = {
    version: 1,
    defaultAction: 'human',
    minConfidence: 0.75,
    rules: [{ id: 'faq_rule', intent: 'faq', effect: 'allow', action: 'reply' }],
  };

  it('leaves gate decisions and stored rows untouched', () => {
    const { db, store } = makeStore();
    seed(store, 'faq', 0.8, 50, 50);
    seed(store, 'faq', 0.97, 100, 0);
    const before = evaluatePermission(policy, { intent: 'faq', confidence: 0.8 });
    expect(before.allowed).toBe(true);
    expect(before.action).toBe('reply');

    const rowsBefore = db.query('SELECT COUNT(*) AS c FROM draft_outcomes').get();
    const report = store.shadowCalibration({ now: T0 + 100_000 });
    // The shadow candidate sits above the live threshold…
    expect(report.intents[0]?.candidateThreshold).toBe(0.85);
    expect(report.applied).toBe(false);
    // …but the gate still decides by the configured 0.75, byte for byte.
    const after = evaluatePermission(policy, { intent: 'faq', confidence: 0.8 });
    expect(after).toEqual(before);
    expect(db.query('SELECT COUNT(*) AS c FROM draft_outcomes').get()).toEqual(rowsBefore);
    // Recomputing is a pure read: identical report, still no writes.
    expect(store.shadowCalibration({ now: T0 + 100_000 })).toEqual(report);
    expect(db.query('SELECT COUNT(*) AS c FROM draft_outcomes').get()).toEqual(rowsBefore);
    db.close();
  });

  it('reaches the gate only through the raise-only calibrated gate (#297 activation)', () => {
    const root = join(import.meta.dir, '..');
    const symbols = ['shadowCalibration', 'ShadowCalibration', 'evaluateShadowScope', 'wilsonUpperBound'];
    for (const file of ['src/domain/permission-engine.ts', 'src/domain/assistant-settings.ts']) {
      const source = readFileSync(join(root, file), 'utf8');
      for (const symbol of [...symbols, 'getDraftShadowCalibration']) expect(source.includes(symbol)).toBe(false);
    }
    // The moderator reads shadow output in exactly one place: the
    // CalibratedGate constructor, which applies it raise-only and only for
    // owner-enabled intents (tests/calibrated-gate.test.ts).
    // #270: the moderator spans moderator-agent.ts and its layer modules.
    const moderator = readdirSync(join(root, 'src/ai'))
      .filter((name) => /^moderator-agent(-[a-z]+)?\.ts$/.test(name))
      .toSorted()
      .map((name) => readFileSync(join(root, 'src/ai', name), 'utf8'))
      .join('\n');
    expect(moderator.split('getDraftShadowCalibration').length - 1).toBe(1);
    const rest = moderator.replace('getDraftShadowCalibration', '');
    for (const symbol of symbols) expect(rest.includes(symbol)).toBe(false);
    expect(moderator).toContain('new CalibratedGate((options) => this.memoryStore.getDraftShadowCalibration(options))');
    // And the shadow computation itself never reaches back into the gate:
    // no import of the gate module and no call into it (prose mentions of
    // the gate in comments are documentation, not a code path).
    const outcomes = readFileSync(join(root, 'src/domain/draft-outcomes.ts'), 'utf8');
    expect(outcomes.includes("from './permission-engine'")).toBe(false);
    expect(outcomes.includes('evaluatePermission(')).toBe(false);
  });
});

describe('#297 shadow calibrator surfaces', () => {
  it('summarizes shadow candidates for status and doctor', () => {
    const { db, store } = makeStore();
    seed(store, 'faq', 0.75, 20, 10);
    seed(store, 'faq', 0.9, 80, 0);
    const summary = store.summary();
    expect(summary.shadowCandidateIntents).toBe(1);
    expect(summary.shadowGlobalCandidate).toBe(0.8);
    expect(summary.shadowTargetErrorRate).toBe(0.05);
    db.close();
  });

  it('serves the shadow report over the API with validated params', async () => {
    const store = new MemoryStore({ dataDir: ':memory:' });
    const outcomes = store.getDraftOutcomeStore();
    seed(outcomes, 'faq', 0.9, 80, 0);
    const whatsappClient = new WhatsAppSocketClient();
    whatsappClient.getState = () => ({ state: 'connected', updatedAt: Date.now() });
    const app = createApiServer({
      memoryStore: store,
      moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), store, {}),
      sse: new SSEBroadcaster(),
      whatsappClient,
    });
    const res = await app.request('/api/drafts/calibration/shadow');
    expect(res.status).toBe(200);
    const body: unknown = await res.json();
    expect(isRecord(body)).toBe(true);
    if (isRecord(body)) {
      expect(body.mode).toBe('shadow');
      expect(body.applied).toBe(false);
      expect(body.candidateIntents).toBe(1);
      const global = body.global;
      expect(isRecord(global) && global.candidateThreshold).toBe(0.5);
    }
    const echoed = await app.request('/api/drafts/calibration/shadow?targetErrorRate=0.1&currentThreshold=0.8');
    const echoedBody: unknown = await echoed.json();
    expect(isRecord(echoedBody) && echoedBody.targetErrorRate).toBe(0.1);
    expect(isRecord(echoedBody) && echoedBody.currentThreshold).toBe(0.8);
    for (const bad of ['targetErrorRate=0', 'targetErrorRate=0.9', 'targetErrorRate=abc', 'currentThreshold=2', 'since=abc']) {
      const rejected = await app.request(`/api/drafts/calibration/shadow?${bad}`);
      expect(rejected.status).toBe(400);
    }
    store.close();
  });

  it('exposes the shadow report as a read-only MCP tool', async () => {
    const tool = chatsExtendedTools.find((t) => t.name === 'whatsapp_get_shadow_calibration');
    if (!tool) throw new Error('shadow calibration MCP tool missing');
    expect(tool.readOnly).toBe(true);
    const store = new MemoryStore({ dataDir: ':memory:' });
    seed(store.getDraftOutcomeStore(), 'faq', 0.9, 80, 0);
    const ctx = {
      memoryStore: store,
      whatsappClient: { getState: () => ({ state: 'connected' as const, updatedAt: Date.now() }) },
      moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), store, {}),
      getDelivery: () => { throw new Error('delivery unused in this test'); },
    };
    const result = await tool.handler({}, ctx);
    expect(isRecord(result) && result.applied).toBe(false);
    expect(isRecord(result) && result.candidateIntents).toBe(1);
    let rejection = '';
    try {
      await tool.handler({ targetErrorRate: 2 }, ctx);
    } catch (err) {
      rejection = err instanceof Error ? err.message : String(err);
    }
    expect(rejection).toContain('targetErrorRate');
    store.close();
  });

  it('adds a shadow line to the doctor draft-outcomes check', async () => {
    const probes: DoctorProbes = {
      bunVersion: '1.4.4',
      env: {},
      openStorage: () => 0,
      uiBuilt: () => true,
      gcloudAuthenticated: async () => false,
      sessionPaired: () => false,
      draftOutcomes: () => ({
        decisions: 110, decided: 110, pending: 0, acceptanceRate: 0.9,
        calibrationReadyIntents: 1, shadowCandidateIntents: 1,
        shadowGlobalCandidate: 0.8, shadowTargetErrorRate: 0.05,
      }),
    };
    const report = await runDoctor(probes);
    const check = report.checks.find((c) => c.id === 'draft-outcomes');
    expect(check?.detail).toContain('Shadow calibration');
    expect(check?.detail).toContain('0.80');
    expect(check?.detail).toContain('gate unchanged');
  });
});
