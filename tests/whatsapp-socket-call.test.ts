import { describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { WAMessage } from '@whiskeysockets/baileys';
import { FakeSocketEvents } from './fixtures/fake-socket-events';
import { WhatsAppSocketClient, type WhatsAppSocketPort } from '../src/transport/whatsapp-socket';
import type { NormalizedCallEvent } from '../src/transport/call-events';

// #500: the Baileys socket had no call listener at all. These tests pin the new
// 'call' subscription: events arrive normalized with canonical chat ids, malformed
// payloads are dropped safely, and rejectCall delegates to the live socket.

interface FakeCreds {
  registered: boolean;
  me: { id: string };
}

class FakeSocket implements WhatsAppSocketPort {
  readonly ev = new FakeSocketEvents();
  user = { id: '201000000000:5@s.whatsapp.net', name: 'Test' };
  readonly authState: WhatsAppSocketPort['authState'];
  readonly rejectedCalls: Array<{ callId: string; callFrom: string }> = [];
  constructor(creds: FakeCreds, withReject = true) {
    this.authState = { creds };
    if (!withReject) {
      Object.defineProperty(this, 'rejectCall', { value: undefined });
    }
  }
  async sendMessage(): Promise<WAMessage> { return { key: { id: 'out-1' } }; }
  async requestPairingCode(): Promise<string> { return 'code'; }
  async sendPresenceUpdate() {}
  async end() {}
  async rejectCall(callId: string, callFrom: string): Promise<void> {
    this.rejectedCalls.push({ callId, callFrom });
  }
}

const registeredCreds: FakeCreds = { registered: true, me: { id: '201000000000:5@s.whatsapp.net' } };
const PHONE = '201000000001@s.whatsapp.net';
const LID = '88481234567890@lid';
const T0 = 1_700_000_000_000;

function makeClient(withReject = true) {
  const sockets: FakeSocket[] = [];
  const sessionDir = mkdtempSync(join(tmpdir(), 'wa-call-'));
  const calls: NormalizedCallEvent[] = [];
  const client = new WhatsAppSocketClient({
    sessionDir,
    onCall: (event) => { calls.push(event); },
    socketFactory: () => {
      const sock = new FakeSocket(registeredCreds, withReject);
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
  return { client, sockets, calls, cleanup: () => rmSync(sessionDir, { recursive: true, force: true }) };
}

async function started(withReject = true) {
  const ctx = makeClient(withReject);
  await ctx.client.start();
  const sock = ctx.sockets[0];
  if (!sock) throw new Error('Expected socket');
  await sock.ev.emit('connection.update', { connection: 'open' });
  return { ...ctx, sock };
}

describe('Baileys call listener (#500)', () => {
  it('delivers a normalized offer with the callerPn-resolved phone chat id', async () => {
    const { sock, calls, client, cleanup } = await started();
    try {
      await sock.ev.emit('call', [{
        id: 'call-9', from: LID, callerPn: '201000000001', chatId: LID,
        isVideo: true, isGroup: false, status: 'offer', date: new Date(T0), offline: false,
      }]);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        callId: 'call-9', chatId: PHONE, callFrom: LID, isVideo: true, status: 'offer', timestamp: T0,
      });
    } finally {
      await client.disconnect();
      cleanup();
    }
  });

  it('drops malformed call payloads without crashing or delivering them', async () => {
    const { sock, calls, client, cleanup } = await started();
    try {
      // Type-valid payloads our normalizer must still reject: empty or
      // oversized ids and a missing caller. (Non-record wire junk is covered
      // at the normalizeCallEvent unit level.)
      await sock.ev.emit('call', [
        { id: '', from: PHONE, chatId: PHONE, status: 'offer', date: new Date(T0), offline: false },
        { id: 'x'.repeat(500), from: PHONE, chatId: PHONE, status: 'offer', date: new Date(T0), offline: false },
        { id: 'call-x', from: '', chatId: PHONE, status: 'offer', date: new Date(T0), offline: false },
      ]);
      expect(calls).toHaveLength(0);
      // The loop survives: a well-formed event right after still lands.
      await sock.ev.emit('call', [{
        id: 'call-10', from: PHONE, chatId: PHONE, status: 'offer', date: new Date(T0), offline: false,
      }]);
      expect(calls).toHaveLength(1);
    } finally {
      await client.disconnect();
      cleanup();
    }
  });

  it('rejectCall delegates to the live socket with the raw caller jid', async () => {
    const { sock, client, cleanup } = await started();
    try {
      await client.rejectCall('call-9', LID);
      expect(sock.rejectedCalls).toEqual([{ callId: 'call-9', callFrom: LID }]);
    } finally {
      await client.disconnect();
      cleanup();
    }
  });

  it('rejectCall fails honestly when the socket port has no reject support', async () => {
    const { client, cleanup } = await started(false);
    try {
      expect(client.rejectCall('call-9', PHONE)).rejects.toThrow();
    } finally {
      await client.disconnect();
      cleanup();
    }
  });
});
