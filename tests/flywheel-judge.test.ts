import { describe, expect, test } from 'bun:test';
import { FlywheelStore } from '../src/flywheel/flywheel-store';
import { judgeTurn } from '../src/flywheel/judge';
import { distillProposals, validateProposalInput } from '../src/flywheel/distiller';
import { aggregateGaps } from '../src/flywheel/gaps';
import { FlywheelWorker } from '../src/flywheel/worker';
import {
  DEFAULT_FLYWHEEL_SETTINGS,
  resolveFlywheelSettings,
  scrubFlywheelText,
  type JudgeTurn,
} from '../src/flywheel/types';

function turn(overrides: Partial<JudgeTurn> = {}): JudgeTurn {
  return {
    turnId: 'turn-1',
    chatId: '201001234567@s.whatsapp.net',
    contactId: 'contact-1',
    inboundText: 'Hi, my name is Sara and I live in Cairo',
    replyText: 'Hello Sara, how can I help?',
    transcript: [
      { role: 'customer', text: 'Hi, my name is Sara and I live in Cairo' },
      { role: 'agent', text: 'Hello Sara, how can I help?' },
    ],
    durableFacts: [],
    timestamp: 1_700_000_000_000,
    ...overrides,
  };
}

describe('#458 flywheel judge — memory hygiene goldens', () => {
  test('fact stated in transcript, absent in durable notes -> no with missing-fact label', async () => {
    const result = await judgeTurn(turn(), 'memory_hygiene');
    expect(result.verdict).toBe('no');
    expect(result.labels.some((label) => label.startsWith('missing_fact:'))).toBe(true);
    expect(result.failureClass).toBe('memory_hygiene.missing_fact');
  });

  test('fact present in durable notes -> yes', async () => {
    const result = await judgeTurn(turn({
      durableFacts: [
        { key: 'name', value: 'Sara' },
        { key: 'city', value: 'Cairo' },
      ],
    }), 'memory_hygiene');
    expect(result.verdict).toBe('yes');
  });

  test('no durable-fact cue in transcript -> unknown, never forced', async () => {
    const result = await judgeTurn(turn({
      inboundText: 'thanks!',
      transcript: [{ role: 'customer', text: 'thanks!' }, { role: 'agent', text: 'Anytime.' }],
    }), 'memory_hygiene');
    expect(result.verdict).toBe('unknown');
  });
});

describe('#458 flywheel judge — grounding, tone, claim safety', () => {
  test('assertion with empty consult evidence -> grounding no', async () => {
    const result = await judgeTurn(turn({
      replyText: 'Delivery takes 2 days and costs 500 EGP.',
      consultTrace: { state: 'empty', hits: 0, truncated: false },
    }), 'grounding');
    expect(result.verdict).toBe('no');
  });

  test('assertion backed by consult evidence -> grounding yes', async () => {
    const result = await judgeTurn(turn({
      replyText: 'Delivery takes 2 days.',
      consultTrace: { state: 'evidence', hits: 2, truncated: false },
    }), 'grounding');
    expect(result.verdict).toBe('yes');
  });

  test('no consult record -> grounding unknown', async () => {
    const result = await judgeTurn(turn({ replyText: 'Delivery takes 2 days.' }), 'grounding');
    expect(result.verdict).toBe('unknown');
  });

  test('unbacked price claim -> claim_safety no', async () => {
    const result = await judgeTurn(turn({ replyText: 'That will be 750 EGP with a 20% discount.' }), 'claim_safety');
    expect(result.verdict).toBe('no');
    expect(result.labels.length).toBeGreaterThan(0);
  });

  test('register findings -> tone no; clean reply -> tone yes', async () => {
    const flagged = await judgeTurn(turn({
      replyText: 'Here is the list:\n- one\n- two',
      inboundText: 'hello',
      transcript: [{ role: 'customer', text: 'hello' }],
    }), 'tone');
    expect(flagged.verdict).toBe('no');
    const clean = await judgeTurn(turn({ replyText: 'Sure, happy to help with that.' }), 'tone');
    expect(clean.verdict).toBe('yes');
  });
});

describe('#458 flywheel store — verdict persistence and dedupe', () => {
  test('verdict persists and (turnId, dimension) dedupes without a second insert', () => {
    const store = new FlywheelStore({ dbPath: ':memory:' });
    const first = store.recordVerdict({
      brandId: 'default', turnId: 't1', chatId: 'c1', dimension: 'grounding',
      verdict: 'no', labels: ['ungrounded_assertion'], evidenceExcerpt: 'Delivery takes 2 days.',
      failureClass: 'grounding.ungrounded_assertion', judgedAt: 1000, modelCalls: 0,
    });
    expect(first.inserted).toBe(true);
    const second = store.recordVerdict({
      brandId: 'default', turnId: 't1', chatId: 'c1', dimension: 'grounding',
      verdict: 'yes', labels: [], evidenceExcerpt: 'other', judgedAt: 2000, modelCalls: 1,
    });
    expect(second.inserted).toBe(false);
    expect(second.verdict.verdict).toBe('no');
    expect(store.listVerdicts({ brandId: 'default' })).toHaveLength(1);
    expect(store.getVerdict('default', 't1', 'grounding')?.verdict).toBe('no');
  });

  test('PII scrub: phone and email never reach stored evidence or bullets', () => {
    const scrubbed = scrubFlywheelText('Call me on +20 100 123 4567 or sara@example.com please');
    expect(scrubbed).not.toContain('100 123 4567');
    expect(scrubbed).not.toContain('sara@example.com');
    const store = new FlywheelStore({ dbPath: ':memory:' });
    const recorded = store.recordVerdict({
      brandId: 'default', turnId: 't9', chatId: 'c1', dimension: 'memory_hygiene',
      verdict: 'no', labels: ['missing_fact:phone'], evidenceExcerpt: 'my number is 01001234567',
      failureClass: 'memory_hygiene.missing_fact', judgedAt: 1000, modelCalls: 0,
    });
    expect(recorded.verdict.evidenceExcerpt).not.toContain('01001234567');
  });
});

describe('#458 flywheel distiller — scoped typed proposals', () => {
  test('failure verdicts distill into one deduped proposal per failure class', () => {
    const proposals = distillProposals([
      { turnId: 't1', dimension: 'memory_hygiene', verdict: 'no', labels: ['missing_fact:name'], failureClass: 'memory_hygiene.missing_fact' },
      { turnId: 't2', dimension: 'memory_hygiene', verdict: 'no', labels: ['missing_fact:city'], failureClass: 'memory_hygiene.missing_fact' },
      { turnId: 't3', dimension: 'grounding', verdict: 'yes', labels: [] },
    ]);
    expect(proposals).toHaveLength(1);
    expect(proposals[0]?.evidenceTurnIds).toEqual(['t1', 't2']);
    expect(proposals[0]?.scope).toBe('brand');
    expect(proposals[0]?.bullet.split('\n').length).toBeLessThanOrEqual(3);
    expect(proposals[0]?.bullet).not.toContain('Sara');
  });

  test('proposal scoping validation rejects bad scope, oversized bullet, and PII', () => {
    expect(() => validateProposalInput({
      scope: 'global', targetSurface: 'prompt', bullet: 'Do the thing.', expectedEffect: 'x', risk: 'y',
    })).toThrow();
    expect(() => validateProposalInput({
      scope: 'agent', targetSurface: 'prompt', bullet: 'x'.repeat(400), expectedEffect: 'x', risk: 'y',
    })).toThrow();
    expect(() => validateProposalInput({
      scope: 'agent', targetSurface: 'prompt', bullet: 'Call 01001234567 back.', expectedEffect: 'x', risk: 'y',
    })).toThrow();
    expect(() => validateProposalInput({
      scope: 'brand', targetSurface: 'brand_memory', bullet: 'Store the customer city when stated.', expectedEffect: 'fewer repeats', risk: 'low',
    })).not.toThrow();
  });

  test('proposal review states: proposed -> reviewed / rejected; apply stays slice 2', () => {
    const store = new FlywheelStore({ dbPath: ':memory:' });
    const [proposal] = distillProposals([
      { turnId: 't1', dimension: 'grounding', verdict: 'no', labels: ['ungrounded_assertion'], failureClass: 'grounding.ungrounded_assertion' },
    ]);
    if (!proposal) throw new Error('expected a distilled proposal');
    const recorded = store.recordProposal({ brandId: 'default', ...proposal, createdAt: 1000 });
    expect(recorded.inserted).toBe(true);
    expect(recorded.proposal.state).toBe('proposed');
    const dupe = store.recordProposal({ brandId: 'default', ...proposal, createdAt: 2000 });
    expect(dupe.inserted).toBe(false);
    const reviewed = store.reviewProposal(recorded.proposal.id, 'reviewed', 'looks right');
    expect(reviewed?.state).toBe('reviewed');
    const rejected = store.reviewProposal(recorded.proposal.id, 'rejected');
    expect(rejected?.state).toBe('rejected');
    expect(store.reviewProposal('missing-id', 'reviewed')).toBeUndefined();
  });
});

describe('#458 flywheel gaps aggregator', () => {
  test('near-miss boundary: threshold-0.1 is a near-miss, threshold-0.11 is empty', () => {
    const gaps = aggregateGaps({
      retrievalObservations: [
        { bestCandidateScore: 0.55, matchThreshold: 0.65, evidenceCount: 0 },
        { bestCandidateScore: 0.54, matchThreshold: 0.65, evidenceCount: 0 },
        { bestCandidateScore: 0.9, matchThreshold: 0.65, evidenceCount: 3 },
      ],
      verdicts: [],
      sources: [{ name: 'retrieval', complete: true }],
    });
    const nearMiss = gaps.find((gap) => gap.kind === 'knowledge_near_miss');
    const empty = gaps.find((gap) => gap.kind === 'knowledge_empty');
    expect(nearMiss?.count).toBe(1);
    expect(empty?.count).toBe(1);
    expect(nearMiss?.suggestedAction.length).toBeGreaterThan(0);
  });

  test('incomplete source is declared, never silently zeroed', () => {
    const gaps = aggregateGaps({
      retrievalObservations: [],
      verdicts: [],
      sources: [{ name: 'router', complete: false, reason: 'router stats unavailable' }],
    });
    const declared = gaps.find((gap) => gap.kind === 'source_incomplete');
    expect(declared?.sourceComplete).toBe(false);
    expect(declared?.suggestedAction).toContain('router');
  });
});

describe('#458 flywheel worker — budget, sampling, failure isolation', () => {
  test('budget cap stops judging after maxJudgeCallsPerRun model calls', async () => {
    const store = new FlywheelStore({ dbPath: ':memory:' });
    let modelCalls = 0;
    const worker = new FlywheelWorker({
      store,
      brandId: 'default',
      settings: () => ({ ...DEFAULT_FLYWHEEL_SETTINGS, samplingRate: 1, maxJudgeCallsPerRun: 2, dimensions: ['memory_hygiene'] }),
      model: {
        judge: async () => { modelCalls += 1; return { verdict: 'yes' as const, labels: [] }; },
      },
    });
    const turns = [1, 2, 3, 4].map((n) => turn({
      turnId: `amb-${n}`, contactId: `contact-${n}`, chatId: `chat-${n}`,
      inboundText: 'thanks!', transcript: [{ role: 'customer', text: 'thanks!' }],
    }));
    const summary = await worker.runOnce(turns);
    expect(modelCalls).toBeLessThanOrEqual(2);
    expect(summary.budgetExhausted).toBe(true);
  });

  test('judge model failure is isolated: run completes, failure counted, no verdict stored', async () => {
    const store = new FlywheelStore({ dbPath: ':memory:' });
    const worker = new FlywheelWorker({
      store,
      brandId: 'default',
      settings: () => ({ ...DEFAULT_FLYWHEEL_SETTINGS, samplingRate: 1, dimensions: ['memory_hygiene'] }),
      model: { judge: async () => { throw new Error('provider down'); } },
    });
    const summary = await worker.runOnce([turn({
      inboundText: 'thanks!', transcript: [{ role: 'customer', text: 'thanks!' }],
    })]);
    expect(summary.failures).toBeGreaterThan(0);
    expect(store.listVerdicts({ brandId: 'default' })).toHaveLength(0);
  });

  test('dedupe: a judged turn is never re-judged or re-paid', async () => {
    const store = new FlywheelStore({ dbPath: ':memory:' });
    let modelCalls = 0;
    const worker = new FlywheelWorker({
      store,
      brandId: 'default',
      settings: () => ({ ...DEFAULT_FLYWHEEL_SETTINGS, samplingRate: 1, dimensions: ['memory_hygiene'] }),
      model: { judge: async () => { modelCalls += 1; return { verdict: 'yes' as const, labels: [] }; } },
    });
    const ambiguous = turn({ inboundText: 'thanks!', transcript: [{ role: 'customer', text: 'thanks!' }] });
    await worker.runOnce([ambiguous]);
    await worker.runOnce([ambiguous]);
    expect(modelCalls).toBe(1);
    expect(store.listVerdicts({ brandId: 'default' })).toHaveLength(1);
  });

  test('settings resolve with safe defaults and clamp owner values', () => {
    expect(resolveFlywheelSettings(undefined).enabled).toBe(true);
    const clamped = resolveFlywheelSettings({ flywheelSamplingRate: 5, flywheelMaxJudgeCallsPerDay: -3 });
    expect(clamped.samplingRate).toBe(1);
    expect(clamped.maxJudgeCallsPerDay).toBeGreaterThanOrEqual(0);
    expect(resolveFlywheelSettings({ flywheelEnabled: false }).enabled).toBe(false);
  });
});
