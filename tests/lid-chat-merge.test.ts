import { describe, expect, it } from 'bun:test';
import { MemoryStore } from '../src/domain/memory-store';
import type { ChatMessage, ChatSummary } from '../src/domain/types';
import { testDataDir } from './helpers/test-data-dir';

const LID = '133400000000001@lid';
const PHONE = '201000000077@s.whatsapp.net';

function chat(id: string, name: string, lastTimestamp: number, lastMessage: string): ChatSummary {
  return { id, name, unreadCount: 1, lastMessage, lastTimestamp, isGroup: false, agentMode: 'copilot' };
}

function message(id: string, chatId: string, text: string, timestamp: number): ChatMessage {
  return { id, chatId, sender: chatId, text, timestamp, isFromMe: false, type: 'text' };
}

describe('merging a LID chat into the chat under the phone number', () => {
  it('leaves one chat with the full history, the contact name and the owner mode', () => {
    const memory = new MemoryStore({ dataDir: testDataDir('lid-chat-merge') });
    memory.saveChat(chat(LID, 'Kaswara', 1000, 'old'));
    memory.addMessage(message('m1', LID, 'old', 1000));
    memory.saveChat({ ...chat(PHONE, '+201000000077', 2000, 'new'), agentMode: 'autopilot' });
    memory.addMessage(message('m2', PHONE, 'new', 2000));

    expect(memory.mergeChat(LID, PHONE)).toBe(true);

    expect(memory.listChats().map((c) => c.id)).toEqual([PHONE]);
    const merged = memory.getChat(PHONE);
    expect(merged?.name).toBe('Kaswara');
    expect(merged?.agentMode).toBe('copilot');
    expect(merged?.lastMessage).toBe('new');
    expect(memory.getMessages(PHONE, 10).map((m) => [m.id, m.sender])).toEqual([['m1', PHONE], ['m2', PHONE]]);
    // Nothing left to merge the second time.
    expect(memory.mergeChat(LID, PHONE)).toBe(false);
  });

  it('renames the LID chat when there is no chat under the number yet', () => {
    const memory = new MemoryStore({ dataDir: testDataDir('lid-chat-rename') });
    memory.saveChat(chat(LID, 'Kaswara', 1000, 'old'));
    memory.addMessage(message('m1', LID, 'old', 1000));
    expect(memory.mergeChat(LID, PHONE)).toBe(true);
    expect(memory.listChats().map((c) => [c.id, c.name])).toEqual([[PHONE, 'Kaswara']]);
    expect(memory.getMessages(PHONE, 10).length).toBe(1);
  });
});
