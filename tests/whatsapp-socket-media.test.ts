import { describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { WAMessage } from '@whiskeysockets/baileys';
import { FakeSocketEvents } from './fixtures/fake-socket-events';
import { WhatsAppSocketClient, type WhatsAppSocketPort } from '../src/transport/whatsapp-socket';

// #262: the outbound media paths (reaction, sticker, rich media) had no tests, and they are the ones
// where a wrong content shape reaches a customer. These drive the real client over a fake socket and
// assert the payload WhatsApp is actually handed.

interface FakeCreds {
  registered: boolean;
  me: { id: string };
}

class FakeSocket implements WhatsAppSocketPort {
  readonly ev = new FakeSocketEvents();
  sent: Array<{ jid: string; content: Record<string, unknown>; opts?: { quoted?: unknown } }> = [];
  user = { id: '201000000000:5@s.whatsapp.net', name: 'Test' };
  readonly authState: WhatsAppSocketPort['authState'];
  readonly presenceUpdates: Array<{ type: string; jid?: string }> = [];
  ended = false;
  /** When set, the next sendMessage answers without a key, the way a provider failure looks. */
  dropNextKey = false;

  constructor(creds: FakeCreds) {
    this.authState = { creds };
  }

  async sendMessage(jid: string, content: unknown, opts?: { quoted?: unknown }): Promise<WAMessage> {
    const record = typeof content === 'object' && content !== null ? Object.fromEntries(Object.entries(content)) : {};
    this.sent.push({ jid, content: record, opts });
    if (this.dropNextKey) {
      this.dropNextKey = false;
      return { key: {} };
    }
    return { key: { id: `out-${this.sent.length}` }, message: record };
  }
  async requestPairingCode(): Promise<string> { throw new Error('Unexpected pairing request'); }
  async sendPresenceUpdate(type: string, jid?: string) { this.presenceUpdates.push({ type, jid }); }
  async end() { this.ended = true; }
}

const registeredCreds: FakeCreds = { registered: true, me: { id: '201000000000:5@s.whatsapp.net' } };

function makeClient() {
  const sockets: FakeSocket[] = [];
  const sessionDir = mkdtempSync(join(tmpdir(), 'wa-media-'));
  const client = new WhatsAppSocketClient({
    sessionDir,
    socketFactory: () => {
      const sock = new FakeSocket(registeredCreds);
      sockets.push(sock);
      return sock;
    },
    authStateFactory: async () => ({
      state: { creds: registeredCreds, keys: { get: async () => ({}) } },
      saveCreds: async () => {}
    }),
    versionProvider: async () => ({ version: [2, 3000, 0] }),
    reconnectDelays: { baseMs: 5, maxMs: 20 }
  });
  return { client, sockets, cleanup: () => rmSync(sessionDir, { recursive: true, force: true }) };
}

async function startedClient() {
  const ctx = makeClient();
  await ctx.client.start();
  const sock = ctx.sockets[0];
  if (!sock) throw new Error('Expected socket');
  await sock.ev.emit('connection.update', { connection: 'open' });
  return { ...ctx, sock };
}

const CHAT = '201000000001@s.whatsapp.net';

describe('sending a reaction (#262)', () => {
  it('addresses the message it reacts to and answers the reaction id', async () => {
    const { client, sock, cleanup } = await startedClient();
    try {
      const result = await client.sendReaction(CHAT, 'inbound-1', '👍');
      expect(result.messageId).toBe('out-1');
      expect(sock.sent[0]?.jid).toBe(CHAT);
      expect(sock.sent[0]?.content).toEqual({ react: { text: '👍', key: { remoteJid: CHAT, id: 'inbound-1' } } });
    } finally {
      await client.disconnect();
      cleanup();
    }
  });

  it('fails loudly when the provider accepts the send without a message id', async () => {
    const { client, sock, cleanup } = await startedClient();
    try {
      sock.dropNextKey = true;
      expect(client.sendReaction(CHAT, 'inbound-1', '👍')).rejects.toThrow();
    } finally {
      await client.disconnect();
      cleanup();
    }
  });
});

describe('sending a sticker (#262)', () => {
  it('sends the bytes as a sticker and keeps the quote when replying', async () => {
    const { client, sock, cleanup } = await startedClient();
    try {
      await sock.ev.emit('messages.upsert', {
        type: 'notify',
        messages: [{
          key: { id: 'inbound-2', remoteJid: CHAT, fromMe: false },
          message: { conversation: 'hello' },
          messageTimestamp: 1_700_000_000
        }]
      });
      await new Promise((resolve) => setTimeout(resolve, 5));

      const bytes = new Uint8Array([1, 2, 3, 4]);
      const result = await client.sendSticker(CHAT, bytes, { replyToMessageId: 'inbound-2' });
      expect(result.messageId).toBeTruthy();
      const sent = sock.sent.at(-1);
      expect(sent?.content.sticker).toBeInstanceOf(Uint8Array);
      expect(sent?.opts?.quoted).toBeDefined();
    } finally {
      await client.disconnect();
      cleanup();
    }
  });

  it('refuses to send before the socket is open', async () => {
    const { client, cleanup } = makeClient();
    try {
      expect(client.sendSticker(CHAT, new Uint8Array([1]))).rejects.toThrow();
    } finally {
      cleanup();
    }
  });
});

describe('sending rich media (#262)', () => {
  it('shapes an image with its caption and mimetype', async () => {
    const { client, sock, cleanup } = await startedClient();
    try {
      await client.sendRichMedia(CHAT, { kind: 'image', buffer: new Uint8Array([9, 9]), caption: 'look', mimetype: 'image/png' });
      const content = sock.sent.at(-1)?.content;
      expect(content?.image).toBeInstanceOf(Uint8Array);
      expect(content?.caption).toBe('look');
      expect(content?.mimetype).toBe('image/png');
    } finally {
      await client.disconnect();
      cleanup();
    }
  });

  it('shapes a video without a caption, and a document with its file name', async () => {
    const { client, sock, cleanup } = await startedClient();
    try {
      await client.sendRichMedia(CHAT, { kind: 'video', buffer: Buffer.from([1, 2]) });
      const video = sock.sent.at(-1)?.content;
      expect(video?.video).toBeInstanceOf(Buffer);
      expect(video?.caption).toBeUndefined();

      await client.sendRichMedia(CHAT, {
        kind: 'document',
        buffer: Buffer.from([3, 4]),
        fileName: 'quote.pdf',
        mimetype: 'application/pdf'
      });
      const document = sock.sent.at(-1)?.content;
      expect(document?.fileName).toBe('quote.pdf');
      expect(document?.mimetype).toBe('application/pdf');
    } finally {
      await client.disconnect();
      cleanup();
    }
  });

  it('shows typing and then stops it around the send', async () => {
    const { client, sock, cleanup } = await startedClient();
    try {
      await client.sendRichMedia(CHAT, { kind: 'image', buffer: new Uint8Array([1]) });
      const types = sock.presenceUpdates.map((update) => update.type);
      expect(types).toContain('composing');
      expect(types).toContain('paused');
      expect(sock.presenceUpdates.every((update) => update.jid === CHAT)).toBe(true);
    } finally {
      await client.disconnect();
      cleanup();
    }
  });
});
