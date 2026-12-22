import { afterEach, describe, expect, it } from 'bun:test';
import { CeoExecutiveSettingsStore } from '../../src/agent/team-coordinator/executive/ceo-settings';
import { CeoCommandHandler } from '../../src/agent/team-coordinator/executive/ceo-command-handler';
import { FollowUpAutopilot } from '../../src/agent/team-coordinator/executive/followup-autopilot';
import { MemoryStore } from '../../src/domain/memory-store';
import { SendIntentService } from '../../src/domain/send-intent-service';
import type { ChatMessage } from '../../src/domain/types';
import { llmProviderFromGeminiStub } from '../helpers/fake-llm-provider';

const CEO = '201000000009@s.whatsapp.net';
const EMPLOYEE = '201000000002@s.whatsapp.net';
const opened: Array<{ close: () => void }> = [];
afterEach(() => { for (const resource of opened.splice(0)) resource.close(); });

type Transport = () => Promise<{ messageId: string }>;
const accepts: Transport = async () => ({ messageId: `native-${crypto.randomUUID()}` });
const notConnected: Transport = async () => { throw Object.assign(new Error('socket down'), { code: 'WHATSAPP_NOT_CONNECTED' }); };
const ambiguous: Transport = async () => { throw new Error('socket closed mid-send'); };

function message(chatId: string, text: string): ChatMessage {
  return { id: `m-${crypto.randomUUID()}`, chatId, sender: chatId, text, timestamp: Date.now(), isFromMe: false, type: 'text' };
}

/** A CEO command in approval mode, with a real memory store and a transport the test can swap. */
async function approvalModeCommand() {
  const store = new CeoExecutiveSettingsStore(':memory:');
  store.updateSettings({ ceoPhone: '+201000000009', executionMode: 'approval', autoFollowUpEnabled: true });
  const memoryStore = new MemoryStore({ dataDir: ':memory:' });
  opened.push(store, memoryStore);
  const forwarded: string[] = [];
  const published: unknown[] = [];
  let modelCall = 0;
  const handler = new CeoCommandHandler({
    store,
    memoryStore,
    provider: llmProviderFromGeminiStub({
      generateContent: async () => ({
        text: JSON.stringify(modelCall++ === 0
          ? { isExecutiveCommand: true, targetPhone: '+201000000002', employeeName: 'Sara', messageToSend: 'Hi Sara, where is the deck?', taskSummary: 'Q1 deck' }
          : { intent: 'done' }),
      }),
    }),
    sendDirectMessage: async (chatId) => { forwarded.push(chatId); },
    publishSse: () => {},
  });
  // #447: the target number is CEO-sourced (roster or the CEO's own words).
  const confirmation = await handler.tryHandle(message(CEO, 'follow up with Sara on the Q1 deck at +201000000002'));
  const [draft] = memoryStore.getPendingDrafts();
  if (!draft) throw new Error('Expected the command draft');
  let transport = accepts;
  const delivery = new SendIntentService({ memoryStore, sendText: () => transport(), maxAttempts: 2, retryBaseMs: 0 });
  const autopilot = new FollowUpAutopilot({
    store,
    memoryStore,
    sendDirectMessage: async () => {},
    publishSse: (event, data) => { published.push({ event, data }); },
  });
  const useTransport = (next: Transport) => { transport = next; };
  return { store, memoryStore, handler, delivery, autopilot, draft, confirmation, forwarded, published, useTransport };
}

describe('executive follow-ups in approval mode', () => {
  it('tells the CEO tracking starts once the draft is sent, and starts none before', async () => {
    const f = await approvalModeCommand();
    expect(f.confirmation?.decision.replyText).toContain('التتبع');
    await f.autopilot.tick();
    expect(f.store.getFollowUpThread(EMPLOYEE)).toBeUndefined();
  });

  it('keeps a message from the employee out of the customer lanes while the draft waits', async () => {
    const f = await approvalModeCommand();
    const decision = await f.handler.tryHandle(message(EMPLOYEE, 'hi, any news?'));
    expect(decision?.decision).toMatchObject({ action: 'ignore', intent: 'executive_staff_message' });
    expect(f.forwarded).toEqual([]);
  });

  it('starts tracking once the approved draft is sent, so the employee\'s reply reaches the CEO', async () => {
    const f = await approvalModeCommand();
    await f.delivery.approveDraft(f.draft.id);

    await f.handler.tryHandle(message(EMPLOYEE, 'done, sent it'));
    expect(f.forwarded).toEqual([CEO]);
    // #305: the claim waits for the CEO's check instead of closing the task on the employee's word.
    expect(f.store.getFollowUpThread(EMPLOYEE)).toMatchObject({ status: 'active', state: 'awaiting_verification', taskSummary: 'Q1 deck', ceoChatId: CEO });
  });

  it('starts tracking on the next autopilot round and tells the dashboard', async () => {
    const f = await approvalModeCommand();
    await f.delivery.approveDraft(f.draft.id);
    await f.autopilot.tick();
    expect(f.store.getFollowUpThread(EMPLOYEE)?.status).toBe('active');
    expect(f.published).toContainEqual({ event: 'chat_updated', data: { chatId: EMPLOYEE } });
  });

  it('starts one thread however often the sent draft is seen', async () => {
    const f = await approvalModeCommand();
    await f.delivery.approveDraft(f.draft.id);
    await f.autopilot.tick();
    f.store.updateFollowUpThreadState(EMPLOYEE, { nudgeCount: 2 });
    await f.autopilot.tick();
    await f.handler.tryHandle(message(CEO, 'any update?'));
    expect(f.store.getFollowUpThread(EMPLOYEE)?.nudgeCount).toBe(2);
  });

  it('starts tracking when an owner retry goes out later from the queue', async () => {
    const f = await approvalModeCommand();
    f.useTransport(ambiguous);
    const approved = await f.delivery.approveDraft(f.draft.id);
    const uncertainId = approved.result?.intent.id ?? '';
    f.useTransport(notConnected);
    await f.delivery.retryUncertain(uncertainId, 'retry-1');
    expect(f.memoryStore.getDraft(f.draft.id)?.status).toBe('approved');
    await f.autopilot.tick();
    expect(f.store.getFollowUpThread(EMPLOYEE)).toBeUndefined();

    f.useTransport(accepts);
    await f.delivery.dispatchDue(Date.now() + 120_000);
    await f.autopilot.tick();
    expect(f.store.getFollowUpThread(EMPLOYEE)?.status).toBe('active');
  });

  it('hands the chat back to the customer lanes when the approved send failed for good', async () => {
    const f = await approvalModeCommand();
    f.useTransport(notConnected);
    await f.delivery.approveDraft(f.draft.id);
    const [exhausted] = await f.delivery.dispatchDue(Date.now() + 120_000);
    expect(exhausted?.intent.state).toBe('failed');
    expect(await f.handler.tryHandle(message(EMPLOYEE, 'hi, any news?'))).toBeNull();
    expect(f.store.getFollowUpThread(EMPLOYEE)).toBeUndefined();
  });

  it('hands the chat back when the retry of an unresolved send fails, since nothing else will be offered', async () => {
    const f = await approvalModeCommand();
    f.useTransport(ambiguous);
    const approved = await f.delivery.approveDraft(f.draft.id);
    f.useTransport(notConnected);
    await f.delivery.retryUncertain(approved.result?.intent.id ?? '', 'retry-1');
    const [exhausted] = await f.delivery.dispatchDue(Date.now() + 120_000);
    expect(exhausted?.intent.state).toBe('failed');

    await f.autopilot.tick();
    expect(await f.handler.tryHandle(message(EMPLOYEE, 'hi, any news?'))).toBeNull();
  });

  it('counts the draft as sent when the first send is accepted late and its queued retry is cancelled', async () => {
    const f = await approvalModeCommand();
    f.memoryStore.updateDraftStatus(f.draft.id, 'approved');
    const ledger = f.memoryStore.getSendLedger();
    const send = { sourceRevision: 1, actionKind: 'text', chatId: EMPLOYEE, text: 'Hi Sara, where is the deck?', policyRevision: 1 } as const;
    const first = ledger.createIntent({ ...send, sourceKind: 'draft', sourceId: f.draft.id });
    const claimed = ledger.claim(first.id, 'worker', Date.now(), 1);
    ledger.recoverInterrupted(Date.now() + 10);
    const retry = ledger.createRetryIntent({ ...send, sourceKind: 'ui', sourceId: `retry:${first.id}:1`, parentIntentId: first.id });
    ledger.accepted(first.id, claimed?.attempt.id ?? '', 'native-late');
    expect(ledger.getIntent(retry.id)?.state).toBe('failed');

    expect(f.memoryStore.getDraftOutcome(f.draft.id)).toBe('sent');
  });

  it('starts no tracking when WhatsApp reports the sent draft as failed', async () => {
    const f = await approvalModeCommand();
    const approved = await f.delivery.approveDraft(f.draft.id);
    f.delivery.deliveryFailed(EMPLOYEE, approved.result?.intent.nativeMessageId ?? '');
    expect(f.memoryStore.getDraft(f.draft.id)?.status).toBe('sent');

    await f.autopilot.tick();
    expect(f.store.getFollowUpThread(EMPLOYEE)).toBeUndefined();
    expect(await f.handler.tryHandle(message(EMPLOYEE, 'hi, any news?'))).toBeNull();
  });

  it('hands the chat back to the customer lanes when the draft is rejected', async () => {
    const f = await approvalModeCommand();
    f.memoryStore.updateDraftStatus(f.draft.id, 'rejected');
    await f.autopilot.tick();
    expect(f.store.getFollowUpThread(EMPLOYEE)).toBeUndefined();
    expect(await f.handler.tryHandle(message(EMPLOYEE, 'hi, any news?'))).toBeNull();
  });
});
