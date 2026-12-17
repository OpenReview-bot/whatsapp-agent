import { describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { WAMessage } from '@whiskeysockets/baileys';
import { FakeSocketEvents } from './fixtures/fake-socket-events';
import {
  MAX_QR_CYCLES,
  MAX_RECONNECT_ATTEMPTS,
  WhatsAppSocketClient,
  type WhatsAppSocketPort
} from '../src/transport/whatsapp-socket';

/** The parts of a pairing snapshot these tests read. */
interface Snapshot {
  state: string;
  error?: string | null;
  connectedUser?: { id: string; name?: string; phone?: string };
}

// #262: what the client does when the connection drops. These branches decide whether a transient
// blip recovers by itself, whether a revoked session is retried (it must not be), and whether the
// owner is told that a human has to act.

interface FakeCreds {
  registered: boolean;
  me: { id: string };
}

class FakeSocket implements WhatsAppSocketPort {
  readonly ev = new FakeSocketEvents();
  user = { id: '201000000000:5@s.whatsapp.net', name: 'Test' };
  readonly authState: WhatsAppSocketPort['authState'];
  ended = false;
  constructor(creds: FakeCreds) {
    this.authState = { creds };
  }
  async sendMessage(): Promise<WAMessage> { return { key: { id: 'out-1' } }; }
  async requestPairingCode(): Promise<string> { return 'PAIR-CODE'; }
  async sendPresenceUpdate() {}
  async end() { this.ended = true; }
}

const registeredCreds: FakeCreds = { registered: true, me: { id: '201000000000:5@s.whatsapp.net' } };

function makeClient(creds: FakeCreds = registeredCreds) {
  const sockets: FakeSocket[] = [];
  const states: Snapshot[] = [];
  const sessionDir = mkdtempSync(join(tmpdir(), 'wa-reconnect-'));
  const client = new WhatsAppSocketClient({
    sessionDir,
    onStateChange: (snapshot) => { states.push({ state: snapshot.state, error: snapshot.error, connectedUser: snapshot.connectedUser }); },
    socketFactory: () => {
      const sock = new FakeSocket(creds);
      sockets.push(sock);
      return sock;
    },
    authStateFactory: async () => ({
      state: { creds, keys: { get: async () => ({}) } },
      saveCreds: async () => {}
    }),
    versionProvider: async () => ({ version: [2, 3000, 0] }),
    reconnectDelays: { baseMs: 5, maxMs: 15 }
  });
  return { client, sockets, states, cleanup: () => rmSync(sessionDir, { recursive: true, force: true }) };
}

async function started(creds: FakeCreds = registeredCreds) {
  const ctx = makeClient(creds);
  await ctx.client.start();
  const sock = ctx.sockets[0];
  if (!sock) throw new Error('Expected socket');
  await sock.ev.emit('connection.update', { connection: 'open' });
  return { ...ctx, sock };
}

function closeUpdate(statusCode: number) {
  // The client reads the provider status code off the disconnect error.
  const error = Object.assign(new Error('connection closed'), { output: { statusCode } });
  return { connection: 'close' as const, lastDisconnect: { error, date: new Date() } };
}

const lastState = (states: Snapshot[]) => states.at(-1)?.state;

describe('a transient drop reconnects on its own (#262)', () => {
  it('reports connecting and opens a fresh socket', async () => {
    const { sock, sockets, states, client, cleanup } = await started();
    try {
      await sock.ev.emit('connection.update', closeUpdate(428));
      expect(lastState(states)).toBe('connecting');
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(sockets.length).toBeGreaterThan(1);
      expect(sock.ended).toBe(true);
    } finally {
      await client.disconnect();
      cleanup();
    }
  });

  it('gives up after the retry budget and tells the owner to act', async () => {
    const { sockets, states, client, cleanup } = await started();
    try {
      // Every close is transient, and each retry opens a new socket, which we then drop.
      for (let attempt = 0; attempt <= MAX_RECONNECT_ATTEMPTS; attempt += 1) {
        const current = sockets.at(-1);
        if (!current) throw new Error('Expected a socket');
        await current.ev.emit('connection.update', closeUpdate(428));
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
      const failed = states.find((snapshot) => snapshot.state === 'failed');
      expect(failed).toBeDefined();
      expect(failed?.error).toContain('Owner action required');
    } finally {
      await client.disconnect();
      cleanup();
    }
  });
});

describe('a connection that must not be retried (#262)', () => {
  it('fails and asks for the owner when the provider forbids the session', async () => {
    const { sock, sockets, states, client, cleanup } = await started();
    try {
      await sock.ev.emit('connection.update', closeUpdate(403));
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(lastState(states)).toBe('failed');
      expect(sockets.length).toBe(1);
    } finally {
      await client.disconnect();
      cleanup();
    }
  });

  it('purges the session when the device is logged out', async () => {
    const { sock, states, client, cleanup } = await started();
    try {
      await sock.ev.emit('connection.update', closeUpdate(401));
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(lastState(states)).toBe('disconnected');
    } finally {
      await client.disconnect();
      cleanup();
    }
  });

  it('stays disconnected when the owner disconnects, with no retry', async () => {
    const { sockets, states, client, cleanup } = await started();
    try {
      await client.disconnect();
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(lastState(states)).toBe('disconnected');
      expect(sockets.length).toBe(1);
    } finally {
      cleanup();
    }
  });
});

describe('pairing that keeps cycling (#262)', () => {
  it('restarts on a routine QR cycle, and gives up once the budget is spent', async () => {
    const { sock, states, client, cleanup } = await started({ registered: false, me: { id: '' } });
    try {
      await sock.ev.emit('connection.update', closeUpdate(515));
      expect(lastState(states)).toBe('connecting');

      for (let cycle = 0; cycle < MAX_QR_CYCLES; cycle += 1) {
        await sock.ev.emit('connection.update', closeUpdate(515));
      }
      const failed = states.find((snapshot) => snapshot.state === 'failed');
      expect(failed?.error).toContain('QR restart budget exhausted');
    } finally {
      await client.disconnect();
      cleanup();
    }
  });
});

describe('a connection that opens (#262)', () => {
  it('reports the connected account', async () => {
    const { states, client, cleanup } = await started();
    try {
      const connected = states.find((snapshot) => snapshot.state === 'connected');
      expect(connected?.connectedUser).toMatchObject({
        id: '201000000000:5@s.whatsapp.net',
        phone: '201000000000'
      });
    } finally {
      await client.disconnect();
      cleanup();
    }
  });
});
