import { afterEach, describe, expect, it } from 'bun:test';
import { CeoExecutiveSettingsStore } from '../../src/agent/team-coordinator/executive/ceo-settings';
import { FollowUpAutopilot } from '../../src/agent/team-coordinator/executive/followup-autopilot';

// #302: the digest reported history. It must show what changed since the previous digest
// and what is still waiting on the CEO, and the nudge loop must not be starved by its cap.
const CEO_PHONE = '201000000009';
const CEO_CHAT = `${CEO_PHONE}@s.whatsapp.net`;
const DIGEST_SLOT = '10:00';
const DAY = 86_400_000;
// 10:05 on 2026-12-15, inside the 10:00 digest window.
const NOW = new Date(2026, 11, 15, 10, 5, 0).getTime();

const stores: CeoExecutiveSettingsStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

function makeStore(settings: Parameters<CeoExecutiveSettingsStore['updateSettings']>[0] = {}) {
  const store = new CeoExecutiveSettingsStore(':memory:');
  stores.push(store);
  store.updateSettings({
    ceoPhone: CEO_PHONE,
    digestTimes: [DIGEST_SLOT],
    autoFollowUpEnabled: false,
    quietStartHour: 23,
    quietEndHour: 7,
    ...settings,
  }, NOW - 40 * DAY);
  return store;
}

function makeAutopilot(store: CeoExecutiveSettingsStore, sent: Array<{ chatId: string; text: string }>) {
  return new FollowUpAutopilot({
    store,
    memoryStore: { saveDraft: () => {}, getDraftOutcome: () => 'waiting' as const },
    sendDirectMessage: async (chatId, text) => { sent.push({ chatId, text }); },
    publishSse: () => {},
    now: () => NOW,
  });
}

function digestText(sent: Array<{ chatId: string; text: string }>): string {
  const digest = sent.find((m) => m.chatId === CEO_CHAT);
  return digest?.text ?? '';
}

describe('FollowUpAutopilot digest time window (#302)', () => {
  it('reports a task completed before the previous digest only once, not in every later digest', async () => {
    const store = makeStore();
    store.upsertFollowUpThread({ chatId: '201000000001@s.whatsapp.net', employeeName: 'Sara', taskSummary: 'Q1 deck', ceoChatId: CEO_CHAT }, NOW - 5 * DAY);
    store.updateFollowUpThreadState('201000000001@s.whatsapp.net', { status: 'completed', state: 'completed', nextNudgeAt: null }, NOW - 5 * DAY);
    // Completed inside the window since the previous digest.
    store.upsertFollowUpThread({ chatId: '201000000003@s.whatsapp.net', employeeName: 'Nour', taskSummary: 'Pricing sheet', ceoChatId: CEO_CHAT }, NOW - 3 * 3_600_000);
    store.updateFollowUpThreadState('201000000003@s.whatsapp.net', { status: 'completed', state: 'completed', nextNudgeAt: null }, NOW - 3 * 3_600_000);
    // Something still open, so a digest is sent at all.
    store.upsertFollowUpThread({ chatId: '201000000004@s.whatsapp.net', employeeName: 'Hala', taskSummary: 'Vendor call', ceoChatId: CEO_CHAT }, NOW - 2 * 3_600_000);
    store.updateSettings({ lastDigestAt: NOW - DAY }, NOW - DAY);

    const sent: Array<{ chatId: string; text: string }> = [];
    const result = await makeAutopilot(store, sent).tick();

    expect(result.digestSent).toBe(true);
    const digest = digestText(sent);
    expect(digest).toContain('Pricing sheet');
    expect(digest).not.toContain('Q1 deck');
  });

  // #302 review: acknowledging one escalation must not silence the next one. The employee replies,
  // the thread leaves escalation, and a later escalation is a new decision for the CEO.
  it('shows a task again when it escalates a second time after an acknowledgement', () => {
    const store = makeStore();
    const chatId = '201000000003@s.whatsapp.net';
    store.upsertFollowUpThread({ chatId, employeeName: 'Omar', taskSummary: 'Vendor contract', ceoChatId: CEO_CHAT }, NOW - 2 * DAY);
    store.updateFollowUpThreadState(chatId, { state: 'escalated', nextNudgeAt: null }, NOW - 2 * DAY);
    expect(store.acknowledgeFollowUpThread(chatId, NOW - DAY)).toBe(true);
    expect(store.listDigestWindow(NOW - DAY, NOW).open.map((thread) => thread.taskSummary)).not.toContain('Vendor contract');

    store.updateFollowUpThreadState(chatId, { state: 'replied' }, NOW - 3_600_000);
    store.updateFollowUpThreadState(chatId, { state: 'escalated', nextNudgeAt: null }, NOW - 1_800_000);

    expect(store.listDigestWindow(NOW - DAY, NOW).open.map((thread) => thread.taskSummary)).toContain('Vendor contract');
  });

  it('drops an escalation from "needs your decision" once the CEO acknowledges it', async () => {
    const store = makeStore();
    store.upsertFollowUpThread({ chatId: '201000000002@s.whatsapp.net', employeeName: 'Omar', taskSummary: 'Vendor contract', ceoChatId: CEO_CHAT }, NOW - 2 * DAY);
    store.updateFollowUpThreadState('201000000002@s.whatsapp.net', { state: 'escalated', nextNudgeAt: null }, NOW - 2 * DAY);
    store.upsertFollowUpThread({ chatId: '201000000004@s.whatsapp.net', employeeName: 'Hala', taskSummary: 'Vendor call', ceoChatId: CEO_CHAT }, NOW - 2 * 3_600_000);
    store.updateSettings({ lastDigestAt: NOW - DAY }, NOW - DAY);

    const sent: Array<{ chatId: string; text: string }> = [];
    const autopilot = makeAutopilot(store, sent);
    await autopilot.tick();
    expect(digestText(sent)).toContain('Vendor contract');

    expect(store.acknowledgeFollowUpThread('201000000002@s.whatsapp.net', NOW)).toBe(true);
    // The next tick has to land inside a configured slot: outside one, nothing is sent and the
    // assertion below would pass without proving anything. The other escalation keeps the digest
    // non-empty, so the absence of the acknowledged one is a real absence.
    const nextSlot = NOW + DAY;
    const sentLater: Array<{ chatId: string; text: string }> = [];
    const later = new FollowUpAutopilot({
      store,
      memoryStore: { saveDraft: () => {}, getDraftOutcome: () => 'waiting' as const },
      sendDirectMessage: async (chatId, text) => { sentLater.push({ chatId, text }); },
      publishSse: () => {},
      now: () => nextSlot,
    });
    await later.tick();

    const laterDigest = sentLater.find((m) => m.chatId === CEO_CHAT)?.text ?? '';
    expect(laterDigest).not.toBe('');
    expect(laterDigest).toContain('Vendor call');
    expect(laterDigest).not.toContain('Vendor contract');
  });

  it('still nudges an old active thread when 60 newer threads exist', async () => {
    const store = makeStore({ ceoPhone: null, executionMode: 'direct', autoFollowUpEnabled: true, nudgeIntervalsMinutes: [60, 60] });
    const due = '201000000100@s.whatsapp.net';
    store.upsertFollowUpThread({ chatId: due, employeeName: 'Aged', taskSummary: 'Old task', ceoChatId: CEO_CHAT, nextNudgeAt: NOW - 60_000 }, NOW - 3 * DAY);
    for (let i = 0; i < 60; i++) {
      store.upsertFollowUpThread({
        chatId: `2010000002${String(i).padStart(2, '0')}@s.whatsapp.net`,
        employeeName: `Employee ${i}`,
        taskSummary: `Newer task ${i}`,
        ceoChatId: CEO_CHAT,
        nextNudgeAt: NOW + DAY,
      }, NOW - 60_000 + i);
    }

    const sent: Array<{ chatId: string; text: string }> = [];
    const result = await makeAutopilot(store, sent).tick();

    expect(result.nudged).toBe(1);
    expect(sent.map((m) => m.chatId)).toEqual([due]);
  });

  it('only acknowledges active escalated threads and leaves ordinary active threads in the digest', () => {
    const store = makeStore();
    const chatId = '201000000010@s.whatsapp.net';
    store.upsertFollowUpThread({ chatId, employeeName: 'Mona', taskSummary: 'Weekly report', ceoChatId: CEO_CHAT }, NOW - DAY);
    expect(store.acknowledgeFollowUpThread(chatId, NOW)).toBe(false);
    expect(store.listDigestWindow(NOW - DAY, NOW).open.map((t) => t.taskSummary)).toContain('Weekly report');

    store.updateFollowUpThreadState(chatId, { state: 'escalated', nextNudgeAt: null }, NOW - 1000);
    expect(store.acknowledgeFollowUpThread(chatId, NOW)).toBe(true);
    expect(store.listDigestWindow(NOW - DAY, NOW).open.map((t) => t.taskSummary)).not.toContain('Weekly report');
  });

  it('includes a completion at the exact lastDigestAt boundary without duplicating across windows', () => {
    const store = makeStore();
    const boundary = NOW - DAY;
    const chatId = '201000000011@s.whatsapp.net';
    store.upsertFollowUpThread({ chatId, employeeName: 'Tarek', taskSummary: 'Exact boundary task', ceoChatId: CEO_CHAT }, boundary - 60_000);
    store.updateFollowUpThreadState(chatId, { status: 'completed', state: 'completed', nextNudgeAt: null }, boundary);

    expect(store.listDigestWindow(boundary - DAY, boundary).completed.map((t) => t.taskSummary)).not.toContain('Exact boundary task');
    expect(store.listDigestWindow(boundary, NOW).completed.map((t) => t.taskSummary)).toContain('Exact boundary task');
  });

  it('caps oversized digests to 4096 characters and appends +N more when sections exceed 5 entries', async () => {
    const store = makeStore({ messageLocale: 'en', lastDigestAt: NOW - DAY });
    const longSummary = 'Detailed deliverable '.repeat(40);
    for (let i = 0; i < 7; i++) {
      store.upsertFollowUpThread({
        chatId: `2010000003${String(i).padStart(2, '0')}@s.whatsapp.net`,
        employeeName: `Member ${i}`,
        taskSummary: `${longSummary} #${i}`,
        ceoChatId: CEO_CHAT,
      }, NOW - 3_600_000 + i);
    }

    const sent: Array<{ chatId: string; text: string }> = [];
    const result = await makeAutopilot(store, sent).tick();

    expect(result.digestSent).toBe(true);
    const digest = digestText(sent);
    expect(digest.length).toBeLessThanOrEqual(4096);
    expect(digest).toContain('+2 more');
  });
});
