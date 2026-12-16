import { describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { WAMessage } from '@whiskeysockets/baileys';
import { FakeSocketEvents } from './fixtures/fake-socket-events';
import { WhatsAppSocketClient, type WhatsAppSocketPort } from '../src/transport/whatsapp-socket';

// #331: the agent marks the customer's message read before it starts typing, and a provider that cannot
// do it (or a failure) never blocks the reply.

interface FakeCreds {
  registered: boolean;
  me: { id: string };
}

class FakeSocket implements WhatsAppSocketPort {
  readonly ev = new FakeSocketEvents();
  user = { id: '201000000000:5@s.whatsapp.net', name: 'Test' };
  readonly authState: WhatsAppSocketPort['authState'];
  readonly reads: Array<Array<{ remoteJid: string; id: string; fromMe?: boolean }>> = [];
  failReads = false;
  withReadSupport = true;

  constructor(creds: FakeCreds, withReadSupport: boolean) {
    this.authState = { creds };
    this.withReadSupport = withReadSupport;
    if (withReadSupport) {
      this.readMessages = async (keys) => {
        if (this.failReads) throw new Error('read receipt rejected');
        this.reads.push(keys);
      };
    }
  }
  readMessages?: (keys: Array<{ remoteJid: string; id: string; fromMe?: boolean }>) => Promise<void>;

  async sendMessage(): Promise<WAMessage> {
    return { key: { id: 'out-1' }, message: { conversation: 'x' } };
  }
  async requestPairingCode(): Promise<string> { throw new Error('Unexpected pairing request'); }
  async sendPresenceUpdate() {}
  async end() {}
}

const creds: FakeCreds = { registered: true, me: { id: '201000000000:5@s.whatsapp.net' } };

function makeClient(withReadSupport = true) {
  const sockets: FakeSocket[] = [];
  const sessionDir = mkdtempSync(join(tmpdir(), 'wa-mark-read-'));
  const client = new WhatsAppSocketClient({
    sessionDir,
    socketFactory: () => {
      const sock = new FakeSocket(creds, withReadSupport);
      sockets.push(sock);
      return sock;
    },
    authStateFactory: async () => ({
      state: {
        creds,
        keys: {
          get: async () => ({})
        }
      },
      saveCreds: async () => {}
    }),
    versionProvider: async () => ({ version: [2, 3000, 0] }),
    reconnectDelays: { baseMs: 5, maxMs: 20 }
  });
  return { client, sockets, cleanup: () => rmSync(sessionDir, { recursive: true, force: true }) };
}

describe('marking an inbound message read (#331)', () => {
  it('asks the provider to read the customer message before the reply', async () => {
    const { client, sockets, cleanup } = makeClient();
    try {
      await client.start();
      const marked = await client.markRead('201111111111@s.whatsapp.net', 'inbound-1');
      expect(marked).toBe(true);
      expect(sockets[0]?.reads).toEqual([[{ remoteJid: '201111111111@s.whatsapp.net', id: 'inbound-1', fromMe: false }]]);
    } finally {
      cleanup();
    }
  });

  it('reports a provider without read receipts instead of failing the reply', async () => {
    const { client, cleanup } = makeClient(false);
    try {
      await client.start();
      expect(await client.markRead('201111111111@s.whatsapp.net', 'inbound-1')).toBe(false);
    } finally {
      cleanup();
    }
  });

  it('reports a rejected read receipt instead of throwing', async () => {
    const { client, sockets, cleanup } = makeClient();
    try {
      await client.start();
      if (sockets[0]) sockets[0].failReads = true;
      expect(await client.markRead('201111111111@s.whatsapp.net', 'inbound-1')).toBe(false);
    } finally {
      cleanup();
    }
  });
});
