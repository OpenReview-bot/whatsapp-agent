// #228 slice 1: the cockpit as the browser suite sees it. Isolated QA only: the real application
// entry point on a throwaway data directory, a synthetic WhatsApp socket and no outbound calls.
// One inbound chat is seeded so the inbox, the thread and its dialogs have something to show.
import { createFableWhatsAppAgent } from '../../src/index';
import { FakeSocketEvents } from '../../tests/fixtures/fake-socket-events';
import type { WhatsAppSocketPort } from '../../src/transport/whatsapp-socket';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const port = Number(process.env.COCKPIT_FIXTURE_PORT ?? '41731');
if (!Number.isInteger(port) || port <= 1024 || port === 3000) throw new Error('COCKPIT_FIXTURE_PORT must be a free port above 1024, not 3000');
const token = process.env.COCKPIT_FIXTURE_TOKEN ?? crypto.randomUUID();
const dataDir = mkdtempSync(join(tmpdir(), 'cockpit-browser-'));
const account = '12025550100@s.whatsapp.net';
const customer = '12025550123@s.whatsapp.net';
const ev = new FakeSocketEvents();

const agent = await createFableWhatsAppAgent({
  dataDir,
  autoConnect: false,
  runtimeProfile: 'CORE_MINIMAL',
  dashboardToken: token,
  baileys: {
    socketFactory: (): WhatsAppSocketPort => ({
      ev,
      user: { id: account },
      authState: { creds: { registered: true } },
      end: async () => undefined,
      sendMessage: async () => { throw new Error('Outbound forbidden in the cockpit fixture'); },
      sendPresenceUpdate: async () => undefined,
      requestPairingCode: async () => { throw new Error('Pairing forbidden in the cockpit fixture'); },
      signalRepository: { lidMapping: { getPNForLID: async () => null, getLIDForPN: async () => null } },
    }),
    authStateFactory: async () => ({ state: { creds: { registered: true } }, saveCreds: async () => undefined }),
    versionProvider: async () => ({ version: [2, 3000, 0] as [number, number, number] }),
  },
});

if (agent.whatsappClient) {
  await agent.whatsappClient.start();
  await ev.emit('connection.update', { connection: 'open' });
  await ev.emit('messages.upsert', {
    type: 'notify',
    messages: [{
      key: { id: 'cockpit-fixture-1', remoteJid: customer, fromMe: false },
      messageTimestamp: Math.floor(Date.now() / 1000),
      pushName: 'Nour Customer',
      message: { conversation: 'Hello, is the order ready?' },
    }],
  });
}

const server = Bun.serve({
  hostname: '127.0.0.1',
  port,
  fetch(req) {
    if (new URL(req.url).pathname === '/__cockpit_fixture') return Response.json({ fixture: 'cockpit-browser', token });
    return agent.app.fetch(req);
  },
});
console.log(`COCKPIT_FIXTURE_PORT=${server.port}`);

async function stop(): Promise<void> {
  await server.stop(true);
  agent.burstAccumulator.destroy();
  try {
    await agent.shutdown();
  } finally {
    agent.unregisterLifecycle();
    rmSync(dataDir, { recursive: true, force: true });
  }
}
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    void (async () => {
      await stop();
      process.exit(0);
    })();
  });
}
