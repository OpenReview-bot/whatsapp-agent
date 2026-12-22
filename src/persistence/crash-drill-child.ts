/**
 * #202 slice 1: the stand-in owner process for the crash drill. It takes the
 * session ownership lock the real socket takes. In the `send` scenario it
 * queues one send, marks its network start the way a real dispatch does right
 * before the provider call, reports the intent id, and waits to be killed. In
 * the `creds` scenario it rewrites the session credentials in a loop through
 * the Baileys auth store. It never opens a socket and never contacts a
 * provider. In the `hold` scenario (#226) it also shares the data directory the
 * way a runtime does, reports ready, and holds both until it is stopped.
 */
import { useMultiFileAuthState } from '@whiskeysockets/baileys';
import { join } from 'node:path';
import { MemoryStore } from '../domain/memory-store';
import { SessionOwnership } from '../transport/session-ownership';
import { DATA_DIRECTORIES } from './sqlite/data-files';
import { DataDirectoryUse } from './data-directory-use';

const [dataDir, scenario = 'send'] = process.argv.slice(2);
if (!dataDir) throw new Error('crash drill child needs a data directory');

const ownership = SessionOwnership.acquire(join(dataDir, DATA_DIRECTORIES.session.dir));
if (scenario === 'hold') {
  const use = DataDirectoryUse.share(dataDir);
  const stop = (): void => {
    use.release();
    ownership.release();
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.stdout.write(`${JSON.stringify({ holding: true })}\n`);
  setInterval(() => undefined, 60_000);
  // Hold here until SIGTERM; the send scenario below never runs.
  await new Promise<never>(() => undefined);
}
if (scenario === 'creds') {
  // Rewrite the session credentials through the same Baileys auth store the socket uses,
  // as fast as it allows, so the parent's kill lands in the middle of a write.
  const { state, saveCreds } = await useMultiFileAuthState(ownership.sessionDir);
  process.stdout.write(`${JSON.stringify({ writing: true })}\n`);
  for (let round = 0; ; round += 1) {
    Object.assign(state.creds, { registrationId: round });
    await saveCreds();
  }
}
const ledger = new MemoryStore({ dataDir }).getSendLedger();
const now = Date.now();
const intent = ledger.createIntent({
  sourceKind: 'ui', sourceId: `crash-drill-${crypto.randomUUID()}`, sourceRevision: 1,
  actionKind: 'text', chatId: 'crash-drill@s.whatsapp.net', text: 'crash drill message', policyRevision: 1,
}, now);
const claimed = ledger.claim(intent.id, 'crash-drill-owner', now, 1_000);
if (!claimed || !ledger.tryMarkNetworkStarted(intent.id, claimed.attempt.id, now)) {
  throw new Error('crash drill child could not reach network start');
}
process.stdout.write(`${JSON.stringify({ intentId: intent.id, sessionDir: ownership.sessionDir })}\n`);
// Hold the lock and the in-flight send until the parent kills this process.
setInterval(() => undefined, 60_000);
