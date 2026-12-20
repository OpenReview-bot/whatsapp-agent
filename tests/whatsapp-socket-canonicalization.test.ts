import { describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { WAMessage } from '@whiskeysockets/baileys';
import { FakeSocketEvents } from './fixtures/fake-socket-events';
import { WhatsAppSocketClient, type WhatsAppMessageEditEvent, type WhatsAppSocketPort } from '../src/transport/whatsapp-socket';
import type { ChatMessage } from '../src/domain/types';

// #262: three things the owner would notice if they broke. A lid-addressed message has to become the
// person's phone chat, a wrapped message has to be read through its wrapper, and a reply has to carry
// what it quotes, including media.

interface FakeCreds {
  registered: boolean;
  me: { id: string };
}

class FakeSocket implements WhatsAppSocketPort {
  readonly ev = new FakeSocketEvents();
  user = { id: '201000000000:5@s.whatsapp.net', name: 'Test' };
  readonly authState: WhatsAppSocketPort['authState'];
  readonly signalRepository?: WhatsAppSocketPort['signalRepository'];
  constructor(creds: FakeCreds, lidMapping?: (jid: string) => Promise<string | null>) {
    this.authState = { creds };
    if (lidMapping) {
      this.signalRepository = {
        lidMapping: {
          getPNForLID: lidMapping,
          getLIDForPN: async () => null
        }
      };
    }
  }
  async sendMessage(): Promise<WAMessage> { return { key: { id: 'out-1' } }; }
  async requestPairingCode(): Promise<string> { return 'code'; }
  async sendPresenceUpdate() {}
  async end() {}
}

const registeredCreds: FakeCreds = { registered: true, me: { id: '201000000000:5@s.whatsapp.net' } };
const PHONE = '201000000001@s.whatsapp.net';
const LID = '88481234567890@lid';

function makeClient(options: { lidMapping?: (jid: string) => Promise<string | null>; keyStore?: Record<string, string> } = {}) {
  const sockets: FakeSocket[] = [];
  const sessionDir = mkdtempSync(join(tmpdir(), 'wa-canon-'));
  const received: ChatMessage[] = [];
  const edits: WhatsAppMessageEditEvent[] = [];
  const client = new WhatsAppSocketClient({
    sessionDir,
    onMessage: (message) => { received.push(message); },
    onMessageEdit: (event) => { edits.push(event); },
    socketFactory: () => {
      const sock = new FakeSocket(registeredCreds, options.lidMapping);
      sockets.push(sock);
      return sock;
    },
    authStateFactory: async () => ({
      state: {
        creds: registeredCreds,
        keys: { get: async (_category: string, ids: string[]) => {
          const out: Record<string, string> = {};
          for (const id of ids) {
            const value = options.keyStore?.[id];
            if (value) out[id] = value;
          }
          return out;
        } }
      },
      saveCreds: async () => {}
    }),
    versionProvider: async () => ({ version: [2, 3000, 0] }),
    reconnectDelays: { baseMs: 5, maxMs: 20 }
  });
  return { client, sockets, received, edits, cleanup: () => rmSync(sessionDir, { recursive: true, force: true }) };
}

async function started(options: Parameters<typeof makeClient>[0] = {}) {
  const ctx = makeClient(options);
  await ctx.client.start();
  const sock = ctx.sockets[0];
  if (!sock) throw new Error('Expected socket');
  await sock.ev.emit('connection.update', { connection: 'open' });
  return { ...ctx, sock };
}

async function deliver(sock: FakeSocket, key: Record<string, unknown>, message: Record<string, unknown>) {
  await sock.ev.emit('messages.upsert', {
    type: 'notify',
    messages: [{ key: { id: 'in-1', fromMe: false, ...key }, message, messageTimestamp: 1_700_000_000 }]
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
}

describe('a message addressed by lid becomes the phone chat (#262)', () => {
  it('uses the phone WhatsApp paired with the lid', async () => {
    const { sock, received, client, cleanup } = await started();
    try {
      await deliver(sock, { remoteJid: LID, remoteJidAlt: PHONE }, { conversation: 'hello' });
      expect(received.at(-1)?.chatId).toBe(PHONE);
    } finally {
      await client.disconnect();
      cleanup();
    }
  });

  it('falls back to the stored mapping when the message carries no phone', async () => {
    const key = `${LID.slice(0, -'@lid'.length)}_reverse`;
    const { sock, received, client, cleanup } = await started({ keyStore: { [key]: '201000000001' } });
    try {
      await deliver(sock, { remoteJid: LID }, { conversation: 'hello' });
      expect(received.at(-1)?.chatId).toBe(PHONE);
    } finally {
      await client.disconnect();
      cleanup();
    }
  });

  it('asks the socket for a mapping learned this session when the store has none', async () => {
    const { sock, received, client, cleanup } = await started({ lidMapping: async () => PHONE });
    try {
      await deliver(sock, { remoteJid: LID }, { conversation: 'hello' });
      expect(received.at(-1)?.chatId).toBe(PHONE);
    } finally {
      await client.disconnect();
      cleanup();
    }
  });
});

describe('a wrapped message is read through its wrapper (#262)', () => {
  it('reads an ephemeral, a view-once and a document-with-caption message', async () => {
    const { sock, received, client, cleanup } = await started();
    try {
      await deliver(sock, { remoteJid: PHONE }, { ephemeralMessage: { message: { conversation: 'disappearing' } } });
      expect(received.at(-1)).toMatchObject({ text: 'disappearing', type: 'text' });

      await deliver(sock, { remoteJid: PHONE }, { viewOnceMessage: { message: { imageMessage: { caption: 'once' } } } });
      expect(received.at(-1)).toMatchObject({ text: '📷 once', type: 'image' });

      await deliver(sock, { remoteJid: PHONE }, { documentWithCaptionMessage: { message: { documentMessage: { fileName: 'a.pdf' } } } });
      expect(received.at(-1)).toMatchObject({ text: '📄 [ملف: a.pdf]', type: 'document' });
    } finally {
      await client.disconnect();
      cleanup();
    }
  });

  it('reads the new text of an edited message as a correction, not a new bubble (#495)', async () => {
    const { sock, received, edits, client, cleanup } = await started();
    try {
      await deliver(sock, { remoteJid: PHONE }, {
        editedMessage: { message: { protocolMessage: { editedMessage: { conversation: 'corrected' } } } }
      });
      // The corrected text arrives as an edit of the original message id;
      // it must not mint a second bubble the way the pre-#495 unwrap did.
      expect(edits.at(-1)).toMatchObject({ messageId: 'in-1', text: 'corrected' });
      expect(received).toHaveLength(0);
    } finally {
      await client.disconnect();
      cleanup();
    }
  });
});

const replyTo = (quoted: Record<string, unknown>) => ({
  extendedTextMessage: { text: 'see above', contextInfo: { stanzaId: 'earlier-1', quotedMessage: quoted } }
});

describe('what a reply quotes (#262)', () => {

  it('quotes text, image and audio with their kinds', async () => {
    const { sock, received, client, cleanup } = await started();
    try {
      await deliver(sock, { remoteJid: PHONE }, replyTo({ conversation: 'the original' }));
      expect(received.at(-1)?.quotedMessage).toMatchObject({ id: 'earlier-1', text: 'the original', type: 'text' });

      await deliver(sock, { remoteJid: PHONE }, replyTo({ imageMessage: { caption: 'chart' } }));
      expect(received.at(-1)?.quotedMessage).toMatchObject({ text: '📷 chart', type: 'image' });

      await deliver(sock, { remoteJid: PHONE }, replyTo({ imageMessage: {} }));
      expect(received.at(-1)?.quotedMessage).toMatchObject({ text: '📷 صورة', type: 'image' });

      await deliver(sock, { remoteJid: PHONE }, replyTo({ audioMessage: {} }));
      expect(received.at(-1)?.quotedMessage).toMatchObject({ text: '🎵 رسالة صوتية', type: 'audio' });

      await deliver(sock, { remoteJid: PHONE }, replyTo({ documentMessage: { fileName: 'quote.pdf' } }));
      expect(received.at(-1)?.quotedMessage).toMatchObject({ text: '📄 quote.pdf', type: 'document' });
    } finally {
      await client.disconnect();
      cleanup();
    }
  });

  it('quotes a video with and without a caption', async () => {
    const { sock, received, client, cleanup } = await started();
    try {
      await deliver(sock, { remoteJid: PHONE }, replyTo({ videoMessage: { caption: 'walkthrough' } }));
      expect(received.at(-1)?.quotedMessage).toMatchObject({ text: '🎥 walkthrough', type: 'video' });
      await deliver(sock, { remoteJid: PHONE }, replyTo({ videoMessage: {} }));
      expect(received.at(-1)?.quotedMessage).toMatchObject({ text: '🎥 فيديو', type: 'video' });
    } finally {
      await client.disconnect();
      cleanup();
    }
  });
});
