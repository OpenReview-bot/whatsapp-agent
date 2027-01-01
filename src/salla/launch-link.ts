/**
 * `bun run salla:launch-link <merchantId>`: prints a single-use link that opens one merchant's
 * cockpit for 15 minutes (docs/salla/04 §2.1). For support and for merchants until Salla's own app
 * launch is wired; the link is a secret, so it is printed to the terminal and never logged.
 */
import { resolveDataDir } from '../domain/data-dir';
import { loadSallaConfig, SALLA_ENV } from './config';
import { SallaControlStore, sallaControlDbPath } from './db/repository';
import { parseMerchantId } from './tenant-id';
import { SallaMerchantSessions, sessionKey } from './ui-merchant/session';

const config = loadSallaConfig();
if (!config.enabled) {
  process.stderr.write(`${SALLA_ENV.enabled}=1 is required\n`);
  process.exit(1);
}
const merchantId = parseMerchantId(process.argv[2]);
if (!merchantId) {
  process.stderr.write('Usage: bun run salla:launch-link <merchantId>\n');
  process.exit(1);
}
const store = new SallaControlStore({ dbPath: sallaControlDbPath(resolveDataDir()), tokenKeyHex: config.tokenKeyHex });
try {
  const sessions = new SallaMerchantSessions({ store, key: sessionKey(config), now: Date.now, publicBaseUrl: config.publicBaseUrl });
  const { url, expiresAtMs } = sessions.issueLaunchLink(merchantId);
  process.stdout.write(`${url}\nValid until ${new Date(expiresAtMs).toISOString()}, once.\n`);
} finally {
  store.close();
}
