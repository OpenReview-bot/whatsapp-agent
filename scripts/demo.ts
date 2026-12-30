/**
 * #1054 Part 3: `bun run demo` — the real cockpit on a simulator transport.
 * Loopback-only, credential-free, seeded synthetic data in a throwaway dir.
 * Refuses to start (naming the variable, never its value) when the
 * environment looks like a real deployment. `--empty` skips the seed world;
 * `--keep` keeps the demo data dir after exit for inspection.
 */
import { mkdirSync, rmSync } from 'node:fs';
import { createFableWhatsAppAgent } from '../src/index';
import { assertDemoEnvironment, resolveDemoDataDir } from '../src/demo/demo-guard';
import { createDemoSimulator } from '../src/demo/simulator-transport';
import { seedDemoWorld } from '../src/demo/seed';

assertDemoEnvironment(process.env);

const keep = process.argv.includes('--keep');
const empty = process.argv.includes('--empty');
const port = Number(process.env.DEMO_PORT ?? '41732');
if (!Number.isInteger(port) || port <= 1024) {
  throw new Error('DEMO_PORT must be a free port above 1024');
}

const dataDir = resolveDemoDataDir({ env: process.env, pid: process.pid });
mkdirSync(dataDir, { recursive: true });
const simulator = createDemoSimulator();

const agent = await createFableWhatsAppAgent({
  dataDir,
  autoConnect: false,
  runtimeProfile: 'CORE_MINIMAL',
  demoMode: true,
  baileys: {
    socketFactory: simulator.socketFactory,
    authStateFactory: simulator.authStateFactory,
    versionProvider: simulator.versionProvider,
  },
});

const counts = empty ? null : seedDemoWorld(agent.memoryStore, Date.now());
if (agent.whatsappClient) {
  await agent.whatsappClient.start();
  await simulator.events.emit('connection.update', { connection: 'open' });
}

const server = Bun.serve({
  hostname: '127.0.0.1',
  port,
  fetch: (req) => agent.app.fetch(req),
});

console.log('┌──────────────────────────────────────────────────────────────┐');
console.log('│ DEMO — synthetic data, simulator transport, loopback only.  │');
console.log('│ No WhatsApp pairing, no API key, nothing can be sent.       │');
console.log('└──────────────────────────────────────────────────────────────┘');
console.log(`Demo cockpit: http://127.0.0.1:${server.port}`);
console.log(counts
  ? `Seeded ${counts.chats} chats, ${counts.messages} messages, ${counts.pendingDrafts} pending drafts, ${counts.catalogItems} catalog items.`
  : 'Empty demo (no seed world).');
console.log(`Data dir: ${dataDir}${keep ? ' (kept after exit)' : ' (deleted on exit)'}`);

async function stop(): Promise<void> {
  await server.stop(true);
  agent.burstAccumulator.destroy();
  try {
    await agent.shutdown();
  } finally {
    agent.unregisterLifecycle();
    if (!keep) rmSync(dataDir, { recursive: true, force: true });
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
