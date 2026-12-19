import { describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { WAMessage } from '@whiskeysockets/baileys';
import { LabelAssociationType } from '@whiskeysockets/baileys/lib/Types/LabelAssociation.js';
import { FakeSocketEvents } from './fixtures/fake-socket-events';
import { WhatsAppSocketClient, type WhatsAppSocketPort } from '../src/transport/whatsapp-socket';
import type { NormalizedLabelEvent } from '../src/transport/label-events';

// #502: the Baileys socket had no label listeners and no label writers. These
// tests pin the new subscriptions (normalized, canonical chat ids, malformed
// payloads dropped) and the writer delegation with honest unsupported errors.

interface FakeCreds {
  registered: boolean;
  me: { id: string };
}

class FakeSocket implements WhatsAppSocketPort {
  readonly ev = new FakeSocketEvents();
  user = { id: '201000000000:5@s.whatsapp.net', name: 'Test' };
  readonly authState: WhatsAppSocketPort['authState'];
  readonly labelWrites: Array<{ jid: string; id: string; name?: string; color?: number; deleted?: boolean }> = [];
  readonly chatLabelWrites: Array<{ op: 'add' | 'remove'; jid: string; labelId: string }> = [];
  constructor(creds: FakeCreds, withLabels = true) {
    this.authState = { creds };
    if (!withLabels) {
      Object.defineProperty(this, 'addLabel', { value: undefined });
      Object.defineProperty(this, 'addChatLabel', { value: undefined });
      Object.defineProperty(this, 'removeChatLabel', { value: undefined });
    }
  }
  async sendMessage(): Promise<WAMessage> { return { key: { id: 'out-1' } }; }
  async requestPairingCode(): Promise<string> { return 'code'; }
  async sendPresenceUpdate() {}
  async end() {}
  async addLabel(jid: string, labels: { id: string; name?: string; color?: number; deleted?: boolean }): Promise<void> {
    this.labelWrites.push({ jid, ...labels });
  }
  async addChatLabel(jid: string, labelId: string): Promise<void> {
    this.chatLabelWrites.push({ op: 'add', jid, labelId });
  }
  async removeChatLabel(jid: string, labelId: string): Promise<void> {
    this.chatLabelWrites.push({ op: 'remove', jid, labelId });
  }
}

const registeredCreds: FakeCreds = { registered: true, me: { id: '201000000000:5@s.whatsapp.net' } };
const PHONE = '201000000001@s.whatsapp.net';

function makeClient(withLabels = true) {
  const sockets: FakeSocket[] = [];
  const sessionDir = mkdtempSync(join(tmpdir(), 'wa-labels-'));
  const events: NormalizedLabelEvent[] = [];
  const client = new WhatsAppSocketClient({
    sessionDir,
    onLabelEvent: (event) => { events.push(event); },
    socketFactory: () => {
      const sock = new FakeSocket(registeredCreds, withLabels);
      sockets.push(sock);
      return sock;
    },
    authStateFactory: async () => ({
      state: { creds: registeredCreds, keys: { get: async () => ({}) } },
      saveCreds: async () => {},
    }),
    versionProvider: async () => ({ version: [2, 3000, 0] }),
    reconnectDelays: { baseMs: 5, maxMs: 20 },
  });
  return { client, sockets, events, cleanup: () => rmSync(sessionDir, { recursive: true, force: true }) };
}

async function started(withLabels = true) {
  const ctx = makeClient(withLabels);
  await ctx.client.start();
  const sock = ctx.sockets[0];
  if (!sock) throw new Error('Expected socket');
  await sock.ev.emit('connection.update', { connection: 'open' });
  return { ...ctx, sock };
}

describe('Baileys label listeners and writers (#502)', () => {
  it('delivers a normalized labels.edit event', async () => {
    const { sock, events, client, cleanup } = await started();
    try {
      await sock.ev.emit('labels.edit', { id: '7', name: 'VIP', color: 3, deleted: false });
      expect(events).toEqual([{ kind: 'label_edit', label: { id: '7', name: 'VIP', colorId: 3, deleted: false } }]);
    } finally {
      await client.disconnect();
      cleanup();
    }
  });

  it('delivers chat associations with canonical chat ids and drops message associations', async () => {
    const { sock, events, client, cleanup } = await started();
    try {
      await sock.ev.emit('labels.association', {
        type: 'add',
        association: { type: LabelAssociationType.Chat, chatId: PHONE, labelId: '7' },
      });
      await sock.ev.emit('labels.association', {
        type: 'add',
        association: { type: LabelAssociationType.Message, chatId: PHONE, messageId: 'm1', labelId: '7' },
      });
      expect(events).toEqual([{ kind: 'association', chatId: PHONE, labelId: '7', change: 'add' }]);
    } finally {
      await client.disconnect();
      cleanup();
    }
  });

  it('drops malformed label payloads without crashing the loop', async () => {
    const { sock, events, client, cleanup } = await started();
    try {
      await sock.ev.emit('labels.edit', { id: '', name: 'VIP', color: 3, deleted: false });
      await sock.ev.emit('labels.edit', { id: '8', name: 'Gold', color: 1, deleted: false });
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ kind: 'label_edit', label: { id: '8', name: 'Gold' } });
    } finally {
      await client.disconnect();
      cleanup();
    }
  });

  it('upsertWhatsAppLabel delegates with the account jid and the label body', async () => {
    const { sock, client, cleanup } = await started();
    try {
      await client.upsertWhatsAppLabel({ id: '7', name: 'VIP', colorId: 3 });
      await client.upsertWhatsAppLabel({ id: '7', name: 'VIP', deleted: true });
      expect(sock.labelWrites).toEqual([
        { jid: '201000000000@s.whatsapp.net', id: '7', name: 'VIP', color: 3 },
        { jid: '201000000000@s.whatsapp.net', id: '7', name: 'VIP', deleted: true },
      ]);
    } finally {
      await client.disconnect();
      cleanup();
    }
  });

  it('addChatLabel/removeChatLabel delegate with the chat jid', async () => {
    const { sock, client, cleanup } = await started();
    try {
      await client.addChatLabel(PHONE, '7');
      await client.removeChatLabel(PHONE, '7');
      expect(sock.chatLabelWrites).toEqual([
        { op: 'add', jid: PHONE, labelId: '7' },
        { op: 'remove', jid: PHONE, labelId: '7' },
      ]);
    } finally {
      await client.disconnect();
      cleanup();
    }
  });

  it('label writers fail honestly when the socket port has no label support', async () => {
    const { client, cleanup } = await started(false);
    try {
      expect(client.upsertWhatsAppLabel({ id: '7', name: 'VIP' })).rejects.toThrow(/not supported/i);
      expect(client.addChatLabel(PHONE, '7')).rejects.toThrow(/not supported/i);
      expect(client.removeChatLabel(PHONE, '7')).rejects.toThrow(/not supported/i);
    } finally {
      await client.disconnect();
      cleanup();
    }
  });
});
