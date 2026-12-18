import { afterEach, describe, expect, it } from 'bun:test';
import { getAgentContext, requireAgentContext, runWithAgentContext } from '../src/agent/agent-context';
import {
  ActionPipeline,
  StatefulCheckpointStore,
  type MetadataChangeLogEvent
} from '../src/agent/mcl-pipeline';
import { ReflectionWorker } from '../src/agent/reflection-worker';
import { buildEntityUrn, parseEntityUrn } from '../src/domain/aspect-memory';
import { DualMemoryManager } from '../src/domain/learning-memory';
import { ReflectionEngine } from '../src/ai/reflection-engine';
import { GeminiClient } from '../src/ai/gemini-client';
import { MemoryStore } from '../src/domain/memory-store';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

describe('DataHub-inspired AgentExecutionContext', () => {
  it('propagates context across async boundaries and fails closed outside scope', async () => {
    expect(getAgentContext()).toBeUndefined();
    expect(() => requireAgentContext()).toThrow();

    const observed = await runWithAgentContext(
      { brandId: 'brand-a', chatId: '123@s.whatsapp.net', actorId: 'sales-bot', actorKind: 'agent' },
      async () => {
        await Promise.resolve();
        return requireAgentContext();
      }
    );

    expect(observed.brandId).toBe('brand-a');
    expect(observed.actorId).toBe('sales-bot');
    expect(observed.actorKind).toBe('agent');
    expect(observed.runId.length).toBeGreaterThan(8);
    expect(getAgentContext()).toBeUndefined();
  });
});

describe('DataHub-inspired AspectMemoryStore & MCL Pipeline', () => {
  const stores: MemoryStore[] = [];

  afterEach(() => {
    while (stores.length > 0) {
      stores.pop()?.close();
    }
  });

  function createStore(): MemoryStore {
    const store = new MemoryStore({ dataDir: ':memory:', brandId: 'brand-1' });
    stores.push(store);
    return store;
  }

  it('validates entity URNs and rejects malformed inputs', () => {
    const urn = buildEntityUrn('contact', 'brand-1', '201001234567@s.whatsapp.net');
    expect(urn).toBe('urn:wa:contact:brand-1:201001234567@s.whatsapp.net');
    expect(parseEntityUrn(urn)).toEqual({
      entityType: 'contact',
      brandId: 'brand-1',
      entityId: '201001234567@s.whatsapp.net'
    });
    expect(() => buildEntityUrn('contact', 'bad:brand', '123')).toThrow();
    expect(() => parseEntityUrn('urn:other:contact:b:1')).toThrow();
  });

  it('maintains version=0 latest, immutable history, idempotent NOOPs, and time-travel rollback', async () => {
    const store = createStore();
    const aspects = store.getAspectMemoryStore();
    const urn = buildEntityUrn('contact', 'brand-1', 'user-1@s.whatsapp.net');

    const first = await runWithAgentContext(
      { brandId: 'brand-1', actorId: 'extractor', actorKind: 'agent', sourceMessageId: 'msg-1' },
      () =>
        aspects.proposeChange({
          urn,
          aspectName: 'preferences',
          changeType: 'UPSERT',
          payload: { tone: 'formal', language: 'ar-eg' }
        })
    );
    expect(first.status).toBe('APPLIED');
    expect(first.record?.version).toBe(0);
    expect(first.record?.sourceMessageId).toBe('msg-1');

    // Key-order-invariant idempotent NOOP
    const noop = await aspects.proposeChange({
      urn,
      aspectName: 'preferences',
      changeType: 'UPSERT',
      payload: { language: 'ar-eg', tone: 'formal' }
    });
    expect(noop.status).toBe('NOOP');

    // Patch updates version=0 and archives previous version
    const patched = await aspects.proposeChange({
      urn,
      aspectName: 'preferences',
      changeType: 'PATCH',
      payload: { channel: 'voice_note' }
    });
    expect(patched.status).toBe('APPLIED');
    expect(patched.record?.payload).toEqual({
      tone: 'formal',
      language: 'ar-eg',
      channel: 'voice_note'
    });

    const history = aspects.listAspectHistory(urn, 'preferences');
    expect(history.map((h) => h.version)).toEqual([0, 1]);
    expect(history[1]?.payload).toEqual({ tone: 'formal', language: 'ar-eg' });

    // Time-travel rollback to version 1
    const rolledBack = await aspects.rollbackAspect(urn, 'preferences', 1);
    expect(rolledBack.status).toBe('APPLIED');
    expect(aspects.getAspect(urn, 'preferences')?.payload).toEqual({
      tone: 'formal',
      language: 'ar-eg'
    });
  });

  it('enforces human-lock ownership guard and fail-closed credential rejection', async () => {
    const store = createStore();
    const aspects = store.getAspectMemoryStore();
    const urn = buildEntityUrn('contact', 'brand-1', 'vip-1@s.whatsapp.net');

    const secretToken = ['sk', 'live', '1234567890abcdefghijklmnop'].join('-');
    const rejectedSecret = await aspects.proposeChange({
      urn,
      aspectName: 'profile',
      changeType: 'UPSERT',
      payload: { note: `key=${secretToken}` }
    });
    expect(rejectedSecret.status).toBe('REJECTED_CREDENTIAL');
    expect(aspects.getAspect(urn, 'profile')).toBeUndefined();

    const humanWrite = await aspects.proposeChange({
      urn,
      aspectName: 'stage',
      changeType: 'UPSERT',
      payload: { stage: 'vip_negotiation' },
      audit: { actorId: 'owner-1', actorKind: 'human' }
    });
    expect(humanWrite.status).toBe('APPLIED');
    expect(humanWrite.record?.lockedByHuman).toBe(true);

    const agentOverwrite = await aspects.proposeChange({
      urn,
      aspectName: 'stage',
      changeType: 'UPSERT',
      payload: { stage: 'closed_lost' },
      audit: { actorId: 'auto-classifier', actorKind: 'agent' }
    });
    expect(agentOverwrite.status).toBe('REJECTED_HUMAN_LOCKED');
    expect(aspects.getAspect(urn, 'stage')?.payload).toEqual({ stage: 'vip_negotiation' });
  });

  it('emits MCL events through ActionPipeline filters, transforms, retries, and DLQ replay', async () => {
    const store = createStore();
    const aspects = store.getAspectMemoryStore();
    const bus = store.getMclBus();
    const urn = buildEntityUrn('contact', 'brand-1', 'lead-9@s.whatsapp.net');

    const delivered: MetadataChangeLogEvent[] = [];
    let shouldFail = true;

    const pipeline = new ActionPipeline({
      name: 'stage-sync',
      filters: [(ev) => ev.aspectName === 'stage'],
      transforms: [
        (ev) => ({
          ...ev,
          nextPayload: { ...ev.nextPayload, enriched: true }
        })
      ],
      retryCount: 1,
      baseBackoffMs: 5,
      maxBackoffMs: 10,
      action: async (ev) => {
        if (shouldFail) throw new Error('downstream unavailable');
        delivered.push(ev);
      }
    });

    bus.registerPipeline(pipeline);

    await aspects.proposeChange({
      urn,
      aspectName: 'profile',
      changeType: 'UPSERT',
      payload: { name: 'Omar' }
    });
    expect(pipeline.getStats().filtered).toBe(1);

    await aspects.proposeChange({
      urn,
      aspectName: 'stage',
      changeType: 'UPSERT',
      payload: { stage: 'qualified' }
    });
    expect(pipeline.getStats().failed).toBe(1);
    expect(pipeline.getDeadLetters().length).toBe(1);
    expect(delivered.length).toBe(0);

    shouldFail = false;
    const replay = await pipeline.replayDlq();
    expect(replay).toEqual({ replayed: 1, succeeded: 1 });
    expect(pipeline.getDeadLetters().length).toBe(0);
    expect(delivered.length).toBe(1);
    expect(delivered[0]?.nextPayload).toEqual({ stage: 'qualified', enriched: true });
  });
});

describe('DataHub-inspired StatefulCheckpointStore & ReflectionWorker Adaptive Loop', () => {
  it('skips redundant reflection evaluations via StatefulCheckpointStore and adapts loop backoff', async () => {
    const store = new MemoryStore({ dataDir: ':memory:', brandId: 'brand-1' });
    store.addMessage({
      id: 'm1',
      chatId: 'chat-1@s.whatsapp.net',
      sender: 'customer',
      text: 'كم سعر الباقة؟',
      timestamp: Date.now() - 20_000,
      isFromMe: false,
      type: 'text'
    });

    let evalCalls = 0;
    const memoryManager = new DualMemoryManager({ brandId: 'brand-1' });
    const reflectionEngine = new ReflectionEngine(llmProviderFromGeminiStub(new GeminiClient()), memoryManager);
    reflectionEngine.evaluateThread = async () => {
      evalCalls += 1;
      return {
        summary: 'ok',
        factsAdded: 1,
        bestPracticesAdded: 0,
        rulesAdded: 0,
        localTacticsAdded: 0,
        selfCorrectionsDetected: 0
      };
    };
    const worker = new ReflectionWorker({
      memoryStore: store,
      memoryManager,
      reflectionEngine,
      idleThresholdMs: 0
    });

    const first = await worker.reflectOnThread('chat-1@s.whatsapp.net', 'test_1');
    expect(first).not.toBeNull();
    expect(evalCalls).toBe(1);

    // Same message window + same feedback count -> checkpoint skips redundant LLM call
    const second = await worker.reflectOnThread('chat-1@s.whatsapp.net', 'test_2');
    expect(second).toBeNull();
    expect(evalCalls).toBe(1);

    // Adaptive loop starts at minIntervalMs, backs off on empty sweeps, and resets on nudge
    worker.startPeriodicSweep(20, { maxIntervalMs: 80, errorRecoveryMs: 15 });
    expect(worker.getLoopDiagnostics().loopActive).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 75));
    expect(worker.getLoopDiagnostics().currentBackoffMs).toBeGreaterThanOrEqual(40);

    worker.nudgeSweep();
    expect(worker.getLoopDiagnostics().currentBackoffMs).toBe(20);

    await worker.stopPeriodicSweep();
    expect(worker.getLoopDiagnostics().loopActive).toBe(false);

    const cp = new StatefulCheckpointStore(2);
    const h1 = StatefulCheckpointStore.hashState({ a: 1 });
    expect(cp.hasChanged('p', 'k1', h1)).toBe(true);
    cp.commit('p', 'k1', h1);
    expect(cp.hasChanged('p', 'k1', h1)).toBe(false);

    store.close();
  });
});
