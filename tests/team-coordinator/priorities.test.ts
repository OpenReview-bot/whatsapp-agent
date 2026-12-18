import { describe, expect, it } from 'bun:test';
import { CeoExecutiveSettingsStore } from '../../src/agent/team-coordinator/executive/ceo-settings';
import { FollowUpAutopilot } from '../../src/agent/team-coordinator/executive/followup-autopilot';
import { MAX_PRIORITIES, MAX_PRIORITY_TITLE } from '../../src/agent/team-coordinator/executive/ceo-priorities';
import { isRecord } from '../../src/domain/sqlite-values';
import type { AgentDraft, ChatMessage, ChatSummary, ContactDossier } from '../../src/domain/types';

const CEO_CHAT = '201092677269@s.whatsapp.net';

function openStore(): CeoExecutiveSettingsStore {
  const store = new CeoExecutiveSettingsStore(':memory:');
  store.updateSettings({ ceoPhone: '+201092677269', executionMode: 'direct' });
  return store;
}

function makeMemoryDouble() {
  const chats = new Map<string, ChatSummary>();
  const drafts: AgentDraft[] = [];
  const dossiers = new Map<string, ContactDossier>();
  const messagesByChat = new Map<string, ChatMessage[]>();
  return {
    chats, drafts, dossiers, messagesByChat,
    getMessages: (chatId?: string) => (chatId ? messagesByChat.get(chatId) ?? [] : []),
    saveDraft: (draft: AgentDraft) => { drafts.push(draft); },
    getDraftOutcome: () => 'waiting' as const,
    getDraft: (id: string) => drafts.find((draft) => draft.id === id),
    getDossier: (chatId: string) => dossiers.get(chatId),
    saveDossier: (dossier: ContactDossier) => { dossiers.set(dossier.chatId, dossier); },
    getChat: (chatId: string) => chats.get(chatId),
    saveChat: (chat: ChatSummary) => { chats.set(chat.id, chat); },
  };
}

describe('#307 the owner priorities are the data the digest ranks by', () => {
  it('numbers the list in the order the owner gave it', () => {
    const store = openStore();
    try {
      const applied = store.replacePriorities([{ title: 'launch campaign' }, { title: 'hiring' }, { title: 'office move' }]);
      expect(applied.map((priority) => [priority.title, priority.rank])).toEqual([
        ['launch campaign', 1], ['hiring', 2], ['office move', 3],
      ]);
      const reordered = store.replacePriorities([
        { id: applied[2]?.id, title: 'office move' },
        { id: applied[0]?.id, title: 'launch campaign' },
      ]);
      expect(reordered.map((priority) => [priority.title, priority.rank])).toEqual([
        ['office move', 1], ['launch campaign', 2],
      ]);
      // A priority left out of the new list is gone, and the one kept keeps its identity.
      expect(reordered.some((priority) => priority.id === applied[0]?.id)).toBe(true);
      expect(store.priorities.list()).toHaveLength(2);
    } finally {
      store.close();
    }
  });

  it('keeps an ended priority readable but stops it ranking work', () => {
    const store = openStore();
    try {
      const now = 10_000;
      store.replacePriorities([{ title: 'ended', endsAt: now - 1 }, { title: 'live' }], now);
      expect(store.priorities.list().map((priority) => priority.title)).toEqual(['ended', 'live']);
      expect(store.listPriorities(now).map((priority) => priority.title)).toEqual(['live']);
    } finally {
      store.close();
    }
  });

  it('refuses a list the owner could not read in one look, and empty or repeated titles', () => {
    const store = openStore();
    try {
      const tooMany = Array.from({ length: MAX_PRIORITIES + 1 }, (_, index) => ({ title: `p${index}` }));
      expect(() => store.replacePriorities(tooMany)).toThrow(/at most/);
      expect(() => store.replacePriorities([{ title: '   ' }])).toThrow(/title/);
      expect(() => store.replacePriorities([{ title: 'x'.repeat(MAX_PRIORITY_TITLE + 1) }])).toThrow(/at most/);
      expect(() => store.replacePriorities([{ title: 'same' }, { title: 'same' }])).toThrow(/share a title/);
      expect(store.priorities.list()).toEqual([]);
    } finally {
      store.close();
    }
  });

  it('files a task under one priority and untags it again', () => {
    const store = openStore();
    try {
      const [priority] = store.replacePriorities([{ title: 'launch campaign' }]);
      const thread = store.upsertFollowUpThread({ chatId: 'a@s.whatsapp.net', taskSummary: 'Q1 deck', ceoChatId: CEO_CHAT });
      if (!thread || !priority) throw new Error('fixture not created');
      expect(store.setThreadPriority(thread.id, priority.id)?.priorityId).toBe(priority.id);
      expect(store.setThreadPriority(thread.id, null)?.priorityId).toBeNull();
      expect(() => store.setThreadPriority(thread.id, 'no-such-priority')).toThrow(/unknown_priority/);
      expect(store.setThreadPriority('missing@s.whatsapp.net', null)).toBeUndefined();
    } finally {
      store.close();
    }
  });

  it('untags a task whose priority the owner dropped, instead of keeping a dangling link', () => {
    const store = openStore();
    try {
      const [priority] = store.replacePriorities([{ title: 'launch campaign' }]);
      const thread = store.upsertFollowUpThread({ chatId: 'a@s.whatsapp.net', taskSummary: 'Q1 deck', ceoChatId: CEO_CHAT });
      if (!thread || !priority) throw new Error('fixture not created');
      store.setThreadPriority(thread.id, priority.id);
      store.replacePriorities([{ title: 'hiring' }]);
      expect(store.getFollowUpThread(thread.id)?.priorityId).toBeNull();
    } finally {
      store.close();
    }
  });

  it('does not reorder work by age when the owner files it under a priority', () => {
    const store = openStore();
    try {
      const [priority] = store.replacePriorities([{ title: 'launch campaign' }]);
      const thread = store.upsertFollowUpThread({ chatId: 'a@s.whatsapp.net', taskSummary: 'Q1 deck', ceoChatId: CEO_CHAT }, 1_000);
      if (!thread || !priority) throw new Error('fixture not created');
      store.setThreadPriority(thread.id, priority.id);
      expect(store.getFollowUpThread(thread.id)?.updatedAt).toBe(thread.updatedAt);
    } finally {
      store.close();
    }
  });
});

describe('#307 the digest puts the owner priorities first and says which one it is', () => {
  it('lists a tagged task ahead of an untagged one in the same band, and names the priority', async () => {
    const store = openStore();
    try {
      const nowMs = new Date(2026, 11, 6, 10, 5, 0).getTime();
      store.updateSettings({ autoFollowUpEnabled: true, digestTimes: ['10:00'], quietStartHour: 22, quietEndHour: 8 });
      const [priority] = store.replacePriorities([{ title: 'launch campaign' }]);
      const tagged = store.upsertFollowUpThread({
        chatId: 'tagged@s.whatsapp.net', employeeName: 'Sara', taskSummary: 'campaign copy',
        ceoChatId: CEO_CHAT, nextNudgeAt: nowMs + 24 * 60 * 60_000,
      }, nowMs - 120_000);
      store.upsertFollowUpThread({
        chatId: 'untagged@s.whatsapp.net', employeeName: 'Omar', taskSummary: 'office chairs',
        ceoChatId: CEO_CHAT, nextNudgeAt: nowMs + 24 * 60 * 60_000,
      }, nowMs - 60_000);
      if (!tagged || !priority) throw new Error('fixture not created');
      store.setThreadPriority(tagged.id, priority.id);

      const sent: { chatId: string; text: string }[] = [];
      const autopilot = new FollowUpAutopilot({
        store,
        memoryStore: makeMemoryDouble(),
        sendDirectMessage: async (chatId, text) => { sent.push({ chatId, text }); },
        publishSse: () => {},
        now: () => nowMs,
      });
      expect((await autopilot.tick()).digestSent).toBe(true);
      const digest = sent.find((message) => message.chatId === CEO_CHAT)?.text ?? '';
      // The untagged task was touched more recently, so recency alone would put it first.
      expect(digest.indexOf('campaign copy')).toBeGreaterThanOrEqual(0);
      expect(digest.indexOf('campaign copy')).toBeLessThan(digest.indexOf('office chairs'));
      expect(digest).toContain('🎯 launch campaign');
    } finally {
      store.close();
    }
  });
});

describe('#307 the routes let the owner set priorities and file work under them', () => {
  it('reads, replaces and applies priorities through the executive routes', async () => {
    const { Hono } = await import('hono');
    const { registerCeoExecutiveSettingsRoutes } = await import('../../src/server/team-coordinator-executive-routes');
    const store = openStore();
    try {
      const app = new Hono();
      registerCeoExecutiveSettingsRoutes(app, (c) => c.req.header('x-test-owner') === 'yes', store);
      const prefix = '/api/team-coordinator/v1/executive';
      const request = (path: string, method = 'GET', body?: unknown) => app.request(prefix + path, {
        method,
        headers: { 'x-test-owner': 'yes', 'Content-Type': 'application/json' },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });

      expect((await request('/priorities')).status).toBe(200);
      const saved: unknown = await (await request('/priorities', 'PUT', {
        priorities: [{ title: 'launch campaign' }, { title: 'hiring' }],
      })).json();
      const priorityId = isRecord(saved) && Array.isArray(saved.priorities) && isRecord(saved.priorities[0]) && typeof saved.priorities[0].id === 'string'
        ? saved.priorities[0].id : '';
      expect(priorityId).not.toBe('');
      expect(store.priorities.list().map((priority) => priority.title)).toEqual(['launch campaign', 'hiring']);

      // A list the owner could not read, or a malformed end, is refused rather than stored.
      expect((await request('/priorities', 'PUT', { priorities: 'launch' })).status).toBe(400);
      expect((await request('/priorities', 'PUT', { priorities: [{ title: 'x', endsAt: 'soon' }] })).status).toBe(400);
      expect((await request('/priorities', 'PUT', { priorities: [] })).status).toBe(200);
      expect(store.priorities.list()).toEqual([]);

      // File a task under a priority, and untag it.
      const chatId = '12025550101@s.whatsapp.net';
      const thread = store.upsertFollowUpThread({ chatId, taskSummary: 'Fixture', ceoChatId: CEO_CHAT });
      if (!thread) throw new Error('fixture not created');
      store.replacePriorities([{ title: 'launch campaign' }]);
      const current = store.priorities.list()[0];
      if (!current) throw new Error('priority not stored');
      const tagged: unknown = await (await request(`/followups/${encodeURIComponent(chatId)}/priority`, 'POST', { priorityId: current.id })).json();
      expect(isRecord(tagged) && isRecord(tagged.thread) ? tagged.thread.priorityId : null).toBe(current.id);
      expect((await request(`/followups/${encodeURIComponent(chatId)}/priority`, 'POST', { priorityId: null })).status).toBe(200);
      expect(store.getFollowUpThread(chatId)?.priorityId).toBeNull();
      expect((await request('/followups/missing@s.whatsapp.net/priority', 'POST', { priorityId: null })).status).toBe(404);
      expect((await request(`/followups/${encodeURIComponent(chatId)}/priority`, 'POST', { priorityId: 'no-such-priority' })).status).toBe(400);
    } finally {
      store.close();
    }
  });
});
