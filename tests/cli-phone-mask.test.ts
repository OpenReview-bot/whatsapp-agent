import { describe, expect, test } from 'bun:test';
import { maskChatId, maskPhoneName, wantsPhones } from '../src/cli-phone-mask';
import { projectChat, projectMessage } from '../src/cli-read-commands';
import type { ChatSummary } from '../src/domain/types';
import type { MessageSearchHit } from '../src/domain/message-search';

describe('phone masking in operator reads (#1060)', () => {
  test('a person chat id keeps only its last four digits', () => {
    expect(maskChatId('201001234567@s.whatsapp.net')).toBe('••••••••4567@s.whatsapp.net');
    expect(maskChatId('201001234567@c.us')).toBe('••••••••4567@c.us');
    expect(maskChatId('+201001234567')).toBe('+••••••••4567');
  });

  test('group ids and other ids are left alone', () => {
    expect(maskChatId('120363012345678901@g.us')).toBe('120363012345678901@g.us');
    expect(maskChatId('98765432101234@lid')).toBe('98765432101234@lid');
    expect(maskChatId('chat-1')).toBe('chat-1');
  });

  test('a name that is only a number is masked, a real name is not', () => {
    expect(maskPhoneName('+20 100 123 4567')).toBe('+••••••••4567');
    expect(maskPhoneName('Ahmed 2')).toBe('Ahmed 2');
  });

  test('chat and message projections mask by default and show phones on request', () => {
    const chat: ChatSummary = {
      id: '201001234567@s.whatsapp.net', name: '+201001234567', unreadCount: 0, isGroup: false, agentMode: 'copilot',
    };
    expect(JSON.stringify(projectChat(chat))).not.toContain('2010012');
    expect(projectChat(chat, { showPhones: true }).id).toBe('201001234567@s.whatsapp.net');
    const hit: MessageSearchHit = {
      messageId: 'm1', id: 'm1', chatId: '201001234567@s.whatsapp.net', chatName: '201001234567',
      senderJid: '201001234567@s.whatsapp.net', sender: '201001234567@s.whatsapp.net', from: '201001234567@s.whatsapp.net',
      senderName: 'Ahmed', nameSource: 'chat', provenance: { origin: 'customer', chatId: 'c', messageId: 'm1' },
      timestamp: '2026-12-31T00:00:00.000Z', timestampMs: 0, isFromMe: false, type: 'text', text: 'hello',
      mediaAvailable: false, edited: false, deleted: false, historical: false,
    };
    expect(JSON.stringify(projectMessage(hit))).not.toContain('2010012');
    expect(projectMessage(hit, { showPhones: true }).chatId).toBe('201001234567@s.whatsapp.net');
  });

  test('--show-phones is read from anywhere in the arguments', () => {
    expect(wantsPhones(['search', 'x', '--show-phones'])).toBe(true);
    expect(wantsPhones(['list'])).toBe(false);
  });
});

describe('whole message text on request (#1060)', () => {
  test('--raw keeps the whole text; the default stays a bounded excerpt', () => {
    const hit: MessageSearchHit = {
      messageId: 'm2', id: 'm2', chatId: 'chat-1', senderJid: 's', sender: 's', from: 's', senderName: 'A', nameSource: 'chat',
      provenance: { origin: 'customer', chatId: 'chat-1', messageId: 'm2' }, timestamp: '2026-12-31T00:00:00.000Z', timestampMs: 0,
      isFromMe: false, type: 'text', text: 'y'.repeat(300), mediaAvailable: false, edited: false, deleted: false, historical: false,
    };
    expect(projectMessage(hit).excerpt.length).toBe(161);
    expect(projectMessage(hit, { raw: true }).excerpt).toBe('y'.repeat(300));
  });
});
