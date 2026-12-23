import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStore } from '../src/domain/memory-store';
import type { ChatMessage } from '../src/domain/types';

// A live inbound location pin, contact card, sticker or live-location start gets a reply job like
// any other customer message. The job ledger read the stored payload back with a type list that
// stopped at 'other', so creating the job threw inside the save transaction and the message was lost.

const CHAT = '201001234567@s.whatsapp.net';
const dirs: string[] = [];
const stores: MemoryStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempStore(): MemoryStore {
  const dir = mkdtempSync(join(tmpdir(), 'inbound-job-types-'));
  dirs.push(dir);
  const store = new MemoryStore({ dataDir: dir });
  stores.push(store);
  return store;
}

function inbound(id: string, extra: Partial<ChatMessage>): ChatMessage {
  return { id, chatId: CHAT, sender: CHAT, text: id, timestamp: 1_700_000_000_000, isFromMe: false, type: 'text', ...extra };
}

const cases: Array<[string, Partial<ChatMessage>]> = [
  ['location', { type: 'location', location: { latitude: 30.0444, longitude: 31.2357, name: 'Tahrir' } }],
  ['contact', { type: 'contact', contact: { displayName: 'Mona', phones: [{ phone: '+201000000001', waId: '201000000001' }] } }],
  ['sticker', { type: 'sticker' }],
  ['live-location', { type: 'live-location' }],
];

describe('inbound job payload types', () => {
  for (const [label, extra] of cases) {
    it(`stores a ${label} message with its reply job and reads the job back`, () => {
      const store = tempStore();
      const msg = inbound(`m-${label}`, extra);
      const persisted = store.saveInboundMessageWithJob(msg, { createJob: true, trackLifecycle: true });
      expect(persisted.created).toBe(true);
      expect(persisted.job?.payload.type).toBe(msg.type);
      expect(store.getMessage(CHAT, msg.id)?.type).toBe(msg.type);
    });
  }
});
