import { afterEach, describe, expect, it } from 'bun:test';
import { CeoExecutiveSettingsStore } from '../../src/agent/team-coordinator/executive/ceo-settings';
import { createExecutiveSenders } from '../../src/agent/team-coordinator/executive/executive-sender';
import { FollowUpAutopilot } from '../../src/agent/team-coordinator/executive/followup-autopilot';
import { MemoryStore } from '../../src/domain/memory-store';
import { SendIntentService } from '../../src/domain/send-intent-service';

// WA-AUDIT-24 (#254): an executive message sent once is never sent again on a retry.
const EMPLOYEE = '201000000001@s.whatsapp.net';
const CEO_CHAT = '201000000009@s.whatsapp.net';
/** 07:30 UTC = 09:30 Cairo, outside quiet hours. */
const NOW = Date.UTC(2026, 11, 11, 7, 30);

const closers: Array<{ close(): void }> = [];
afterEach(() => {
  for (const item of closers.splice(0)) item.close();
});

function setup() {
  const memory = new MemoryStore({ dataDir: ':memory:' });
  const store = new CeoExecutiveSettingsStore(':memory:');
  closers.push(memory, store);
  memory.setChatMode(EMPLOYEE, 'autopilot');
  memory.setChatMode(CEO_CHAT, 'autopilot');
  const transport: { chatId: string; text: string }[] = [];
  let policyVersion = 1;
  const service = new SendIntentService({
    memoryStore: memory,
    sendText: async (chatId, text) => {
      transport.push({ chatId, text });
      return { messageId: `native-${transport.length}` };
    },
  });
  const senders = createExecutiveSenders({
    getService: () => service,
    getLedger: () => memory.getSendLedger(),
    policyRevision: () => policyVersion,
  });
  store.updateSettings({ executionMode: 'direct', autoFollowUpEnabled: true, nudgeIntervalsMinutes: [60, 60], digestTimes: ['18:00'], timeZone: 'Africa/Cairo' });
  store.upsertFollowUpThread({ chatId: EMPLOYEE, employeeName: 'Sara', taskSummary: 'Campaign B copy', ceoChatId: CEO_CHAT, nextNudgeAt: NOW - 1000 }, NOW - 60_000);
  const autopilot = (target: CeoExecutiveSettingsStore = store) => new FollowUpAutopilot({
    store: target, memoryStore: { saveDraft: () => {}, getDraftOutcome: () => 'waiting' as const }, publishSse: () => {}, now: () => NOW,
    sendDirectMessage: senders.sendText,
  });
  return { memory, store, transport, senders, autopilot, setPolicy: (v: number) => { policyVersion = v; } };
}

/** A store whose thread update fails once, like a crash right after the send was accepted. */
function crashOnFirstUpdate(store: CeoExecutiveSettingsStore): CeoExecutiveSettingsStore {
  let crashed = false;
  return new Proxy(store, {
    get(target, prop, receiver) {
      if (prop === 'updateFollowUpThreadState' && !crashed) {
        return () => { crashed = true; throw new Error('process killed'); };
      }
      const value: unknown = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

async function failureOf(work: Promise<unknown>): Promise<string> {
  try {
    await work;
    return 'resolved';
  } catch (error) {
    return error instanceof Error ? error.message : 'non-error rejection';
  }
}

describe('executive sends are idempotent per logical message (#254)', () => {
  it('does not send a due nudge again after a crash between the send and the state update', async () => {
    const { store, transport, autopilot } = setup();
    expect(await failureOf(autopilot(crashOnFirstUpdate(store)).tick())).toBe('process killed');
    expect(transport).toHaveLength(1);
    expect(store.getFollowUpThread(EMPLOYEE)?.nudgeCount).toBe(0);

    // After the restart the same nudge is still due.
    expect((await autopilot().tick()).nudged).toBe(1);
    expect(transport).toHaveLength(1);
    expect(store.getFollowUpThread(EMPLOYEE)?.nudgeCount).toBe(1);
  });

  it('sends the next nudge and a new task as new messages', async () => {
    const { store, transport, autopilot } = setup();
    await autopilot().tick();
    store.updateFollowUpThreadState(EMPLOYEE, { nextNudgeAt: NOW - 1000 }, NOW);
    await autopilot().tick();
    expect(transport).toHaveLength(2);

    // A new task on the same chat restarts at nudge 1 and must still reach the employee.
    store.upsertFollowUpThread({ chatId: EMPLOYEE, taskSummary: 'Landing page', ceoChatId: CEO_CHAT, nextNudgeAt: NOW - 1000 }, NOW);
    await autopilot().tick();
    expect(transport).toHaveLength(3);
    expect(transport[2]?.text).toContain('Landing page');
  });

  it('keeps the first recording when the wording changed before the retry', async () => {
    const { senders, transport, setPolicy } = setup();
    await senders.sendText(CEO_CHAT, 'Digest v1', 'digest:2026-12-11-18:00:ceo');
    setPolicy(2);
    await senders.sendText(CEO_CHAT, 'Digest v2', 'digest:2026-12-11-18:00:ceo');
    expect(transport.map((t) => t.text)).toEqual(['Digest v1']);
  });

  it('refuses a send without a logical ID', async () => {
    const { senders, transport } = setup();
    expect(await failureOf(senders.sendText(CEO_CHAT, 'Hi', ' '))).toMatch(/logical message ID/);
    expect(transport).toHaveLength(0);
  });
});

// #260 slice 3: a chat governed by the team fence never gets an ordinary executive draft.
describe('team-governed chats in approval mode', () => {
  it('sends a linked follow-up nudge through the sender (the team approval) instead of drafting it', async () => {
    const memory = new MemoryStore({ dataDir: ':memory:' });
    const store = new CeoExecutiveSettingsStore(':memory:');
    closers.push(memory, store);
    store.updateSettings({ executionMode: 'approval', autoFollowUpEnabled: true, nudgeIntervalsMinutes: [60, 60], digestTimes: ['18:00'], timeZone: 'Africa/Cairo' });
    store.upsertFollowUpThread({ chatId: EMPLOYEE, employeeName: 'Sara', taskSummary: 'Campaign B copy', ceoChatId: CEO_CHAT, nextNudgeAt: NOW - 1000 }, NOW - 60_000);
    const sent: string[] = [];
    const drafts: string[] = [];
    const build = (governed: boolean) => new FollowUpAutopilot({
      store, memoryStore: { saveDraft: (draft) => { drafts.push(draft.id); }, getDraftOutcome: () => 'waiting' as const },
      publishSse: () => {}, now: () => NOW, teamGovernedChat: () => governed,
      sendDirectMessage: async (_chatId, _text, logicalId) => { sent.push(logicalId); },
    });
    await build(true).tick();
    expect(sent).toHaveLength(1);
    expect(drafts).toHaveLength(0);
  });

  it('still drafts in approval mode when the chat is not governed', async () => {
    const memory = new MemoryStore({ dataDir: ':memory:' });
    const store = new CeoExecutiveSettingsStore(':memory:');
    closers.push(memory, store);
    store.updateSettings({ executionMode: 'approval', autoFollowUpEnabled: true, nudgeIntervalsMinutes: [60, 60], digestTimes: ['18:00'], timeZone: 'Africa/Cairo' });
    store.upsertFollowUpThread({ chatId: EMPLOYEE, employeeName: 'Sara', taskSummary: 'Campaign B copy', ceoChatId: CEO_CHAT, nextNudgeAt: NOW - 1000 }, NOW - 60_000);
    const sent: string[] = [];
    const drafts: string[] = [];
    await new FollowUpAutopilot({
      store, memoryStore: { saveDraft: (draft) => { drafts.push(draft.id); }, getDraftOutcome: () => 'waiting' as const },
      publishSse: () => {}, now: () => NOW, teamGovernedChat: () => false,
      sendDirectMessage: async (_chatId, _text, logicalId) => { sent.push(logicalId); },
    }).tick();
    expect(sent).toHaveLength(0);
    expect(drafts).toHaveLength(1);
  });

  it('refuses to approve an executive draft for a governed chat and leaves it pending', async () => {
    const memory = new MemoryStore({ dataDir: ':memory:' });
    closers.push(memory);
    memory.setChatMode(EMPLOYEE, 'autopilot');
    let calls = 0;
    const service = new SendIntentService({ memoryStore: memory, teamGovernedChat: (chatId) => chatId === EMPLOYEE,
      sendText: async () => ({ messageId: `native-${++calls}` }) });
    memory.saveDraft({ id: 'exec-d1', chatId: EMPLOYEE, incomingMessageId: 'autopilot_1', incomingText: '[nudge]', proposedReply: 'Any update?',
      reasoning: 'r', confidence: 0.9, createdAt: NOW, status: 'pending', executive: { purpose: 'nudge', employeeChatId: EMPLOYEE } });
    expect(await service.approveDraft('exec-d1')).toEqual({ created: false, teamGoverned: true });
    expect(memory.getDraft('exec-d1')?.status).toBe('pending');
    expect(calls).toBe(0);
  });
});
