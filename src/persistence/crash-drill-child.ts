/**
 * #202 slice 1: the stand-in owner process for the crash drill. It takes the
 * session ownership lock the real socket takes, queues one send and marks its
 * network start the way a real dispatch does right before the provider call,
 * reports the intent id, and then waits to be killed. It never opens a socket
 * and never contacts a provider.
 */
import { join } from 'node:path';
import { MemoryStore } from '../domain/memory-store';
import { SessionOwnership } from '../transport/session-ownership';
import { DATA_DIRECTORIES } from './sqlite/data-files';

const [dataDir] = process.argv.slice(2);
if (!dataDir) throw new Error('crash drill child needs a data directory');

const ownership = SessionOwnership.acquire(join(dataDir, DATA_DIRECTORIES.session.dir));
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
