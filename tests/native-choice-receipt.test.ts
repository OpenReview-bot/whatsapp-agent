import { expect, test } from 'bun:test';
import { MemoryStore } from '../src/domain/memory-store';
import { toNativeChoiceReceipt } from '../src/domain/interactive-message';
import type { ChatMessage } from '../src/domain/types';

const jid = '201000001234@s.whatsapp.net';
const baseline = {
  id: 'wamid.selection', chatId: jid, sender: jid, text: 'Blue',
  timestamp: 1700000000000, isFromMe: false, type: 'text', replyToId: 'wamid.prompt',
} satisfies ChatMessage;

test('only a matched native button or list tap produces an advisory receipt', () => {
  const tap = { status: 'matched', tapKind: 'button_reply', selectedId: 'blue_1', selectedTitle: 'Blue', promptIntentId: 'intent', promptMessageId: 'wamid.prompt' } as const;
  expect(toNativeChoiceReceipt(tap)).toEqual({ kind: 'button_reply', optionId: 'blue_1' });
  expect(toNativeChoiceReceipt({ ...tap, tapKind: 'text_fallback' })).toBeUndefined();
  expect(toNativeChoiceReceipt({ ...tap, status: 'expired_prompt' })).toBeUndefined();
  expect(toNativeChoiceReceipt({ ...tap, promptMessageId: undefined })).toBeUndefined();
  expect(toNativeChoiceReceipt({ ...tap, selectedId: 'blue\n1' })).toBeUndefined();
});

test('preserves the stable selection across replay but never schedules assistant work', () => {
  const store = new MemoryStore({ dataDir: ':memory:', dbPath: ':memory:' });
  try {
    const nativeChoice = { kind: 'button_reply', optionId: 'blue_1' } as const;
    const result = store.saveInboundMessageWithJob({ ...baseline, nativeChoice }, { createJob: true, trackLifecycle: true });
    expect(result).toMatchObject({ isNew: true, created: false, reopened: false, firstInboundClaimed: false });
    expect(result.job).toBeUndefined();
    expect(store.getMessage(jid, baseline.id)).toMatchObject({ text: 'Blue', nativeChoice, replyToId: 'wamid.prompt' });
    const replay = store.saveInboundMessageWithJob({ ...baseline, text: 'Something different' }, { createJob: true });
    expect(replay).toMatchObject({ isNew: false, created: false });
    expect(replay.job).toBeUndefined();
    expect(replay.message).toMatchObject({ text: 'Blue', nativeChoice });
    expect(store.getChat(jid)?.unreadCount).toBe(1);
    expect(store.deleteChat(jid)).toBe(true);
    expect(store.getMessage(jid, baseline.id)).toBeUndefined();
  } finally {
    store.close();
  }
});

test('a normal quoted reply stays job eligible; advisory metadata cannot be added to outgoing rows', () => {
  const store = new MemoryStore({ dataDir: ':memory:', dbPath: ':memory:' });
  try {
    const normal = store.saveInboundMessageWithJob(baseline, { createJob: true });
    expect(normal.job).toBeDefined();
    expect(normal.message?.nativeChoice).toBeUndefined();
    const fromOwner: ChatMessage = { ...baseline, id: 'wamid.outgoing', isFromMe: true, nativeChoice: { kind: 'button_reply', optionId: 'blue_1' } };
    expect(() => store.saveInboundMessageWithJob(fromOwner, { createJob: true })).toThrow('Invalid native choice receipt');
    expect(store.getMessage(jid, fromOwner.id)).toBeUndefined();
  } finally {
    store.close();
  }
});
