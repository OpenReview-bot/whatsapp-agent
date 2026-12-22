import { afterAll, describe, expect, it } from 'bun:test';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { decodeAssistantSettings } from '../src/domain/assistant-settings';
import {
  CALIBRATED_GATE_CACHE_MS, CalibratedGate, resolveCalibratedThreshold, type ShadowReportReader,
} from '../src/domain/calibrated-gate';
import type { DraftOutcomeStore, ShadowCalibrationReport, ShadowCalibrationScope } from '../src/domain/draft-outcomes';
import { MemoryStore } from '../src/domain/memory-store';
import type { ChatMessage } from '../src/domain/types';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

// #297 activation (picks 1A + 2A + 3A, confidence-only): the shadow
// candidate reaches the autopilot gate only for owner-enabled intents, only
// with 50+ labelled outcomes, and only to raise the threshold.

const CHAT = '201000000003@s.whatsapp.net';
const T0 = 1_700_000_000_000;

const scope = (over: Partial<ShadowCalibrationScope>): ShadowCalibrationScope => ({
  intent: 'faq', status: 'candidate_found', decided: 120, acceptedAsIs: 110, errors: 10, minSample: 50,
  candidateThreshold: 0.85, direction: 'raise', clampedByRaiseOnlyFloor: false,
  current: { threshold: 0.75, decidedAtOrAbove: 120, errorsAtOrAbove: 10, errorRate: 0.08, errorUpperBound: 0.14, coverage: 1 },
  candidate: null, deltas: null, frontier: [], ...over,
});

const report = (intents: ShadowCalibrationScope[]): ShadowCalibrationReport => ({
  generatedAt: T0, brandId: 'default', since: 0, until: T0, mode: 'shadow', applied: false,
  targetErrorRate: 0.05, currentThreshold: 0.75, minSample: 50, global: scope({ intent: null }), intents,
  candidateIntents: intents.filter((s) => s.status === 'candidate_found').length,
});

describe('resolveCalibratedThreshold (#297)', () => {
  it('raises to a qualifying candidate and never lowers', () => {
    expect(resolveCalibratedThreshold(0.75, scope({}))).toEqual({
      threshold: 0.85, applied: true, state: 'active', candidate: 0.85, decided: 120,
    });
    expect(resolveCalibratedThreshold(0.9, scope({}))).toMatchObject({ threshold: 0.9, applied: false, state: 'clamped' });
    expect(resolveCalibratedThreshold(0.75, scope({ candidateThreshold: 0.6, direction: 'lower' })))
      .toMatchObject({ threshold: 0.75, applied: false, state: 'clamped' });
  });

  it('keeps the configured threshold below 50 outcomes or without a candidate', () => {
    expect(resolveCalibratedThreshold(0.75, scope({ decided: 49 }))).toMatchObject({ threshold: 0.75, state: 'insufficient_data' });
    expect(resolveCalibratedThreshold(0.75, scope({ status: 'no_qualifying_threshold', candidateThreshold: null })))
      .toMatchObject({ threshold: 0.75, state: 'no_qualifying_threshold' });
    expect(resolveCalibratedThreshold(0.75, undefined)).toMatchObject({ threshold: 0.75, applied: false });
  });
});

describe('CalibratedGate (#297)', () => {
  it('reads nothing for an intent the owner did not enable', () => {
    let reads = 0;
    const gate = new CalibratedGate(() => { reads += 1; return report([scope({})]); });
    const result = gate.thresholdFor({ brandId: 'default', intent: 'faq', baseThreshold: 0.75, settings: { enabledIntents: [], targetErrorRate: 0.05 } });
    expect(result).toMatchObject({ threshold: 0.75, applied: false, state: 'not_enabled' });
    expect(reads).toBe(0);
  });

  it('caches per brand, target and base, and refreshes after the window', () => {
    let now = T0;
    const seen: Array<Parameters<ShadowReportReader>[0]> = [];
    const gate = new CalibratedGate((options) => { seen.push(options); return report([scope({})]); }, () => now);
    const settings = { enabledIntents: ['faq'], targetErrorRate: 0.05 };
    gate.thresholdFor({ brandId: 'default', intent: 'faq', baseThreshold: 0.75, settings });
    gate.thresholdFor({ brandId: 'default', intent: 'faq', baseThreshold: 0.75, settings });
    expect(seen).toHaveLength(1);
    gate.thresholdFor({ brandId: 'default', intent: 'faq', baseThreshold: 0.75, settings: { ...settings, targetErrorRate: 0.1 } });
    expect(seen).toHaveLength(2);
    now += CALIBRATED_GATE_CACHE_MS + 1;
    gate.thresholdFor({ brandId: 'default', intent: 'faq', baseThreshold: 0.75, settings });
    expect(seen).toHaveLength(3);
    expect(seen[1]).toEqual({ brandId: 'default', targetErrorRate: 0.1, currentThreshold: 0.75 });
  });

  it('falls back to the configured threshold when the read fails', () => {
    const gate = new CalibratedGate(() => { throw new Error('db locked'); });
    expect(gate.thresholdFor({ brandId: 'default', intent: 'faq', baseThreshold: 0.75, settings: { enabledIntents: ['faq'], targetErrorRate: 0.05 } }))
      .toMatchObject({ threshold: 0.75, applied: false, state: 'unavailable' });
  });
});

describe('calibrated gate settings validation (#297)', () => {
  it('accepts bounded intent lists and targets, rejects the rest', () => {
    expect(decodeAssistantSettings({ persona: { calibratedGateIntents: ['general_faq'], calibratedGateTargetErrorRate: 0.05 } })).not.toBeNull();
    expect(decodeAssistantSettings({ persona: { calibratedGateIntents: ['Bad Intent'] } })).toBeNull();
    expect(decodeAssistantSettings({ persona: { calibratedGateIntents: ['a', 'a'] } })).toBeNull();
    expect(decodeAssistantSettings({ persona: { calibratedGateTargetErrorRate: 0.5 } })).toBeNull();
  });
});

const stores: MemoryStore[] = [];
afterAll(() => { for (const store of stores) store.close(); });

let seq = 0;
function seed(store: DraftOutcomeStore, intent: string, confidence: number, asIs: number, errors: number): void {
  for (let i = 0; i < asIs + errors; i++) {
    seq += 1;
    const key = `gate-seed-${seq}`;
    store.recordDecision({
      decisionKey: key, draftId: key, brandId: 'default', chatId: CHAT, inboundMessageId: `gate-in-${seq}`,
      intent, modelConfidence: confidence, gateAction: 'draft', gateReason: 'approval_required', minConfidence: 0.75,
      agentMode: 'copilot', decidedAt: T0 + seq,
    });
    store.recordOwnerOutcome({
      decisionKey: key, outcome: i < asIs ? 'accepted_as_is' : 'accepted_edited',
      editRatio: i < asIs ? 0 : 0.2, source: 'test', decidedAt: T0 + 10_000 + seq,
    });
  }
}

async function turn(enabledIntents: string[] | undefined) {
  const memory = new MemoryStore({ dbPath: ':memory:' });
  stores.push(memory);
  // Labelled history: confidence 0.8 replies were often edited; 0.97 were clean.
  seed(memory.getDraftOutcomeStore(), 'general_faq', 0.8, 50, 50);
  seed(memory.getDraftOutcomeStore(), 'general_faq', 0.97, 100, 0);
  const gemini = {
    generateContent: async () => ({
      text: JSON.stringify({ action: 'reply', intent: 'general_faq', replyText: 'أهلاً بيك', reasoning: 'r', confidence: 0.8 }),
    }),
  };
  const agent = new ModeratorAgent(llmProviderFromGeminiStub(gemini), memory, {
    brandId: 'default',
    persona: {
      language: 'ar-EG', minConfidence: 0.75,
      ...(enabledIntents ? { calibratedGateIntents: enabledIntents } : {}),
    },
    policy: {
      version: 1, defaultAction: 'human', minConfidence: 0.75,
      rules: [{ id: 'faq_rule', intent: 'general_faq', effect: 'allow', action: 'reply' }],
    },
    router: async () => ({ selectedModel: 'gemini-4-argon', tier: 'standard', confidence: 0, routerLatencyMs: 0, reason: 'test' }),
  });
  seq += 1;
  const message: ChatMessage = {
    id: `gate-msg-${seq}`, chatId: CHAT, sender: CHAT, text: 'عندكم توصيل؟', timestamp: Date.now(),
    isFromMe: false, type: 'text',
  };
  memory.addMessage(message);
  memory.setChatMode(CHAT, 'autopilot');
  return agent.processInboundMessage(message);
}

describe('moderator applies the calibrated gate only when enabled (#297)', () => {
  it('auto-sends at the configured threshold when the intent is not enabled', async () => {
    const result = await turn(undefined);
    expect(result.shouldSendImmediately).toBe(true);
    expect(result.decision.reasoning).not.toContain('Calibrated gate');
  });

  it('holds a 0.8 reply once the enabled intent calibrates to 0.85', async () => {
    const result = await turn(['general_faq']);
    expect(result.shouldSendImmediately).toBe(false);
    expect(result.decision.reasoning).toContain('Calibrated gate: general_faq needs 0.85');
  });
});
