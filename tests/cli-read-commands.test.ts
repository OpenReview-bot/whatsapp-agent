import { describe, expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  formatWatchLine,
  projectChat,
  projectMessage,
  readEventCursor,
  writeEventCursor,
} from '../src/cli-read-commands';
import type { ChatSummary } from '../src/domain/types';
import type { MessageSearchHit } from '../src/domain/message-search';

describe('cli read commands (#1055 part 3)', () => {
  test('chat projection drops phone and last message text', () => {
    const chat: ChatSummary = {
      id: 'chat-1',
      name: 'Ahmed',
      phoneNumber: '+201001234567',
      unreadCount: 2,
      lastMessage: 'secret customer text',
      lastTimestamp: 123,
      isGroup: false,
      agentMode: 'copilot',
    };
    const projected = projectChat(chat);
    expect(projected).toEqual({
      id: 'chat-1',
      name: 'Ahmed',
      unreadCount: 2,
      lastTimestamp: 123,
      isGroup: false,
      agentMode: 'copilot',
    });
    expect(JSON.stringify(projected)).not.toContain('201001234567');
    expect(JSON.stringify(projected)).not.toContain('secret');
  });

  test('message projection bounds the excerpt and drops sender JID', () => {
    const hit: MessageSearchHit = {
      messageId: 'm1',
      id: 'm1',
      chatId: 'chat-1',
      senderJid: '201001234567@s.whatsapp.net',
      sender: '201001234567@s.whatsapp.net',
      from: '201001234567@s.whatsapp.net',
      senderName: 'Ahmed',
      nameSource: 'chat',
      provenance: { origin: 'customer', chatId: 'chat-1', messageId: 'm1' },
      timestamp: '2026-12-30T00:00:00.000Z',
      timestampMs: 0,
      isFromMe: false,
      type: 'text',
      text: 'x'.repeat(300),
      mediaAvailable: false,
      edited: false,
      deleted: false,
      historical: false,
    };
    const projected = projectMessage(hit);
    expect(projected.excerpt.length).toBeLessThanOrEqual(161);
    expect(JSON.stringify(projected)).not.toContain('whatsapp.net');
  });

  test('cursor file round-trips and invalid files fail explicitly', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-cursor-'));
    const path = join(dir, 'cursor.json');
    expect(readEventCursor(path)).toBeUndefined();
    writeEventCursor(path, 'evt-42');
    expect(readEventCursor(path)).toBe('evt-42');
    writeFileSync(path, '{"nope":true}');
    expect(() => readEventCursor(path)).toThrow('Invalid cursor file');
  });

  test('watch line is one NDJSON object without message text', () => {
    const line = formatWatchLine({ event: 'new_message', id: 'evt-1' }, 'new_message chat-1');
    expect(JSON.parse(line)).toEqual({ id: 'evt-1', event: 'new_message', summary: 'new_message chat-1' });
  });
});
