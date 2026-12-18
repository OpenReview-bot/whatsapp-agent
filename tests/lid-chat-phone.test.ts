import { describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteStore } from '../src/domain/db';
import type { ChatMessage } from '../src/domain/types';

// A @lid or group id holds WhatsApp's internal number, not a phone. Storing it as the
// chat's phone makes the dashboard and CRM show a number nobody can call.
const inbound = (chatId: string, senderName?: string): ChatMessage => ({
  id: 'in-' + chatId, chatId, sender: chatId, senderName, text: 'السلام عليكم',
  timestamp: 1_700_000_010_000, isFromMe: false, type: 'text', status: 'delivered'
});

describe('chat summary phone from the chat id', () => {
  it('keeps the phone of a phone-number chat', () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    store.saveMessage(inbound('201001234567@s.whatsapp.net', 'Mona'));
    expect(store.getChat('201001234567@s.whatsapp.net')).toMatchObject({ name: 'Mona', phoneNumber: '+201001234567' });
    store.close();
  });

  it('never turns a @lid or group id into a phone number', () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    store.saveMessage(inbound('208123456789012@lid', 'Karim'));
    store.saveMessage(inbound('208999888777666@lid'));
    store.saveMessage(inbound('120363012345678901@g.us', 'Ahmed'));
    expect(store.getChat('208123456789012@lid')?.phoneNumber).toBeUndefined();
    expect(store.getChat('208999888777666@lid')?.phoneNumber).toBeUndefined();
    expect(store.getChat('208999888777666@lid')?.name).not.toBe('+208999888777666');
    expect(store.getChat('120363012345678901@g.us')?.phoneNumber).toBeUndefined();
    store.close();
  });

  it('hides an internal number that an earlier version saved as the phone', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wa-lid-'));
    const dbPath = join(dir, 'test.db');
    const store = new SqliteStore({ dbPath });
    const db = new Database(dbPath);
    try {
      db.run(`INSERT INTO chats (id, name, phone_number, unread_count, is_group, agent_mode)
        VALUES ('208123456789012@lid', 'Karim', '+208123456789012', 0, 0, 'copilot')`);
      db.run(`INSERT INTO chats (id, name, phone_number, unread_count, is_group, agent_mode)
        VALUES ('208555444333222@lid', 'Salma', '+201001234567', 0, 0, 'copilot')`);
      expect(store.getChat('208123456789012@lid')?.phoneNumber).toBeUndefined();
      expect(store.getChat('208555444333222@lid')?.phoneNumber).toBe('+201001234567');
    } finally {
      db.close();
      store.close();
      rmSync(dir, { recursive: true });
    }
  });
});
