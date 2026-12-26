import { resolveStoreCredentialKey, STORE_CREDENTIAL_KEY_ENV } from './sales/store-credentials';
import { SalesOrdersStore } from './sales/orders-store';

export const STORE_CREDENTIAL_PREVIOUS_KEY_ENV = 'WA_STORE_CREDENTIAL_KEY_PREVIOUS';

const ROTATE_USAGE = `Usage: bun run cli rotate-store-key [--apply]
Re-seals the stored store API tokens under the new key in DATA_DIR's sales pipeline database.
  ${STORE_CREDENTIAL_PREVIOUS_KEY_ENV}  the key the tokens are sealed with now
  ${STORE_CREDENTIAL_KEY_ENV}           the new key (64 hex characters or base64 of 32 bytes)
Without --apply it only counts what would change. Stop the agent first, then start it again with the
new key and keep the previous key until store orders resolve.`;

/** #914: `rotate-store-key`, a dry run by default, mirroring `rotate-voice-key` (#718). */
export function rotateStoreKeyCommand(flags: string[], env: Record<string, string | undefined> = process.env): void {
  const previousKey = resolveStoreCredentialKey({ [STORE_CREDENTIAL_KEY_ENV]: env[STORE_CREDENTIAL_PREVIOUS_KEY_ENV] });
  const nextKey = resolveStoreCredentialKey(env);
  if (!previousKey || !nextKey) {
    console.log(ROTATE_USAGE);
    process.exitCode = 1;
    return;
  }
  const apply = flags.includes('--apply');
  const store = new SalesOrdersStore();
  let result;
  try {
    result = store.rotateStoreApiCredentialKeys({ previousKey, nextKey, dryRun: !apply });
  } finally {
    store.close();
  }
  console.log(JSON.stringify(result, null, 2));
  if (result.unreadable.length > 0) {
    console.error(`${result.unreadable.length} connection(s) could not be opened with ${STORE_CREDENTIAL_PREVIOUS_KEY_ENV}; nothing was written. Check the previous key, then rerun.`);
    process.exitCode = 1;
    return;
  }
  if (!apply) console.log('Dry run only; nothing was written. Stop the agent, then rerun with --apply.');
  else console.log(`Done. Start the agent with ${STORE_CREDENTIAL_KEY_ENV} set to the new key, confirm store orders resolve, then remove ${STORE_CREDENTIAL_PREVIOUS_KEY_ENV}.`);
}
