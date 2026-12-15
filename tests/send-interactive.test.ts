import { afterEach, describe, expect, it } from 'bun:test';
import { MemoryStore } from '../src/domain/memory-store';
import { SendIntentService } from '../src/domain/send-intent-service';
import { MetaCloudNotSentError } from '../src/transport/meta-cloud-api';
import type { InteractivePayload } from '../src/domain/interactive-message';
import type { SendInteractiveIntentInput } from '../src/domain/send-ledger';

const stores: MemoryStore[] = [];
const makeStore = () => {
  const memory = new MemoryStore({ dataDir: ':memory:' });
  stores.push(memory);
  return memory;
};
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

const chatId = '201111111111@s.whatsapp.net';
const buttons: InteractivePayload = {
  kind: 'buttons',
  body: 'Confirm your order?',
  buttons: [{ id: 'confirm', title: 'Confirm' }, { id: 'cancel', title: 'Cancel' }]
};

const input = (overrides: Partial<SendInteractiveIntentInput> = {}): SendInteractiveIntentInput => ({
  sourceKind: 'ui',
  sourceId: 'interactive-1',
  sourceRevision: 1,
  actionKind: 'interactive',
  chatId,
  text: buttons.body,
  interactive: buttons,
  policyRevision: 1,
  ...overrides
});

describe('#418 interactive sends through the send ledger', () => {
  it('dispatches through the Meta interactive adapter and persists payload, native id and history', async () => {
    const memory = makeStore();
    const calls: Array<{ chatId: string; payload: InteractivePayload }> = [];
    const service = new SendIntentService({
      memoryStore: memory,
      sendText: async () => { throw new Error('text must not run'); },
      sendInteractive: async (to, payload) => { calls.push({ chatId: to, payload }); return { messageId: 'wamid.PROMPT1' }; }
    });
    const result = await service.sendInteractive(input());
    expect(result.intent.state).toBe('accepted');
    expect(result.intent.nativeMessageId).toBe('wamid.PROMPT1');
    expect(result.interactiveDelivery).toBe('interactive');
    expect(calls).toEqual([{ chatId, payload: buttons }]);
    // The durable intent carries the validated payload, not just the body text.
    const persisted = memory.getSendLedger().getIntent(result.intent.id);
    expect(persisted?.interactive).toEqual(buttons);
    // History shows the prompt with its choices, readable without native rendering.
    const message = memory.getMessage(chatId, 'wamid.PROMPT1');
    expect(message?.interactive).toEqual(buttons);
    expect(message?.text).toContain('Confirm your order?');
    expect(message?.text).toContain('Confirm');
    expect(message?.text).toContain('Cancel');
  });

  it('is idempotent per mutation id and conflicts on a changed payload', async () => {
    const memory = makeStore();
    let calls = 0;
    const service = new SendIntentService({
      memoryStore: memory,
      sendText: async () => ({ messageId: 'unused' }),
      sendInteractive: async () => ({ messageId: `wamid.P${++calls}` })
    });
    const first = await service.sendInteractive(input());
    const second = await service.sendInteractive(input());
    expect(second.intent.id).toBe(first.intent.id);
    expect(calls).toBe(1);
    await expect(service.sendInteractive(input({
      interactive: { ...buttons, buttons: [{ id: 'confirm', title: 'Yes!' }] }
    }))).rejects.toThrow(/conflict/i);
  });

  it('falls back to numbered text choices when the transport has no interactive adapter (Baileys)', async () => {
    const memory = makeStore();
    const sent: string[] = [];
    const service = new SendIntentService({
      memoryStore: memory,
      sendText: async (_to, text) => { sent.push(text); return { messageId: 'baileys-1' }; }
    });
    const result = await service.sendInteractive(input());
    expect(result.intent.state).toBe('accepted');
    expect(result.interactiveDelivery).toBe('text_fallback');
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('Confirm your order?');
    expect(sent[0]).toContain('1. Confirm');
    expect(sent[0]).toContain('2. Cancel');
  });

  it('rejects an invalid payload before any intent is persisted', async () => {
    const memory = makeStore();
    const service = new SendIntentService({
      memoryStore: memory,
      sendText: async () => ({ messageId: 'unused' }),
      sendInteractive: async () => ({ messageId: 'unused' })
    });
    await expect(service.sendInteractive(input({
      interactive: { kind: 'buttons', body: 'x', buttons: [] }
    }))).rejects.toThrow(/buttons/);
    expect(memory.getSendLedger().getBySource({
      sourceKind: 'ui', sourceId: 'interactive-1', sourceRevision: 1, actionKind: 'interactive'
    })).toBeUndefined();
  });

  it('a proven not-sent interactive (closed window) fails terminally instead of retrying', async () => {
    const memory = makeStore();
    let calls = 0;
    const service = new SendIntentService({
      memoryStore: memory,
      sendText: async () => ({ messageId: 'unused' }),
      sendInteractive: async () => { calls++; throw new MetaCloudNotSentError('window closed'); }
    });
    const result = await service.sendInteractive(input());
    expect(result.intent.state).toBe('failed');
    expect(calls).toBe(1);
    expect(memory.getSendLedger().getEvents(result.intent.id).map((e) => e.reason)).toContain('interactive_not_sent');
  });

  it('a disconnected fallback transport requeues for retry instead of failing', async () => {
    const memory = makeStore();
    const service = new SendIntentService({
      memoryStore: memory,
      sendText: async () => { throw Object.assign(new Error('offline'), { code: 'WHATSAPP_NOT_CONNECTED' }); },
      retryBaseMs: 1
    });
    const result = await service.sendInteractive(input());
    expect(result.intent.state).toBe('queued');
  });

  it('autopilot interactive sends are blocked when the chat left autopilot', async () => {
    const memory = makeStore();
    memory.setChatMode(chatId, 'human');
    const service = new SendIntentService({
      memoryStore: memory,
      sendText: async () => ({ messageId: 'unused' }),
      sendInteractive: async () => ({ messageId: 'unused' })
    });
    await expect(service.sendInteractive(input({ sourceKind: 'autopilot' }))).rejects.toThrow(/chat mode/);
  });
});

describe('#418 prompt lookup and tap resolution through the ledger', () => {
  async function sentPrompt(service: SendIntentService, sourceId: string) {
    return service.sendInteractive(input({ sourceId }));
  }

  it('resolves a tap against its originating prompt, then stale after a newer prompt', async () => {
    const memory = makeStore();
    let n = 0;
    const service = new SendIntentService({
      memoryStore: memory,
      sendText: async () => ({ messageId: 'unused' }),
      sendInteractive: async () => ({ messageId: `wamid.P${++n}` })
    });
    const first = await sentPrompt(service, 'prompt-1');
    const tap = { tapKind: 'button_reply' as const, selectedId: 'confirm', selectedTitle: 'Confirm' };
    const matched = service.resolveInteractiveTap(chatId, tap, 'wamid.P1', Date.now());
    expect(matched.status).toBe('matched');
    expect(matched.promptIntentId).toBe(first.intent.id);

    await sentPrompt(service, 'prompt-2');
    expect(service.resolveInteractiveTap(chatId, tap, 'wamid.P1', Date.now()).status).toBe('stale_prompt');
    expect(service.resolveInteractiveTap(chatId, tap, 'wamid.P2', Date.now()).status).toBe('matched');
    expect(service.resolveInteractiveTap(chatId, { ...tap, selectedId: 'nope' }, 'wamid.P2', Date.now()).status)
      .toBe('unknown_selection');
    expect(service.resolveInteractiveTap(chatId, tap, 'wamid.UNKNOWN', Date.now()).status).toBe('no_prompt');
  });

  it('resolves numeric and title text replies against the latest prompt only', async () => {
    const memory = makeStore();
    const service = new SendIntentService({
      memoryStore: memory,
      sendText: async () => ({ messageId: 'baileys-1' })
    });
    await service.sendInteractive(input());
    const now = Date.now();
    expect(service.resolveInteractiveTextReply(chatId, '2', now)?.selectedId).toBe('cancel');
    expect(service.resolveInteractiveTextReply(chatId, 'Confirm', now)?.selectedId).toBe('confirm');
    expect(service.resolveInteractiveTextReply(chatId, 'confirm', now)?.tapKind).toBe('text_fallback');
    expect(service.resolveInteractiveTextReply(chatId, 'hello there', now)).toBeUndefined();
    expect(service.resolveInteractiveTextReply('201999999999@s.whatsapp.net', '1', now)).toBeUndefined();
  });

  it('an expired prompt no longer resolves text replies', async () => {
    const memory = makeStore();
    const service = new SendIntentService({
      memoryStore: memory,
      sendText: async () => ({ messageId: 'baileys-1' })
    });
    await service.sendInteractive(input());
    const later = Date.now() + 24 * 60 * 60 * 1000 + 60_000;
    expect(service.resolveInteractiveTextReply(chatId, '1', later)).toBeUndefined();
    expect(service.resolveInteractiveTap(chatId,
      { tapKind: 'button_reply', selectedId: 'confirm', selectedTitle: 'Confirm' }, 'baileys-1', later).status)
      .toBe('expired_prompt');
  });

  it('approving a draft that holds a prompt sends choices, with the edited text as body', async () => {
    const memory = makeStore();
    memory.addMessage({
      id: 'in-1', chatId, sender: chatId, text: 'I want to order', timestamp: Date.now(),
      isFromMe: false, type: 'text'
    });
    memory.saveDraft({
      id: 'draft-418', chatId, incomingMessageId: 'in-1', incomingText: 'I want to order',
      proposedReply: buttons.body, interactive: buttons, reasoning: 'offer choices',
      confidence: 0.9, status: 'pending', createdAt: Date.now()
    });
    // The prompt survives the draft round-trip through SQLite.
    expect(memory.getDraft('draft-418')?.interactive).toEqual(buttons);
    const sent: InteractivePayload[] = [];
    const service = new SendIntentService({
      memoryStore: memory,
      sendText: async () => { throw new Error('text must not run'); },
      sendInteractive: async (_to, payload) => { sent.push(payload); return { messageId: 'wamid.DRAFT1' }; }
    });
    const approved = await service.approveDraft('draft-418', 'Confirm this order, please?');
    expect(approved.created).toBe(true);
    expect(approved.result?.intent.actionKind).toBe('interactive');
    expect(approved.result?.intent.state).toBe('accepted');
    expect(sent).toEqual([{ ...buttons, body: 'Confirm this order, please?' }]);
    expect(memory.getDraft('draft-418')?.status).toBe('sent');
  });

  it('persists an inbound tap selection on the stored message', async () => {
    const memory = makeStore();
    const service = new SendIntentService({
      memoryStore: memory,
      sendText: async () => ({ messageId: 'unused' }),
      sendInteractive: async () => ({ messageId: 'wamid.P1' })
    });
    await service.sendInteractive(input());
    const selection = service.resolveInteractiveTap(chatId,
      { tapKind: 'button_reply', selectedId: 'cancel', selectedTitle: 'Cancel' }, 'wamid.P1', Date.now());
    memory.addMessage({
      id: 'wamid.TAP1', chatId, sender: chatId, text: selection.selectedTitle,
      timestamp: Date.now(), isFromMe: false, type: 'text', replyToId: 'wamid.P1',
      interactiveSelection: selection
    });
    const stored = memory.getMessage(chatId, 'wamid.TAP1');
    expect(stored?.interactiveSelection).toEqual(selection);
    expect(stored?.replyToId).toBe('wamid.P1');
  });
});
