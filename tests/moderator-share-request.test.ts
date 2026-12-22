import { afterEach, describe, expect, it } from 'bun:test';
import type { GeminiClient } from '../src/ai/gemini-client';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { parseModeratorDecision } from '../src/ai/moderator-decision';
import { MemoryStore } from '../src/domain/memory-store';
import { SendIntentService } from '../src/domain/send-intent-service';
import type { ChatMessage, ModeratorPersona, PolicyConfig } from '../src/domain/types';
import type { BusinessLocationSource, ShareableContactCardSource } from '../src/domain/shareable-sources';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

// #622: the moderator may only send owner-configured locations/cards, chosen by
// id. Coordinates and card fields are read from settings at delivery, never
// from model output.
const stores: MemoryStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

const cairo: BusinessLocationSource = {
  id: 'cairo-main', label: 'فرع القاهرة', enabled: true,
  location: { latitude: 30.0444, longitude: 31.2357, name: 'Shop', address: 'Cairo' },
};
const giza: BusinessLocationSource = {
  id: 'giza-branch', label: 'فرع الجيزة', enabled: true,
  location: { latitude: 30.0131, longitude: 31.2089, address: 'Giza' },
};
const support: ShareableContactCardSource = {
  id: 'support-card', label: 'الدعم الفني', enabled: true,
  card: { displayName: 'Shop Support', phones: [{ phone: '+201001234567', waId: '201001234567' }] },
};

interface TurnOptions {
  persona?: Partial<ModeratorPersona>;
  policy?: PolicyConfig;
  mode?: 'autopilot' | 'copilot' | 'human';
  modelReply?: Record<string, unknown>;
}

async function turn(text: string, options: TurnOptions = {}) {
  const memory = new MemoryStore({ dbPath: ':memory:' });
  stores.push(memory);
  let modelCalls = 0;
  const gemini: Pick<GeminiClient, 'generateContent'> = {
    generateContent: async () => {
      modelCalls += 1;
      return {
        text: JSON.stringify(options.modelReply ?? {
          action: 'reply', intent: 'general_faq', replyText: 'تحت أمرك', reasoning: 'r', confidence: 0.95,
        }),
      };
    },
  };
  const agent = new ModeratorAgent(llmProviderFromGeminiStub(gemini), memory, {
    brandId: 'default',
    persona: { language: 'ar-EG', businessLocations: [cairo], shareableContactCards: [support], ...options.persona },
    policy: options.policy,
    router: async () => ({
      selectedModel: 'gemini-4-argon', tier: 'standard', confidence: 0, routerLatencyMs: 0, reason: 'test',
    }),
  });
  const chatId = '201000000622@s.whatsapp.net';
  const message: ChatMessage = {
    id: 'm-622', chatId, sender: chatId, text, timestamp: Date.now(), isFromMe: false, type: 'text',
  };
  memory.addMessage(message);
  memory.setChatMode(chatId, options.mode ?? 'autopilot');
  const result = await agent.processInboundMessage(message);
  return { ...result, modelCalls, memory, agent, chatId, message };
}

describe('#622 deterministic share-request lane', () => {
  it('sends the configured location by id with no model call', async () => {
    const result = await turn('ابعتلي اللوكيشن');
    expect(result.modelCalls).toBe(0);
    expect(result.decision.intent).toBe('share_request');
    expect(result.decision.shareSelection).toEqual({ kind: 'location', sourceId: 'cairo-main' });
    expect(result.shouldSendImmediately).toBe(true);
    expect(result.decision.replyText).toBeTruthy();
    expect(result.decision.replyText).not.toContain('30.0444');
  });

  it('sends the configured contact card by id', async () => {
    const result = await turn('ابعت رقم التواصل');
    expect(result.decision.shareSelection).toEqual({ kind: 'contact', sourceId: 'support-card' });
    expect(result.shouldSendImmediately).toBe(true);
  });

  it('answers honestly when no source is configured, inventing nothing', async () => {
    const result = await turn('ابعتلي اللوكيشن', { persona: { businessLocations: [] } });
    expect(result.modelCalls).toBe(0);
    expect(result.decision.shareSelection).toBeUndefined();
    expect(result.decision.replyText).toBeTruthy();
    expect(result.decision.replyText).not.toMatch(/\d+\.\d+/);
    expect(result.shouldSendImmediately).toBe(true);
  });

  it('asks which branch when several locations match and none is named', async () => {
    const result = await turn('ابعت اللوكيشن', { persona: { businessLocations: [cairo, giza] } });
    expect(result.decision.shareSelection).toBeUndefined();
    expect(result.decision.replyText).toContain('فرع القاهرة');
    expect(result.decision.replyText).toContain('فرع الجيزة');
    expect(result.decision.replyText).not.toContain('30.0444');
  });

  it('picks the branch the customer named', async () => {
    const result = await turn('ابعت لوكيشن فرع الجيزة', { persona: { businessLocations: [cairo, giza] } });
    expect(result.decision.shareSelection).toEqual({ kind: 'location', sourceId: 'giza-branch' });
  });

  it('holds the share as a draft in copilot mode', async () => {
    const result = await turn('ابعتلي اللوكيشن', { mode: 'copilot' });
    expect(result.shouldSendImmediately).toBe(false);
    expect(result.draftCreated?.shareSelection).toEqual({ kind: 'location', sourceId: 'cairo-main' });
    expect(result.memory.getDraft(result.draftCreated?.id ?? '')?.shareSelection)
      .toEqual({ kind: 'location', sourceId: 'cairo-main' });
  });

  it('obeys a share_request policy rule that requires approval', async () => {
    const policy: PolicyConfig = {
      version: 1, defaultAction: 'reply', minConfidence: 0,
      rules: [{ id: 'share-approval', intent: 'share_request', effect: 'require_approval' }],
    };
    const result = await turn('ابعتلي اللوكيشن', { policy });
    expect(result.shouldSendImmediately).toBe(false);
    expect(result.draftCreated?.shareSelection).toEqual({ kind: 'location', sourceId: 'cairo-main' });
  });

  it('leaves unrelated turns to the model', async () => {
    const result = await turn('عايز أعرف سعر المنتج');
    expect(result.modelCalls).toBe(1);
    expect(result.decision.shareSelection).toBeUndefined();
  });
});

describe('#622 model selection path', () => {
  it('honors a model selection of a configured source id', async () => {
    const result = await turn('أوصل لكم ازاي؟', {
      modelReply: {
        action: 'reply', intent: 'general_faq', replyText: 'ده مكاننا، مستنيينك',
        shareSelection: { kind: 'location', sourceId: 'cairo-main' }, reasoning: 'r', confidence: 0.9,
      },
    });
    expect(result.decision.shareSelection).toEqual({ kind: 'location', sourceId: 'cairo-main' });
    expect(result.shouldSendImmediately).toBe(true);
  });

  it('holds a model selection of an unconfigured source for the owner', async () => {
    const result = await turn('أوصل لكم ازاي؟', {
      modelReply: {
        action: 'reply', intent: 'general_faq', replyText: 'ده مكاننا',
        shareSelection: { kind: 'location', sourceId: 'invented-place' }, reasoning: 'r', confidence: 0.9,
      },
    });
    expect(result.shouldSendImmediately).toBe(false);
    expect(result.decision.action).toBe('draft');
    expect(result.draftCreated?.shareSelection).toBeUndefined();
    expect(result.decision.reasoning).toContain('invented-place');
  });

  it('fails closed when the model tries to supply coordinates', () => {
    const parsed = parseModeratorDecision(JSON.stringify({
      action: 'reply', intent: 'general_faq', replyText: 'x', reasoning: 'r', confidence: 0.9,
      shareSelection: { kind: 'location', sourceId: 'cairo-main', latitude: 30.1, longitude: 31.2 },
    }));
    expect(parsed.ok).toBe(false);
    const ok = parseModeratorDecision(JSON.stringify({
      action: 'reply', intent: 'general_faq', replyText: 'x', reasoning: 'r', confidence: 0.9,
      shareSelection: { kind: 'contact', sourceId: 'support-card' },
    }));
    expect(ok.ok && ok.value.shareSelection).toEqual({ kind: 'contact', sourceId: 'support-card' });
  });
});

describe('#622 share delivery and draft approval', () => {
  it('delivers the configured payload through the send ledger', async () => {
    const memory = new MemoryStore({ dataDir: ':memory:' });
    stores.push(memory);
    const sentLocations: unknown[] = [];
    const service = new SendIntentService({
      memoryStore: memory,
      sendText: async () => ({ messageId: 'text-1' }),
      sendLocation: async (_chatId, payload) => { sentLocations.push(payload); return { messageId: 'loc-1' }; },
    });
    memory.setChatMode('201000000622@s.whatsapp.net', 'autopilot');
    const result = await service.sendLocation({
      sourceKind: 'autopilot', sourceId: '201000000622@s.whatsapp.net:m-622:share:cairo-main',
      sourceRevision: 1, actionKind: 'location', chatId: '201000000622@s.whatsapp.net',
      text: '[Location: Shop — Cairo (30.0444, 31.2357)]', location: cairo.location, policyRevision: 1,
    });
    expect(result.intent.state).toBe('accepted');
    expect(sentLocations).toEqual([cairo.location]);
    const audit = memory.getSendLedger().listShareSends(10);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ kind: 'location', sourceId: 'cairo-main', state: 'accepted' });
  });

  it('approving a share draft sends the pin and the accompanying text', async () => {
    const memory = new MemoryStore({ dataDir: ':memory:' });
    stores.push(memory);
    const sent: string[] = [];
    const service = new SendIntentService({
      memoryStore: memory,
      sendText: async () => { sent.push('text'); return { messageId: 'text-1' }; },
      sendLocation: async () => { sent.push('location'); return { messageId: 'loc-1' }; },
      resolveSharePayload: (selection) => selection.sourceId === 'cairo-main' ? { location: cairo.location } : undefined,
    });
    memory.saveDraft({
      id: 'draft-share-1', chatId: '201000000622@s.whatsapp.net', incomingMessageId: 'm-622',
      incomingText: 'ابعتلي اللوكيشن', proposedReply: 'ده موقعنا، مستنيينك', reasoning: 'r',
      confidence: 1, status: 'pending', createdAt: Date.now(),
      shareSelection: { kind: 'location', sourceId: 'cairo-main' },
    });
    const approved = await service.approveDraft('draft-share-1');
    expect(approved.created).toBe(true);
    expect(sent).toEqual(['location', 'text']);
    expect(memory.getDraft('draft-share-1')?.status).toBe('sent');
  });

  it('refuses to approve a share draft whose source was removed', async () => {
    const memory = new MemoryStore({ dataDir: ':memory:' });
    stores.push(memory);
    const service = new SendIntentService({
      memoryStore: memory,
      sendText: async () => ({ messageId: 'text-1' }),
      sendLocation: async () => ({ messageId: 'loc-1' }),
      resolveSharePayload: () => undefined,
    });
    memory.saveDraft({
      id: 'draft-share-2', chatId: '201000000622@s.whatsapp.net', incomingMessageId: 'm-622',
      incomingText: 'ابعتلي اللوكيشن', proposedReply: 'ده موقعنا', reasoning: 'r',
      confidence: 1, status: 'pending', createdAt: Date.now(),
      shareSelection: { kind: 'location', sourceId: 'gone' },
    });
    let failure: unknown;
    try {
      await service.approveDraft('draft-share-2');
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(Error);
    expect(failure instanceof Error ? failure.message : '').toContain('share source');
    expect(memory.getDraft('draft-share-2')?.status).toBe('pending');
  });
});
