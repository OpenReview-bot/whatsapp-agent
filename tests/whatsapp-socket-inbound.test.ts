import { describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import type { WAMessage } from '@whiskeysockets/baileys';
import { FakeSocketEvents } from './fixtures/fake-socket-events';
import { WhatsAppSocketClient, type WhatsAppSocketPort } from '../src/transport/whatsapp-socket';
import type { ChatMessage } from '../src/domain/types';
import { AudioTranscriber } from '../src/ai/audio-transcriber';
import { GeminiClient } from '../src/ai/gemini-client';

// #262: how an inbound message becomes a ChatMessage. The media branches decide what the assistant
// and the owner ever see of an image, a document or a voice note, and the audio caps decide whether
// a large file can take the process down.

interface FakeCreds {
  registered: boolean;
  me: { id: string };
}

class FakeSocket implements WhatsAppSocketPort {
  readonly ev = new FakeSocketEvents();
  user = { id: '201000000000:5@s.whatsapp.net', name: 'Test' };
  readonly authState: WhatsAppSocketPort['authState'];
  constructor(creds: FakeCreds) {
    this.authState = { creds };
  }
  async sendMessage(): Promise<WAMessage> { return { key: { id: 'out-1' } }; }
  async requestPairingCode(): Promise<string> { return 'code'; }
  async sendPresenceUpdate() {}
  async end() {}
}

const registeredCreds: FakeCreds = { registered: true, me: { id: '201000000000:5@s.whatsapp.net' } };

/** A real transcriber whose model answers with the given transcript. */
function transcriberSaying(text: string): AudioTranscriber {
  const gemini = new GeminiClient({ apiKey: 'test-key' });
  gemini.generateContent = async () => ({ text: JSON.stringify({ transcription: text }) });
  return new AudioTranscriber(gemini);
}
const CHAT = '201000000001@s.whatsapp.net';

function makeClient(options: { audioBytes?: number; transcriber?: { text: string }; downloadFails?: boolean } = {}) {
  const sockets: FakeSocket[] = [];
  const sessionDir = mkdtempSync(join(tmpdir(), 'wa-inbound-'));
  const received: ChatMessage[] = [];
  const reactions: Array<{ messageId: string; emoji: string }> = [];
  const client = new WhatsAppSocketClient({
    sessionDir,
    onMessage: (message) => { received.push(message); },
    onReaction: (reaction) => { reactions.push({ messageId: reaction.messageId, emoji: reaction.emoji }); },
    ...(options.transcriber ? { audioTranscriber: transcriberSaying(options.transcriber.text) } : {}),
    mediaDownloader: async () => {
      if (options.downloadFails) throw new Error('download refused');
      return Readable.from([Buffer.alloc(options.audioBytes ?? 8, 1)]);
    },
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
  return { client, sockets, received, reactions, cleanup: () => rmSync(sessionDir, { recursive: true, force: true }) };
}

async function started(options: Parameters<typeof makeClient>[0] = {}) {
  const ctx = makeClient(options);
  await ctx.client.start();
  const sock = ctx.sockets[0];
  if (!sock) throw new Error('Expected socket');
  await sock.ev.emit('connection.update', { connection: 'open' });
  return { ...ctx, sock };
}

async function deliver(sock: FakeSocket, message: Record<string, unknown>, extra: { id?: string; fromMe?: boolean } = {}) {
  await sock.ev.emit('messages.upsert', {
    type: 'notify',
    messages: [{
      key: { id: extra.id ?? 'in-1', remoteJid: CHAT, fromMe: extra.fromMe ?? false },
      message,
      messageTimestamp: 1_700_000_000
    }]
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
}

describe('an inbound image, video or document (#262)', () => {
  it('labels an image with its caption, and without one when there is none', async () => {
    const { sock, received, client, cleanup } = await started();
    try {
      await deliver(sock, { imageMessage: { caption: 'the new banner' } }, { id: 'img-1' });
      expect(received.at(-1)).toMatchObject({ type: 'image', text: '📷 the new banner' });
      await deliver(sock, { imageMessage: {} }, { id: 'img-2' });
      expect(received.at(-1)).toMatchObject({ type: 'image', text: '📷 [صورة]' });
    } finally {
      await client.disconnect();
      cleanup();
    }
  });

  it('labels a video and a document, falling back to the file name', async () => {
    const { sock, received, client, cleanup } = await started();
    try {
      await deliver(sock, { videoMessage: { caption: 'walkthrough' } }, { id: 'vid-1' });
      expect(received.at(-1)).toMatchObject({ type: 'video', text: '🎥 walkthrough' });
      await deliver(sock, { videoMessage: {} }, { id: 'vid-2' });
      expect(received.at(-1)).toMatchObject({ type: 'video', text: '🎥 [فيديو]' });
      await deliver(sock, { documentMessage: { fileName: 'quote.pdf' } }, { id: 'doc-1' });
      expect(received.at(-1)).toMatchObject({ type: 'document', text: '📄 [ملف: quote.pdf]' });
      await deliver(sock, { documentMessage: {} }, { id: 'doc-2' });
      expect(received.at(-1)).toMatchObject({ type: 'document', text: '📄 [ملف: مستند]' });
    } finally {
      await client.disconnect();
      cleanup();
    }
  });

  it('keeps the message being replied to', async () => {
    const { sock, received, client, cleanup } = await started();
    try {
      await deliver(sock, { extendedTextMessage: { text: 'about the quote', contextInfo: { stanzaId: 'earlier-1' } } }, { id: 'txt-1' });
      expect(received.at(-1)).toMatchObject({ type: 'text', text: 'about the quote', replyToId: 'earlier-1' });
    } finally {
      await client.disconnect();
      cleanup();
    }
  });
});

describe('an inbound voice note (#262)', () => {
  it('transcribes it when a transcriber is configured', async () => {
    const { sock, received, client, cleanup } = await started({ transcriber: { text: 'send the invoice' } });
    try {
      await deliver(sock, { audioMessage: { fileLength: 10, mimetype: 'audio/ogg' } }, { id: 'aud-1' });
      expect(received.at(-1)).toMatchObject({ type: 'audio', text: '🎵 [صوتي: send the invoice]' });
    } finally {
      await client.disconnect();
      cleanup();
    }
  });

  it('labels it without transcription when there is no transcriber', async () => {
    const { sock, received, client, cleanup } = await started();
    try {
      await deliver(sock, { audioMessage: { fileLength: 10 } }, { id: 'aud-2' });
      expect(received.at(-1)).toMatchObject({ type: 'audio', text: '🎵 [رسالة صوتية]' });
    } finally {
      await client.disconnect();
      cleanup();
    }
  });

  it('refuses a file that declares more than the 16MB cap without downloading it', async () => {
    let downloaded = false;
    const ctx = makeClient();
    const sessionDir = mkdtempSync(join(tmpdir(), 'wa-inbound-cap-'));
    const client = new WhatsAppSocketClient({
      sessionDir,
      onMessage: (message) => { ctx.received.push(message); },
      mediaDownloader: async () => { downloaded = true; return Readable.from([Buffer.alloc(4)]); },
      socketFactory: () => {
        const sock = new FakeSocket(registeredCreds);
        ctx.sockets.push(sock);
        return sock;
      },
      authStateFactory: async () => ({ state: { creds: registeredCreds, keys: { get: async () => ({}) } }, saveCreds: async () => {} }),
      versionProvider: async () => ({ version: [2, 3000, 0] }),
      reconnectDelays: { baseMs: 5, maxMs: 20 }
    });
    try {
      await client.start();
      const sock = ctx.sockets[0];
      if (!sock) throw new Error('Expected socket');
      await sock.ev.emit('connection.update', { connection: 'open' });
      await deliver(sock, { audioMessage: { fileLength: 17 * 1024 * 1024 } }, { id: 'aud-3' });
      expect(downloaded).toBe(false);
      expect(ctx.received.at(-1)).toMatchObject({ type: 'audio', text: '🎵 [رسالة صوتية - الحجم يتجاوز 16 ميجابايت]' });
    } finally {
      await client.disconnect();
      ctx.cleanup();
      rmSync(sessionDir, { recursive: true, force: true });
    }
  });

  it('still labels the note when the download fails', async () => {
    const { sock, received, client, cleanup } = await started({ downloadFails: true });
    try {
      await deliver(sock, { audioMessage: { fileLength: 10 } }, { id: 'aud-4' });
      expect(received.at(-1)).toMatchObject({ type: 'audio', text: '🎵 [رسالة صوتية]' });
    } finally {
      await client.disconnect();
      cleanup();
    }
  });
});

describe('messages that must not become bubbles (#262)', () => {
  it('reports a reaction without creating a message', async () => {
    const { sock, received, reactions, client, cleanup } = await started();
    try {
      await deliver(sock, { reactionMessage: { text: '👍', key: { id: 'target-1' } } }, { id: 'react-1' });
      expect(received.length).toBe(0);
      expect(reactions).toEqual([{ messageId: 'target-1', emoji: '👍' }]);
    } finally {
      await client.disconnect();
      cleanup();
    }
  });

  it('drops protocol traffic and empty text', async () => {
    const { sock, received, client, cleanup } = await started();
    try {
      await deliver(sock, { protocolMessage: { type: 0 } }, { id: 'proto-1' });
      await deliver(sock, { senderKeyDistributionMessage: {} }, { id: 'skdm-1' });
      await deliver(sock, { keepInChatMessage: {} }, { id: 'keep-1' });
      await deliver(sock, { pollUpdateMessage: {} }, { id: 'poll-1' });
      await deliver(sock, { conversation: '   ' }, { id: 'blank-1' });
      expect(received.length).toBe(0);
    } finally {
      await client.disconnect();
      cleanup();
    }
  });
});
