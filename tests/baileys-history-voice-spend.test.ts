import { describe, expect, test } from 'bun:test';
import { Readable } from 'node:stream';
import { FakeSocketEvents } from './fixtures/fake-socket-events';
import type { WAMessage } from '@whiskeysockets/baileys';
import { BaileysInboundParser, type BaileysInboundParserHost } from '../src/transport/baileys-inbound-parser';
import type { WhatsAppSocketPort } from '../src/transport/whatsapp-socket-types';
import { AudioTranscriber } from '../src/ai/audio-transcriber';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

// #1056 slice 2: admission before spend. A voice note that arrives through history sync is
// stored with its label only: no download and no transcription call.

/** The parser only checks that a socket exists; nothing here is sent. */
class IdleSocket implements WhatsAppSocketPort {
  readonly ev = new FakeSocketEvents();
  readonly authState: WhatsAppSocketPort['authState'] = { creds: { registered: true } };
  async sendMessage(): Promise<WAMessage> { throw new Error('nothing is sent'); }
  async requestPairingCode(): Promise<string> { throw new Error('nothing is paired'); }
  async sendPresenceUpdate() {}
  async end() {}
}

function parserWithCounters() {
  const spent = { downloads: 0, transcriptions: 0 };
  const transcriber = new AudioTranscriber(llmProviderFromGeminiStub(async () => {
    spent.transcriptions += 1;
    return { text: JSON.stringify({ transcription: 'hello there' }) };
  }));
  const sock = new IdleSocket();
  const host: BaileysInboundParserHost = {
    sock,
    audioTranscriber: transcriber,
    mediaDownloader: async () => {
      spent.downloads += 1;
      return Readable.from([Buffer.from([1, 2, 3])]);
    },
    canonicalizeJid: async (jid: string) => jid,
    handleUpsertCorrection: async () => false,
    handlePollUpdateMessage: async () => {},
    unwrapMessage: (msg) => msg ?? null,
  };
  return { parser: new BaileysInboundParser(host), spent };
}

const voice = (id: string): WAMessage => ({
  key: { remoteJid: '201001234567@s.whatsapp.net', id, fromMe: false },
  messageTimestamp: 1_700_000_000,
  message: { audioMessage: { ptt: true, seconds: 3, fileLength: 3, mimetype: 'audio/ogg; codecs=opus' } },
});

describe('voice notes from history sync (#1056)', () => {
  test('a historical voice note is neither downloaded nor transcribed', async () => {
    const { parser, spent } = parserWithCounters();
    const outcome = await parser.parse(voice('h1'), true);
    expect(outcome.message?.type).toBe('audio');
    expect(outcome.message?.text).toBe('🎵 [رسالة صوتية]');
    expect(spent).toEqual({ downloads: 0, transcriptions: 0 });
  });

  test('a live voice note is still transcribed', async () => {
    const { parser, spent } = parserWithCounters();
    const outcome = await parser.parse(voice('l1'), false);
    expect(outcome.message?.text).toContain('hello there');
    expect(spent).toEqual({ downloads: 1, transcriptions: 1 });
  });
});
