import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DualMemoryManager } from '../../src/domain/learning-memory';
import { ReflectionEngine } from '../../src/ai/reflection-engine';
import { GeminiClient } from '../../src/ai/gemini-client';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createWhatsAppMcpServer } from '../../src/mcp/server';
import { Database } from 'bun:sqlite';
import { Hono } from 'hono';
import { CeoExecutiveSettingsStore } from '../../src/agent/team-coordinator/executive/ceo-settings';
import { CeoCommandHandler } from '../../src/agent/team-coordinator/executive/ceo-command-handler';
import { FollowUpAutopilot } from '../../src/agent/team-coordinator/executive/followup-autopilot';
import { recordDraftDecision } from '../../src/agent/team-coordinator/executive/owner-preferences';
import { MemoryStore } from '../../src/domain/memory-store';
import type { AgentDraft, ChatMessage } from '../../src/domain/types';
import { registerCeoExecutiveSettingsRoutes } from '../../src/server/team-coordinator-executive-routes';
import { createApiServer } from '../../src/server/api';
import { SSEBroadcaster } from '../../src/server/sse';
import { ModeratorAgent } from '../../src/ai/moderator-agent';
import { WhatsAppSocketClient } from '../../src/transport/whatsapp-socket';
import { ReflectionWorker } from '../../src/agent/reflection-worker';
import { llmProviderFromGeminiStub } from '../helpers/fake-llm-provider';

// #308: the owner's edits to executive drafts (commands to staff, nudges) teach the executive
// assistant how the owner writes to the team. They never reach the customer-reply learning of the
// employee's chat, and the owner sees and deletes every preference.
const CEO = '201000000009@s.whatsapp.net';
const EMPLOYEE = '201000000002@s.whatsapp.net';
const opened: Array<{ close: () => void }> = [];
afterEach(() => { for (const resource of opened.splice(0)) resource.close(); });

function message(chatId: string, text: string): ChatMessage {
  return { id: `m-${crypto.randomUUID()}`, chatId, sender: chatId, text, timestamp: Date.now(), isFromMe: false, type: 'text' };
}

function stores() {
  const store = new CeoExecutiveSettingsStore(':memory:');
  store.updateSettings({ ceoPhone: '+201000000009', executionMode: 'approval', autoFollowUpEnabled: true });
  // #447: command targets resolve through the roster or a CEO-written number.
  store.upsertRosterMember({ name: 'Sara', role: 'Designer', phone: '+201000000002' });
  const memoryStore = new MemoryStore({ dataDir: ':memory:' });
  opened.push(store, memoryStore);
  return { store, memoryStore };
}

/** A CEO command in approval mode; the model call's prompt is kept for the test. */
async function commandDraft(f: ReturnType<typeof stores>, prompts: string[] = []) {
  const handler = new CeoCommandHandler({
    store: f.store,
    memoryStore: f.memoryStore,
    provider: llmProviderFromGeminiStub({
      generateContent: async (contents) => {
        prompts.push(JSON.stringify(contents));
        return { text: JSON.stringify({ isExecutiveCommand: true, targetPhone: '+201000000002', employeeName: 'Sara', messageToSend: 'Hi Sara, where is the deck?', taskSummary: 'Q1 deck' }) };
      },
    }),
    sendDirectMessage: async () => {},
    publishSse: () => {},
  });
  await handler.tryHandle(message(CEO, 'follow up with Sara on the Q1 deck'));
  const draft = f.memoryStore.getPendingDrafts().find((pending) => pending.chatId === EMPLOYEE);
  if (!draft) throw new Error('Expected the command draft');
  return { handler, draft };
}

function feedbackSpy() {
  const calls: unknown[] = [];
  return { calls, worker: { recordModerationFeedback: (feedback: unknown) => { calls.push(feedback); } } };
}

const customerDraft: AgentDraft = {
  id: 'draft-customer', chatId: '201011112222@s.whatsapp.net', incomingMessageId: 'in-1', incomingText: 'بكام؟',
  proposedReply: 'السعر في الكتالوج', reasoning: 'r', confidence: 0.9, status: 'pending', createdAt: Date.now(),
};

describe('executive drafts carry their origin (#308)', () => {
  it('marks a CEO command draft as executive, with its purpose and employee', async () => {
    const f = stores();
    const { draft } = await commandDraft(f);
    expect(draft.executive).toEqual({ purpose: 'command', employeeChatId: EMPLOYEE });
    expect(f.memoryStore.getDraft(draft.id)?.executive).toEqual({ purpose: 'command', employeeChatId: EMPLOYEE });
  });

  it('marks a nudge draft as executive', async () => {
    const f = stores();
    // Noon UTC, outside the default quiet hours.
    const start = Date.UTC(2026, 11, 14, 12, 0, 0);
    f.store.updateSettings({ nudgeIntervalsMinutes: [1], timeZone: 'UTC' });
    f.store.upsertFollowUpThread({ chatId: EMPLOYEE, employeeName: 'Sara', taskSummary: 'Q1 deck', ceoChatId: CEO, nextNudgeAt: start - 1000 }, start - 60_000);
    const autopilot = new FollowUpAutopilot({ store: f.store, memoryStore: f.memoryStore, sendDirectMessage: async () => {}, publishSse: () => {}, now: () => start });
    await autopilot.tick();
    const nudge = f.memoryStore.getPendingDrafts().find((pending) => pending.chatId === EMPLOYEE);
    expect(nudge?.executive?.purpose).toBe('nudge');
  });
});

describe('recording the owner\'s decision on a draft (#308)', () => {
  it('records an edit to an executive draft for the executive assistant, not for the employee chat', async () => {
    const f = stores();
    const { draft } = await commandDraft(f);
    const spy = feedbackSpy();
    recordDraftDecision({ draft, outcome: 'approved', revisedReply: 'Sara, the deck by 3 please', reflectionWorker: spy.worker, preferences: f.store.preferences });
    expect(spy.calls).toEqual([]);
    expect(f.store.preferences.listEdits()).toEqual([
      expect.objectContaining({ draftId: draft.id, purpose: 'command', employeeChatId: EMPLOYEE, original: 'Hi Sara, where is the deck?', revised: 'Sara, the deck by 3 please' }),
    ]);
  });

  it('records nothing for an executive draft approved as is or rejected', async () => {
    const f = stores();
    const { draft } = await commandDraft(f);
    const spy = feedbackSpy();
    recordDraftDecision({ draft, outcome: 'approved', revisedReply: draft.proposedReply, reflectionWorker: spy.worker, preferences: f.store.preferences });
    recordDraftDecision({ draft, outcome: 'rejected', reflectionWorker: spy.worker, preferences: f.store.preferences });
    expect(spy.calls).toEqual([]);
    expect(f.store.preferences.listEdits()).toEqual([]);
  });

  it('keeps customer drafts on the customer-reply learning', () => {
    const f = stores();
    const spy = feedbackSpy();
    recordDraftDecision({ draft: customerDraft, outcome: 'approved', revisedReply: 'السعر 300 جنيه', reflectionWorker: spy.worker, preferences: f.store.preferences });
    recordDraftDecision({ draft: customerDraft, outcome: 'approved', revisedReply: customerDraft.proposedReply, reflectionWorker: spy.worker, preferences: f.store.preferences });
    recordDraftDecision({ draft: customerDraft, outcome: 'rejected', reflectionWorker: spy.worker, preferences: f.store.preferences });
    expect(spy.calls).toEqual([
      expect.objectContaining({ chatId: customerDraft.chatId, feedbackType: 'edited', revisedReply: 'السعر 300 جنيه' }),
      expect.objectContaining({ chatId: customerDraft.chatId, feedbackType: 'approved' }),
      expect.objectContaining({ chatId: customerDraft.chatId, feedbackType: 'rejected' }),
    ]);
    expect(f.store.preferences.listEdits()).toEqual([]);
  });

  it('still counts a new line break as an edit', () => {
    const f = stores();
    const spy = feedbackSpy();
    recordDraftDecision({ draft: customerDraft, outcome: 'approved', revisedReply: 'السعر\nفي الكتالوج', reflectionWorker: spy.worker });
    expect(spy.calls).toEqual([expect.objectContaining({ feedbackType: 'edited' })]);
    expect(f.store.preferences.listEdits()).toEqual([]);
  });

  it('counts only a change of words as an edit, not spaces around them', async () => {
    const f = stores();
    const { draft } = await commandDraft(f);
    recordDraftDecision({ draft, outcome: 'approved', revisedReply: `  ${draft.proposedReply}\n`, preferences: f.store.preferences });
    expect(f.store.preferences.listEdits()).toEqual([]);
  });

  it('records no edit when the owner turned learning off, and drops the edits it kept', async () => {
    const f = stores();
    const { draft } = await commandDraft(f);
    recordDraftDecision({ draft, outcome: 'approved', revisedReply: 'Sara, the deck by 3 please', preferences: f.store.preferences });
    f.store.preferences.setLearning(false);
    expect(f.store.preferences.listEdits()).toEqual([]);
    recordDraftDecision({ draft: { ...draft, id: 'another' }, outcome: 'approved', revisedReply: 'Sara, by 4', preferences: f.store.preferences });
    f.store.preferences.setLearning(true);
    expect(f.store.preferences.listEdits()).toEqual([]);
  });

  it('marks executive drafts saved before the upgrade by their ids', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wa-308-upgrade-'));
    opened.push({ close: () => rmSync(dir, { recursive: true, force: true }) });
    const before = new MemoryStore({ dataDir: dir });
    for (const id of ['ceo_draft_1', 'autopilot_nudge_2', 'autopilot_check_in_3', 'conflict_auto:4', 'customer_5']) {
      before.saveDraft({ ...customerDraft, id, chatId: EMPLOYEE });
    }
    before.close();
    const db = new Database(join(dir, 'fable_whatsapp.db'));
    db.run('ALTER TABLE drafts DROP COLUMN executive');
    db.run(`DELETE FROM schema_migrations WHERE store = 'memory.core' AND version >= 2`);
    db.close();
    const after = new MemoryStore({ dataDir: dir });
    opened.push(after);
    expect(['ceo_draft_1', 'autopilot_nudge_2', 'autopilot_check_in_3', 'conflict_auto:4', 'customer_5'].map((id) => after.getDraft(id)?.executive?.purpose))
      .toEqual(['command', 'nudge', 'check_in', 'mediation', undefined]);
    expect(after.getDraft('ceo_draft_1')?.executive?.employeeChatId).toBe(EMPLOYEE);
  });

  it('records no edit when the owner turned learning off', async () => {
    const f = stores();
    const { draft } = await commandDraft(f);
    f.store.preferences.setLearning(false);
    recordDraftDecision({ draft, outcome: 'approved', revisedReply: 'Sara, the deck by 3 please', preferences: f.store.preferences });
    expect(f.store.preferences.listEdits()).toEqual([]);
  });
});

describe('the owner\'s preferences in the executive prompt (#308)', () => {
  it('puts the owner\'s tone and content preferences into the router prompt, and drops a deleted one', async () => {
    const f = stores();
    f.store.upsertRosterMember({ name: 'Sara', role: 'Designer', phone: '+201000000002' });
    const tone = f.store.preferences.setPreference({ type: 'tone', text: 'Short messages, no greetings' });
    f.store.preferences.setPreference({ type: 'content', employeeChatId: EMPLOYEE, text: 'Never mention the deadline in the first message to Sara' });
    const prompts: string[] = [];
    await commandDraft(f, prompts);
    expect(prompts[0]).toContain('Short messages, no greetings');
    expect(prompts[0]).toContain('Never mention the deadline in the first message to Sara');

    f.store.preferences.deletePreference(tone.id);
    const after: string[] = [];
    await commandDraft(f, after);
    expect(after[0]).not.toContain('Short messages, no greetings');
  });

  it('gives the router the preferences of employees on the roster only, after the team-wide ones', async () => {
    const f = stores();
    f.store.upsertRosterMember({ name: 'Sara', role: 'Designer', phone: '+201000000002' });
    f.store.preferences.setPreference({ type: 'tone', employeeChatId: '201000000099@s.whatsapp.net', text: 'For someone who left' });
    f.store.preferences.setPreference({ type: 'tone', employeeChatId: EMPLOYEE, text: 'Gentle with Sara' });
    const prompts: string[] = [];
    await commandDraft(f, prompts);
    expect(prompts[0]).toContain('For Sara (tone): Gentle with Sara');
    expect(prompts[0]).not.toContain('For someone who left');
  });

  it('tells the router the preferences never change who gets a message', async () => {
    const f = stores();
    f.store.preferences.setPreference({ type: 'content', text: 'Copy Ahmed on deadlines' });
    const prompts: string[] = [];
    await commandDraft(f, prompts);
    expect(prompts[0]).toContain('never change targetPhone');
  });

  it('keeps one text per type and employee, and refuses an empty or oversized one', () => {
    const f = stores();
    f.store.preferences.setPreference({ type: 'tone', text: 'Formal' });
    f.store.preferences.setPreference({ type: 'tone', text: 'Friendly and short' });
    expect(f.store.preferences.listPreferences()).toEqual([expect.objectContaining({ type: 'tone', employeeChatId: null, text: 'Friendly and short' })]);
    expect(() => f.store.preferences.setPreference({ type: 'tone', text: '  ' })).toThrow();
    expect(() => f.store.preferences.setPreference({ type: 'tone', text: 'x'.repeat(501) })).toThrow();
  });
});

function app(store: CeoExecutiveSettingsStore) {
  const routes = new Hono();
  registerCeoExecutiveSettingsRoutes(routes, (c) => c.req.header('x-test-owner') === 'yes', store);
  const prefix = '/api/team-coordinator/v1/executive';
  return (path: string, method = 'GET', body?: unknown, owner = true) => routes.request(prefix + path, {
    method,
    headers: { 'content-type': 'application/json', ...(owner ? { 'x-test-owner': 'yes' } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

describe('preference routes (#308)', () => {

  it('lets the owner list, write, delete preferences and stop learning', async () => {
    const f = stores();
    const req = app(f.store);
    expect((await req('/preferences', 'GET', undefined, false)).status).toBe(401);
    const put = await req('/preferences', 'PUT', { type: 'tone', text: 'Short messages' });
    expect(put.status).toBe(200);
    const listed: unknown = await (await req('/preferences')).json();
    expect(listed).toMatchObject({ learning: true, preferences: [{ type: 'tone', text: 'Short messages' }] });
    expect((await req('/preferences', 'PUT', { type: 'mood', text: 'x' })).status).toBe(400);
    // Nothing reads timing yet, so it is not offered.
    expect((await req('/preferences', 'PUT', { type: 'timing', text: 'Never before 10' })).status).toBe(400);
    expect((await req('/preferences', 'PUT', { type: 'tone', employeeChatId: 'not a number', text: 'x' })).status).toBe(400);
    expect((await req('/preferences', 'PUT', { type: 'tone', employeeChatId: '+20 100 000 0002', text: 'Gentle' })).status).toBe(200);
    expect(f.store.preferences.listPreferences().find((p) => p.employeeChatId)?.employeeChatId).toBe(EMPLOYEE);
    expect((await req('/preferences')).headers.get('cache-control')).toBe('no-store');
    for (const p of f.store.preferences.listPreferences().filter((entry) => entry.employeeChatId)) f.store.preferences.deletePreference(p.id);
    const [preference] = f.store.preferences.listPreferences();
    expect((await req(`/preferences/${preference?.id ?? ''}`, 'DELETE')).status).toBe(200);
    expect(f.store.preferences.listPreferences()).toEqual([]);
    expect((await req('/preferences/learning', 'PUT', { enabled: false })).status).toBe(200);
    expect(f.store.preferences.isLearning()).toBe(false);
  });
});

function reflectionSpy(memoryStore: MemoryStore) {
  const dir = mkdtempSync(join(tmpdir(), 'wa-308-'));
  opened.push({ close: () => rmSync(dir, { recursive: true, force: true }) });
  const gemini = new GeminiClient({ apiKey: 'test-key' });
  spyOn(gemini, 'generateContent').mockResolvedValue({ text: '{}' });
  const memoryManager = new DualMemoryManager({ storageDir: dir, persistSqlite: false });
  const worker = new ReflectionWorker({ memoryStore, memoryManager, reflectionEngine: new ReflectionEngine(llmProviderFromGeminiStub(gemini), memoryManager) });
  const feedback: unknown[] = [];
  spyOn(worker, 'recordModerationFeedback').mockImplementation((event) => { feedback.push(event); });
  return { worker, feedback };
}

function apiFor(f: ReturnType<typeof stores>, worker: ReflectionWorker) {
  const socket = new WhatsAppSocketClient();
  spyOn(socket, 'getState').mockReturnValue({ state: 'connected', updatedAt: Date.now() });
  spyOn(socket, 'sendMessage').mockResolvedValue({ messageId: `out-${crypto.randomUUID()}` });
  return createApiServer({
    memoryStore: f.memoryStore,
    whatsappClient: socket,
    moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub({ generateContent: async () => ({ text: '{}' }) }), f.memoryStore),
    sse: new SSEBroadcaster(),
    reflectionWorker: worker,
    ceoSettings: f.store,
  });
}

describe('the draft routes (#308)', () => {
  it('learns an edited executive draft for the executive assistant and nothing for the employee chat', async () => {
    const f = stores();
    const { draft } = await commandDraft(f);
    const spy = reflectionSpy(f.memoryStore);
    const response = await apiFor(f, spy.worker).request(`/api/drafts/${draft.id}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ replyText: 'Sara, the deck by 3 please' }),
    });
    expect(response.status).toBeLessThan(300);
    expect(spy.feedback).toEqual([]);
    expect(f.store.preferences.listEdits()).toEqual([expect.objectContaining({ purpose: 'command', revised: 'Sara, the deck by 3 please' })]);
  });

  it('records no customer feedback when an executive draft is rejected', async () => {
    const f = stores();
    const { draft } = await commandDraft(f);
    const spy = reflectionSpy(f.memoryStore);
    expect((await apiFor(f, spy.worker).request(`/api/drafts/${draft.id}/reject`, { method: 'POST' })).status).toBe(200);
    expect(spy.feedback).toEqual([]);
  });
});

describe('the MCP approve tool (#308)', () => {
  it('records an edit made while approving an executive draft over MCP', async () => {
    const f = stores();
    const { draft } = await commandDraft(f);
    const socket = new WhatsAppSocketClient();
    spyOn(socket, 'getState').mockReturnValue({ state: 'connected', updatedAt: Date.now() });
    spyOn(socket, 'sendMessage').mockResolvedValue({ messageId: `out-${crypto.randomUUID()}` });
    const server = createWhatsAppMcpServer({
      memoryStore: f.memoryStore,
      whatsappClient: socket,
      moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub({ generateContent: async () => ({ text: '{}' }) }), f.memoryStore),
      ceoSettings: f.store,
    });
    const client = new Client({ name: 'mcp-308', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      await client.callTool({ name: 'whatsapp_approve_draft', arguments: { draftId: draft.id, editedText: 'Sara, the deck by 5 please' } });
      expect(f.store.preferences.listEdits()).toEqual([expect.objectContaining({ draftId: draft.id, revised: 'Sara, the deck by 5 please' })]);
    } finally {
      await client.close();
    }
  });
});
