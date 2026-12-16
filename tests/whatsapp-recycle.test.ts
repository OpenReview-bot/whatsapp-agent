import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WhatsAppSocketClient, type WhatsAppSocketPort } from '../src/transport/whatsapp-socket';

const roots: string[] = [];
afterEach(() => {
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true });
});

type Handler = (...args: never[]) => void;

function fakeSocket() {
  const handlers = new Map<string, Handler[]>();
  let ended = 0;
  const socket: WhatsAppSocketPort = {
    ev: {
      on: (event: string, handler: Handler) => {
        handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      },
      removeAllListeners: (event: string) => { handlers.delete(event); },
    } as WhatsAppSocketPort['ev'],
    authState: { creds: { registered: true } },
    user: { id: '15550001111:1@s.whatsapp.net', name: 'Test' },
    requestPairingCode: async () => '12345678',
    sendPresenceUpdate: async () => {},
    sendMessage: async () => ({ key: { id: 'm1' }, message: { conversation: 'x' } }) as never,
    end: async () => { ended++; },
  };
  return {
    socket,
    emit(event: string, ...args: unknown[]) {
      for (const handler of handlers.get(event) ?? []) (handler as (...a: unknown[]) => void)(...args);
    },
    get ended() { return ended; },
  };
}

function client() {
  const dir = mkdtempSync(join(tmpdir(), 'wa-recycle-'));
  roots.push(dir);
  const sockets: ReturnType<typeof fakeSocket>[] = [];
  let credsCleared = 0;
  const wa = new WhatsAppSocketClient({
    sessionDir: join(dir, 'session'),
    versionProvider: async () => ({ version: [2, 3000, 0] }),
    authStateFactory: async () => ({
      state: { creds: { registered: true }, keys: { clear: async () => { credsCleared++; } } },
      saveCreds: async () => {},
    }),
    socketFactory: () => {
      const fake = fakeSocket();
      sockets.push(fake);
      return fake.socket;
    },
  });
  return { wa, sockets, get credsCleared() { return credsCleared; } };
}

async function connect(wa: WhatsAppSocketClient, sockets: ReturnType<typeof fakeSocket>[]) {
  await wa.start();
  sockets.at(-1)?.emit('connection.update', { connection: 'open' });
  expect(wa.getState().state).toBe('connected');
}

describe('#451 socket recycle (mute watchdog transport leg)', () => {
  it('recycles a connected socket through the generation machinery without flushing credentials', async () => {
    const { wa, sockets, credsCleared } = client();
    await connect(wa, sockets);
    expect(sockets).toHaveLength(1);

    const recycled = await wa.recycle();
    expect(recycled).toBe(true);
    expect(sockets).toHaveLength(2);
    expect(sockets[0]?.ended).toBe(1);
    expect(credsCleared).toBe(0);
    expect(wa.getState().state).toBe('connecting');

    sockets.at(-1)?.emit('connection.update', { connection: 'open' });
    expect(wa.getState().state).toBe('connected');
    await wa.disconnect();
  });

  it('refuses to recycle in QR pairing state', async () => {
    const { wa, sockets } = client();
    await wa.start();
    sockets.at(-1)?.emit('connection.update', { qr: 'qr-payload' });
    // QR rendering is async; wait for the state to land.
    for (let i = 0; i < 50 && wa.getState().state !== 'qr_ready'; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(wa.getState().state).toBe('qr_ready');
    expect(await wa.recycle()).toBe(false);
    expect(sockets).toHaveLength(1);
    await wa.disconnect();
  });

  it('refuses to recycle after an explicit disconnect', async () => {
    const { wa, sockets } = client();
    await connect(wa, sockets);
    await wa.disconnect();
    expect(await wa.recycle()).toBe(false);
    expect(sockets).toHaveLength(1);
  });

  it('refuses to recycle a failed (terminal) session', async () => {
    const { wa, sockets } = client();
    await connect(wa, sockets);
    sockets.at(-1)?.emit('connection.update', {
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode: 403 } } },
    });
    expect(wa.getState().state).toBe('failed');
    expect(await wa.recycle()).toBe(false);
    await wa.disconnect();
  });

  it('tracks liveness: inbound, receipts and state-change times', async () => {
    const { wa, sockets } = client();
    await connect(wa, sockets);
    const before = wa.getLiveness();
    expect(before.state).toBe('connected');
    expect(before.connectedAt).not.toBeNull();
    expect(before.lastInboundAt).toBeNull();

    sockets.at(-1)?.emit('messages.upsert', {
      type: 'notify',
      messages: [{
        key: { remoteJid: '15550002222@s.whatsapp.net', id: 'in1', fromMe: false },
        message: { conversation: 'hello' },
        messageTimestamp: Math.floor(Date.now() / 1000),
      }],
    });
    sockets.at(-1)?.emit('messages.update', [{
      key: { remoteJid: '15550002222@s.whatsapp.net', id: 'out1', fromMe: true },
      update: { status: 3 },
    }]);
    // publishStatus canonicalizes asynchronously; give it a tick.
    await new Promise((resolve) => setTimeout(resolve, 20));
    const after = wa.getLiveness();
    expect(after.lastInboundAt).not.toBeNull();
    expect(after.lastReceiptAt).not.toBeNull();
    expect(after.stateChangedAt).toBeGreaterThanOrEqual(before.stateChangedAt);
    await wa.disconnect();
  });
});
