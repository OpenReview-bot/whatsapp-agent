import { describe, expect, it } from 'bun:test';
import { CeoExecutiveSettingsStore } from '../../src/agent/team-coordinator/executive/ceo-settings';
import { CeoCommandHandler } from '../../src/agent/team-coordinator/executive/ceo-command-handler';
import { FollowUpAutopilot } from '../../src/agent/team-coordinator/executive/followup-autopilot';
import { MAX_REMINDER_ATTEMPTS } from '../../src/agent/team-coordinator/executive/ceo-reminders';
import { zonedLocalToEpoch } from '../../src/domain/zoned-time';
import type { ChatMessage, ChatSummary } from '../../src/domain/types';
import { llmProviderFromGeminiStub } from '../helpers/fake-llm-provider';

const CEO = '201092677269@s.whatsapp.net';
// Saturday 2026-12-12 21:30 in Cairo (UTC+2).
const NOW = Date.UTC(2026, 11, 12, 19, 30);

function memoryDouble() {
  const chats = new Map<string, ChatSummary>();
  return {
    chats,
    getMessages: () => [],
    saveDraft: () => undefined,
    getDraftOutcome: () => 'waiting' as const,
    getChat: (id: string) => chats.get(id),
    saveChat: (c: ChatSummary) => { chats.set(c.id, c); },
  };
}

function ceoMessage(id: string, text: string): ChatMessage {
  return { id, chatId: CEO, sender: CEO, text, timestamp: NOW, isFromMe: false, type: 'text' };
}

function setup(modelReply: Record<string, unknown>) {
  const store = new CeoExecutiveSettingsStore(':memory:');
  store.updateSettings({ ceoPhone: '+201092677269', executionMode: 'direct', timeZone: 'Africa/Cairo' });
  const prompts: string[] = [];
  const sent: Array<{ chatId: string; text: string; logicalId: string }> = [];
  const memory = memoryDouble();
  const handler = new CeoCommandHandler({
    store, memoryStore: memory, now: () => NOW,
    provider: llmProviderFromGeminiStub({ generateContent: async (contents) => { prompts.push(JSON.stringify(contents)); return { text: JSON.stringify(modelReply) }; } }),
    sendDirectMessage: async (chatId, text, logicalId) => { sent.push({ chatId, text, logicalId }); },
    publishSse: () => undefined,
  });
  return { store, handler, prompts, sent, memory };
}

describe('zonedLocalToEpoch', () => {
  it('reads a wall-clock time in the given zone', () => {
    expect(zonedLocalToEpoch('2026-12-13T10:00', 'Africa/Cairo')).toBe(Date.UTC(2026, 11, 13, 8, 0));
    expect(zonedLocalToEpoch('2026-07-01T10:00', 'Europe/London')).toBe(Date.UTC(2026, 6, 1, 9, 0));
  });
  it('rejects text that is not a time', () => {
    expect(zonedLocalToEpoch('tomorrow', 'Africa/Cairo')).toBeNull();
    expect(zonedLocalToEpoch('2026-02-31T10:00', 'Africa/Cairo')).toBeNull();
  });
});

describe('CEO reminders', () => {
  it('records a reminder from the CEO, tells the router the local time, and confirms', async () => {
    const { store, handler, prompts, sent } = setup({
      isExecutiveCommand: false, isReminder: true, remindAtLocal: '2026-12-13T10:00',
      reminderTopic: 'خطة الحملة الجديدة',
      reminderMessage: 'صباح الخير يا فندم، حضرتك كنت قايلي امبارح إننا هنفكر النهارده في الـ campaign الجديدة. نعمل إيه؟',
      reminderAck: 'تمام، هفكّر حضرتك بكرة الساعة 10 الصبح.',
    });
    const result = await handler.tryHandle(ceoMessage('m1', 'بكرة نفكر في الحملة الجديدة'));
    expect(result?.decision.action).toBe('reply');
    expect(result?.decision.replyText).toBe('تمام، هفكّر حضرتك بكرة الساعة 10 الصبح.');
    expect(prompts[0]).toContain('Saturday 2026-12-12 21:30 (Africa/Cairo)');
    expect(sent).toHaveLength(0);
    const [reminder] = store.reminders.listPending();
    expect(reminder?.dueAt).toBe(Date.UTC(2026, 11, 13, 8, 0));
    expect(reminder?.ceoChatId).toBe(CEO);
    // A retried turn for the same message does not add a second reminder.
    await handler.tryHandle(ceoMessage('m1', 'بكرة نفكر في الحملة الجديدة'));
    expect(store.reminders.listPending()).toHaveLength(1);
    store.close();
  });

  it('asks for a time instead of guessing when the model gives none or a past one', async () => {
    const { store, handler } = setup({ isExecutiveCommand: false, isReminder: true, remindAtLocal: '2026-12-12T09:00', reminderTopic: 'x', reminderMessage: 'y' });
    const result = await handler.tryHandle(ceoMessage('m2', 'فكرني'));
    expect(result?.decision.replyText).toContain('إمتى');
    expect(store.reminders.listPending()).toHaveLength(0);
    store.close();
  });

  it('cancels an open reminder the CEO asks to drop', async () => {
    const { store } = setup({});
    const reminder = store.reminders.add({ ceoChatId: CEO, topic: 'العميل', message: 'm', dueAt: NOW + 3_600_000, sourceMessageId: 's1' }, NOW);
    const cancelling = new CeoCommandHandler({
      store, memoryStore: memoryDouble(), now: () => NOW,
      provider: llmProviderFromGeminiStub({ generateContent: async () => ({ text: JSON.stringify({ isExecutiveCommand: false, isReminder: true, cancelReminderId: reminder.id, reminderAck: 'لغيته' }) }) }),
      sendDirectMessage: async () => undefined, publishSse: () => undefined,
    });
    expect((await cancelling.tryHandle(ceoMessage('m3', 'انسى موضوع العميل')))?.decision.replyText).toBe('لغيته');
    expect(store.reminders.listPending()).toHaveLength(0);
    store.close();
  });

  it('opens the conversation with the CEO when due, once, under a fixed logical ID', async () => {
    const store = new CeoExecutiveSettingsStore(':memory:');
    store.updateSettings({ ceoPhone: '+201092677269', timeZone: 'Africa/Cairo' });
    const reminder = store.reminders.add({ ceoChatId: CEO, topic: 'الحملة', message: 'حضرتك كنت قايلي امبارح…', dueAt: NOW + 60_000, sourceMessageId: 's1' }, NOW);
    const sent: Array<{ chatId: string; text: string; logicalId: string }> = [];
    const memory = memoryDouble();
    const autopilot = new FollowUpAutopilot({
      store, memoryStore: memory, publishSse: () => undefined,
      sendDirectMessage: async (chatId, text, logicalId) => { sent.push({ chatId, text, logicalId }); },
    });
    await autopilot.tick(NOW);
    expect(sent).toHaveLength(0);
    await autopilot.tick(NOW + 120_000);
    await autopilot.tick(NOW + 600_000);
    expect(sent).toEqual([{ chatId: CEO, text: 'حضرتك كنت قايلي امبارح…', logicalId: `ceo_reminder:${reminder.id}` }]);
    expect(memory.chats.get(CEO)?.agentMode).toBe('autopilot');
    expect(store.reminders.get(reminder.id)?.status).toBe('sent');
    store.close();
  });

  it('retries a failed delivery and gives up after the limit', async () => {
    const store = new CeoExecutiveSettingsStore(':memory:');
    const reminder = store.reminders.add({ ceoChatId: CEO, topic: 't', message: 'm', dueAt: NOW + 1, sourceMessageId: 's1' }, NOW);
    let calls = 0;
    const autopilot = new FollowUpAutopilot({
      store, memoryStore: memoryDouble(), publishSse: () => undefined,
      sendDirectMessage: async () => { calls++; throw new Error('blocked'); },
    });
    for (let i = 1; i <= MAX_REMINDER_ATTEMPTS + 2; i++) await autopilot.tick(NOW + i * 300_000);
    expect(calls).toBe(MAX_REMINDER_ATTEMPTS);
    expect(store.reminders.get(reminder.id)?.status).toBe('cancelled');
    store.close();
  });
});

describe('CEO phone format', () => {
  it('refuses a local number without its country code, which could never match a WhatsApp ID', () => {
    const store = new CeoExecutiveSettingsStore(':memory:');
    expect(() => store.updateSettings({ ceoPhone: '01111104875' })).toThrow(/country code/);
    store.updateSettings({ ceoPhone: '+201000000077' });
    expect(store.isVerifiedCeoSender('201000000077@s.whatsapp.net')).toBe(true);
    store.close();
  });
});
