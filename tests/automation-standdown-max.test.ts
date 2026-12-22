import { describe, expect, it } from 'bun:test';
import { AgentTurnCoordinator } from '../src/agent/turn-coordinator';
import { classifySendState, standDownDraftId, STANDDOWN_DRAFT_TTL_MS, summarizeAutomationDispatches } from '../src/agent/automation-standdown';
import { runInboundAutomations } from '../src/crm/inbound-automations';
import { MemoryStore } from '../src/domain/memory-store';
import type { ModeratorAgent } from '../src/ai/moderator-agent';
import type { AutonomousOperator } from '../src/agent/autonomous-operator';
import type { AgentDraft, AutomationTurnSignal, ChatMessage } from '../src/domain/types';
import type { createApiServer } from '../src/server/api';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

const msg: ChatMessage = { id: 'inbound-max-1', chatId: '201010000001@s.whatsapp.net', sender: 'contact', text: 'price please', type: 'text', timestamp: 1, isFromMe: false };
const reply: Awaited<ReturnType<ModeratorAgent['processInboundMessage']>> = {
  decision: { action: 'reply', intent: 'general_faq', replyText: 'moderator answer', confidence: 1, reasoning: 'base', simulatedDelayMs: 500 },
  shouldSendImmediately: true,
};

function signal(disposition: AutomationTurnSignal['disposition'], extra: Partial<AutomationTurnSignal> = {}): AutomationTurnSignal {
  return {
    disposition,
    ruleIds: disposition === 'none' ? [] : ['rule-1'],
    dispatches: disposition === 'none' ? [] : [{ ruleId: 'rule-1', disposition: disposition === 'failed' ? 'failed' : disposition === 'unknown' ? 'unknown' : 'dispatched', intentId: 'intent-1', state: disposition === 'failed' ? 'failed' : disposition === 'unknown' ? 'uncertain' : 'accepted' }],
    dispatchedCount: disposition === 'dispatched' ? 1 : 0,
    failedCount: disposition === 'failed' ? 1 : 0,
    unknownCount: disposition === 'unknown' ? 1 : 0,
    ...extra,
  };
}

function fixtures(mode: 'autopilot' | 'copilot' | 'human' = 'autopilot') {
  const drafts: AgentDraft[] = [];
  const holds: Array<{ id: string }> = [];
  const superseded: string[] = [];
  const moderator: Pick<ModeratorAgent, 'processInboundMessage'> = { processInboundMessage: async () => reply };
  const memory = {
    getChat: (chatId: string) => ({ id: chatId, name: 'Test', lastMessage: '', lastTimestamp: 1, unreadCount: 0, isGroup: false, agentMode: mode }),
    saveDraft: (draft: AgentDraft) => { drafts.push(draft); },
    getDraft: (id: string) => drafts.find((d) => d.id === id),
    setDraftHold: (id: string, hold: AgentDraft['hold'], expiresAt?: number) => {
      holds.push({ id });
      const found = drafts.find((d) => d.id === id);
      if (found) { found.hold = hold; found.expiresAt = expiresAt; }
      return found;
    },
    expireHeldDraftsForChat: (chatId: string, exceptId?: string) => {
      const ids = drafts.filter((d) => d.chatId === chatId && d.status === 'pending' && d.hold && d.id !== exceptId).map((d) => d.id);
      for (const d of drafts) if (ids.includes(d.id)) d.status = 'expired';
      superseded.push(...ids);
      return ids;
    },
  };
  const operator: Pick<AutonomousOperator, 'resolve'> = { resolve: async () => ({ status: 'waiting_provider', reply: '', workflowId: 'f', evidence: [] }) };
  return { drafts, holds, superseded, moderator, memory, operator };
}

function coordinator(f: ReturnType<typeof fixtures>) {
  return new AgentTurnCoordinator({ moderator: f.moderator, memory: f.memory, operator: f.operator, brandId: 'shop_1', enabled: false });
}

describe('#415 max: dispatch classification', () => {
  it('classifies send states precisely', () => {
    expect(classifySendState('accepted')).toBe('dispatched');
    expect(classifySendState('delivered')).toBe('dispatched');
    expect(classifySendState('read')).toBe('dispatched');
    expect(classifySendState('failed')).toBe('failed');
    expect(classifySendState('uncertain')).toBe('unknown');
    expect(classifySendState('queued')).toBe('unknown');
    expect(classifySendState('attempting')).toBe('unknown');
    expect(classifySendState(undefined)).toBe('unknown');
  });
  it('summarizes partial success as dispatched and all-failed as failed', () => {
    const partial = summarizeAutomationDispatches([
      { ruleId: 'a', disposition: 'dispatched', state: 'accepted' },
      { ruleId: 'b', disposition: 'failed', state: 'failed' },
    ]);
    expect(partial.disposition).toBe('dispatched');
    expect(partial.dispatchedCount).toBe(1);
    expect(partial.failedCount).toBe(1);
    expect(partial.ruleIds).toEqual(['a', 'b']);
    expect(summarizeAutomationDispatches([{ disposition: 'failed' }]).disposition).toBe('failed');
    expect(summarizeAutomationDispatches([]).disposition).toBe('none');
    expect(summarizeAutomationDispatches([{ disposition: 'unknown' }, { disposition: 'failed' }]).disposition).toBe('unknown');
  });
});

describe('#415 max: partial-failure semantics', () => {
  it('stands down on unknown dispatch outcome, holding the reply as a draft', async () => {
    const f = fixtures();
    const result = await coordinator(f).processInboundMessage(msg, { automation: signal('unknown') });
    expect(result.shouldSendImmediately).toBe(false);
    expect(result.decision.automationStandDown?.reason).toBe('automation_dispatch_unknown');
    expect(result.decision.automationStandDown?.disposition).toBe('unknown');
    expect(result.draftCreated?.proposedReply).toBe('moderator answer');
  });
  it('lets the moderator answer when every automation dispatch failed', async () => {
    const f = fixtures();
    const result = await coordinator(f).processInboundMessage(msg, { automation: signal('failed') });
    expect(result.shouldSendImmediately).toBe(true);
    expect(result.decision.automationStandDown).toBeUndefined();
    expect(f.drafts).toHaveLength(0);
  });
  it('stands down on partial success and records counts and rules', async () => {
    const f = fixtures();
    const partial = signal('dispatched', {
      ruleIds: ['rule-1', 'rule-2'], dispatchedCount: 1, failedCount: 1,
      dispatches: [
        { ruleId: 'rule-1', disposition: 'dispatched', intentId: 'i1', state: 'accepted' },
        { ruleId: 'rule-2', disposition: 'failed', intentId: 'i2', state: 'failed' },
      ],
    });
    const result = await coordinator(f).processInboundMessage(msg, { automation: partial });
    expect(result.shouldSendImmediately).toBe(false);
    expect(result.decision.automationStandDown?.ruleIds).toEqual(['rule-1', 'rule-2']);
    expect(result.decision.automationStandDown?.failedCount).toBe(1);
    const hold = result.draftCreated?.hold;
    expect(hold?.kind).toBe('automation_standdown');
    expect(hold?.kind === 'automation_standdown' ? hold.ruleIds : null).toEqual(['rule-1', 'rule-2']);
  });
});

describe('#415 max: held-draft lifecycle', () => {
  it('creates a deterministic held draft with expiry, hold reason and handoff note', async () => {
    const f = fixtures();
    const before = Date.now();
    const result = await coordinator(f).processInboundMessage(msg, { automation: signal('dispatched') });
    const draft = result.draftCreated;
    expect(draft?.id).toBe(standDownDraftId(msg.chatId, msg.id));
    expect(draft?.hold?.kind).toBe('automation_standdown');
    expect(draft?.hold?.handoffNote).toContain('price please');
    expect(draft?.expiresAt).toBeGreaterThanOrEqual(before + STANDDOWN_DRAFT_TTL_MS - 1000);
    expect(result.decision.automationStandDown?.heldDraftId).toBe(draft?.id ?? '');
    expect(result.decision.automationStandDown?.expiresAt).toBe(draft?.expiresAt ?? 0);
  });
  it('duplicate delivery of the same inbound reuses the held draft instead of duplicating it', async () => {
    const f = fixtures();
    const handler = coordinator(f);
    const first = await handler.processInboundMessage(msg, { automation: signal('dispatched') });
    const second = await handler.processInboundMessage(msg, { automation: signal('dispatched') });
    expect(second.draftCreated?.id).toBe(first.draftCreated?.id ?? '');
    expect(f.drafts).toHaveLength(1);
  });
  it('never resurrects a rejected held draft on duplicate delivery', async () => {
    const f = fixtures();
    const handler = coordinator(f);
    const first = await handler.processInboundMessage(msg, { automation: signal('dispatched') });
    const stored = f.drafts[0];
    if (stored) stored.status = 'rejected';
    const second = await handler.processInboundMessage(msg, { automation: signal('dispatched') });
    expect(second.shouldSendImmediately).toBe(false);
    expect(second.draftCreated).toBeUndefined();
    expect(f.drafts).toHaveLength(1);
    expect(first.draftCreated?.id).toBe(stored?.id ?? '');
  });
  it('supersedes an earlier pending held draft for the same chat', async () => {
    const f = fixtures();
    f.drafts.push({
      id: 'draft_standdown_old', chatId: msg.chatId, incomingMessageId: 'older', incomingText: 'old',
      proposedReply: 'old reply', reasoning: 'r', confidence: 1, status: 'pending', createdAt: 1,
      hold: { kind: 'automation_standdown', reason: 'automation_already_replied', disposition: 'dispatched', ruleIds: ['rule-0'], heldAt: 1, handoffNote: 'note' },
    });
    await coordinator(f).processInboundMessage(msg, { automation: signal('dispatched') });
    expect(f.superseded).toEqual(['draft_standdown_old']);
    expect(f.drafts.find((d) => d.id === 'draft_standdown_old')?.status).toBe('expired');
  });
  it('annotates an already-held copilot draft instead of double-drafting', async () => {
    const f = fixtures('copilot');
    const heldDraft: AgentDraft = {
      id: 'draft_existing', chatId: msg.chatId, incomingMessageId: msg.id, incomingText: msg.text,
      proposedReply: 'held', reasoning: 'copilot', confidence: 0.5, status: 'pending', createdAt: 1,
    };
    f.drafts.push(heldDraft);
    f.moderator.processInboundMessage = async () => ({
      decision: { action: 'draft', intent: 'general_faq', replyText: 'held', confidence: 0.5, reasoning: 'copilot', simulatedDelayMs: 0 },
      draftCreated: heldDraft, shouldSendImmediately: false,
    });
    const result = await coordinator(f).processInboundMessage(msg, { automation: signal('dispatched') });
    expect(result.draftCreated?.id).toBe('draft_existing');
    expect(result.decision.automationStandDown?.alreadyHeld).toBe(true);
    expect(result.decision.automationStandDown?.heldDraftId).toBe('draft_existing');
    expect(f.holds).toEqual([{ id: 'draft_existing' }]);
    expect(f.drafts).toHaveLength(1);
  });
  it('keeps text but drops the reaction when a reaction+text reply is held', async () => {
    const f = fixtures();
    f.moderator.processInboundMessage = async () => ({
      decision: { action: 'reply', intent: 'general_faq', replyText: 'with reaction', suggestedReaction: '👍', confidence: 1, reasoning: 'r', simulatedDelayMs: 0 },
      shouldSendImmediately: true,
    });
    const result = await coordinator(f).processInboundMessage(msg, { automation: signal('dispatched') });
    expect(result.decision.action).toBe('draft');
    expect(result.decision.suggestedReaction).toBeUndefined();
    expect(result.decision.automationStandDown?.suppressedReaction).toBe(true);
    expect(result.draftCreated?.proposedReply).toBe('with reaction');
  });
  it('passes human-mode results through untouched', async () => {
    const f = fixtures('human');
    f.moderator.processInboundMessage = async () => ({
      decision: { action: 'human', intent: 'general_faq', confidence: 1, reasoning: 'human mode', simulatedDelayMs: 0 },
      shouldSendImmediately: false,
    });
    const result = await coordinator(f).processInboundMessage(msg, { automation: signal('dispatched') });
    expect(result.decision.action).toBe('human');
    expect(result.decision.automationStandDown).toBeUndefined();
    expect(f.drafts).toHaveLength(0);
  });
});

function storeHeldDraft(id: string, expiresAt: number): AgentDraft {
    return {
      id, chatId: msg.chatId, incomingMessageId: 'm1', incomingText: 'hi', proposedReply: 'reply',
      reasoning: 'r', confidence: 1, status: 'pending', createdAt: 1000, expiresAt,
      hold: { kind: 'automation_standdown', reason: 'automation_already_replied', disposition: 'dispatched', ruleIds: ['rule-1'], heldAt: 1000, handoffNote: 'note' },
    };
}

describe('#415 max: store expiry lifecycle', () => {
  it('expires pending held drafts idempotently and hides them from pending lists', () => {
    const store = new MemoryStore({ dataDir: ':memory:', dbPath: ':memory:' });
    store.saveDraft(storeHeldDraft('draft_exp_1', 2000));
    store.saveDraft({ ...storeHeldDraft('draft_live_1', Date.now() + 60_000), incomingMessageId: 'm2' });
    expect(store.expirePendingDrafts(3000)).toEqual(['draft_exp_1']);
    expect(store.expirePendingDrafts(3000)).toEqual([]);
    expect(store.getDraft('draft_exp_1')?.status).toBe('expired');
    const expiredHold = store.getDraft('draft_exp_1')?.hold;
    expect(expiredHold?.kind === 'automation_standdown' ? expiredHold.ruleIds : null).toEqual(['rule-1']);
    expect(store.getPendingDrafts().map((d) => d.id)).toEqual(['draft_live_1']);
    expect(store.getDraftOutcome('draft_exp_1')).toBe('dropped');
  });
  it('an expired held draft cannot be approved into a send', () => {
    const store = new MemoryStore({ dataDir: ':memory:', dbPath: ':memory:' });
    store.saveDraft(storeHeldDraft('draft_exp_2', 2000));
    const claim = store.getSendLedger().approveDraft('draft_exp_2', 'reply', 1, 3000);
    expect(claim.created).toBe(false);
    expect(claim.intent).toBeUndefined();
    expect(store.getDraft('draft_exp_2')?.status).toBe('expired');
  });
  it('setDraftHold only applies while pending; human-send supersede expires held drafts', () => {
    const store = new MemoryStore({ dataDir: ':memory:', dbPath: ':memory:' });
    const plain: AgentDraft = { id: 'draft_plain', chatId: msg.chatId, incomingMessageId: 'm1', incomingText: 'hi', proposedReply: 'r', reasoning: 'r', confidence: 1, status: 'pending', createdAt: 1 };
    store.saveDraft(plain);
    const updated = store.setDraftHold('draft_plain', storeHeldDraft("x", 9999).hold, 9999);
    expect(updated?.hold?.kind).toBe('automation_standdown');
    expect(store.expireHeldDraftsForChat(msg.chatId)).toEqual(['draft_plain']);
    expect(store.getDraft('draft_plain')?.status).toBe('expired');
    expect(store.setDraftHold('draft_plain', storeHeldDraft("x", 9999).hold, 9999)).toBeUndefined();
    expect(store.updateDraftStatus('draft_plain', 'rejected')?.status).toBe('expired');
  });
});

describe('#415 max: inbound automation dispatch outcomes', () => {
  it('records partial failure, keeps going, and reports a dispatched signal', async () => {
    const store = new MemoryStore({ dataDir: ':memory:', dbPath: ':memory:' });
    const crm = store.getCrmStore();
    crm.createAutomation({ name: 'first', trigger: { type: 'keyword_contains', keywords: ['price'] }, actions: [{ type: 'send_text', text: 'one' }], enabled: true });
    crm.createAutomation({ name: 'second', trigger: { type: 'keyword_contains', keywords: ['price'] }, actions: [{ type: 'send_text', text: 'two' }, { type: 'add_tag', tagName: 'priced' }], enabled: true });
    let calls = 0;
    const result = await runInboundAutomations({
      crmStore: crm, memoryStore: store, chatId: msg.chatId, text: 'price?',
      sendText: async () => {
        calls += 1;
        if (calls === 1) return { disposition: 'dispatched', intentId: 'i1', state: 'accepted' };
        throw new Error('transport blew up mid-flight');
      },
    });
    expect(result.automation.disposition).toBe('dispatched');
    expect(result.automation.dispatchedCount).toBe(1);
    expect(result.automation.unknownCount).toBe(1);
    expect(result.appliedTags).toContain('priced');
    expect(result.sentReplies).toHaveLength(2);
  });
  it('reports failed when every dispatch fails and excludes failed replies from sentReplies', async () => {
    const store = new MemoryStore({ dataDir: ':memory:', dbPath: ':memory:' });
    const crm = store.getCrmStore();
    crm.createAutomation({ name: 'only', trigger: { type: 'keyword_contains', keywords: ['price'] }, actions: [{ type: 'send_text', text: 'one' }], enabled: true });
    const result = await runInboundAutomations({
      crmStore: crm, memoryStore: store, chatId: msg.chatId, text: 'price?',
      sendText: async () => ({ disposition: 'failed', intentId: 'i1', state: 'failed' }),
    });
    expect(result.automation.disposition).toBe('failed');
    expect(result.sentReplies).toEqual([]);
    expect(result.dispatches).toHaveLength(1);
  });
});


function isRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

type ApiApp = ReturnType<typeof createApiServer>;

async function listedDrafts(app: ApiApp): Promise<Array<Record<string, unknown>>> {
  const list = await app.request('/api/drafts');
  const body: unknown = await list.json();
  if (!isRecordValue(body) || !Array.isArray(body.drafts)) throw new Error('Expected drafts list');
  return body.drafts.filter(isRecordValue);
}

describe('#415 max: draft API expiry surface', () => {
  it('approve of an expired held draft returns 410 and sends nothing; reject stays idempotent', async () => {
    const { ModeratorAgent } = await import('../src/ai/moderator-agent');
    const { createApiServer } = await import('../src/server/api');
    const { SSEBroadcaster } = await import('../src/server/sse');
    const store = new MemoryStore({ dataDir: ':memory:', dbPath: ':memory:' });
    const moderator = new ModeratorAgent(llmProviderFromGeminiStub({ generateContent: async () => { throw new Error('no model in test'); } }), store);
    const app = createApiServer({ memoryStore: store, moderatorAgent: moderator, sse: new SSEBroadcaster() });
    store.saveDraft({
      id: 'draft_api_exp', chatId: msg.chatId, incomingMessageId: 'm1', incomingText: 'hi',
      proposedReply: 'stale reply', reasoning: 'r', confidence: 1, status: 'pending',
      createdAt: 1000, expiresAt: 2000,
      hold: { kind: 'automation_standdown', reason: 'automation_already_replied', disposition: 'dispatched', ruleIds: ['rule-1'], heldAt: 1000, handoffNote: 'note' },
    });
    const drafts = await listedDrafts(app);
    expect(drafts.map((d) => d.id)).not.toContain('draft_api_exp');
    const approve = await app.request('/api/drafts/draft_api_exp/approve', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(approve.status).toBe(410);
    expect(store.getDraft('draft_api_exp')?.status).toBe('expired');
    expect(store.getSendLedger().getBySource({ sourceKind: 'draft', sourceId: 'draft_api_exp', sourceRevision: 1, actionKind: 'text' })).toBeUndefined();
    const reject = await app.request('/api/drafts/draft_api_exp/reject', { method: 'POST' });
    expect(reject.status).toBe(200);
    expect(store.getDraft('draft_api_exp')?.status).toBe('expired');
  });
  it('GET /api/drafts exposes hold reason, rules and expiry for a live held draft', async () => {
    const { ModeratorAgent } = await import('../src/ai/moderator-agent');
    const { createApiServer } = await import('../src/server/api');
    const { SSEBroadcaster } = await import('../src/server/sse');
    const store = new MemoryStore({ dataDir: ':memory:', dbPath: ':memory:' });
    const moderator = new ModeratorAgent(llmProviderFromGeminiStub({ generateContent: async () => { throw new Error('no model in test'); } }), store);
    const app = createApiServer({ memoryStore: store, moderatorAgent: moderator, sse: new SSEBroadcaster() });
    const expiresAt = Date.now() + 60_000;
    store.saveDraft({
      id: 'draft_api_live', chatId: msg.chatId, incomingMessageId: 'm1', incomingText: 'hi',
      proposedReply: 'held reply', reasoning: 'r', confidence: 1, status: 'pending',
      createdAt: Date.now(), expiresAt,
      hold: { kind: 'automation_standdown', reason: 'automation_dispatch_unknown', disposition: 'unknown', ruleIds: ['rule-9'], heldAt: Date.now(), handoffNote: 'held note' },
    });
    const drafts = await listedDrafts(app);
    const found = drafts.find((d) => d.id === 'draft_api_live');
    expect(found?.expiresAt).toBe(expiresAt);
    const hold = isRecordValue(found?.hold) ? found.hold : undefined;
    expect(hold?.ruleIds).toEqual(['rule-9']);
    expect(hold?.reason).toBe('automation_dispatch_unknown');
  });
});

it('an older confirmed owner send does not supersede a newer held draft', () => {
  const store = new MemoryStore({ dataDir: ':memory:', dbPath: ':memory:' });
  try {
    const deadline = Date.now() + 60_000;
    store.saveDraft({ ...storeHeldDraft('older-hold', deadline), createdAt: 1000 });
    store.saveDraft({ ...storeHeldDraft('newer-hold', deadline), createdAt: 2000 });
    expect(store.expireHeldDraftsForChat(msg.chatId, undefined, 1500)).toEqual(['older-hold']);
    expect(store.getDraft('newer-hold')?.status).toBe('pending');
  } finally {
    store.close();
  }
});
