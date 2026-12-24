/**
 * #217: bind this process to its registered account before any store or socket opens.
 *
 * One process per account (#505 ADR). With no registry configured, nothing changes: the runtime is
 * today's single-owner install. With a registry, a process that names its account starts only when
 * that account is active and owns exactly this data directory, session directory and transport.
 * Anything else stops startup with a typed reason, so a suspended or deleted account can never
 * attach a socket, and a process can never open another account's files.
 */
import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { openDatabase, openReadOnlyDatabase } from '../persistence/sqlite/datastore';
import { REGISTRY_FILES } from '../persistence/sqlite/data-files';
import {
  AccountRegistry, canonicalDir, isAccountId, resolvedDir, type AccountRecord, type AccountRegistryReader, type AccountTransport,
} from './account-registry';

export const ACCOUNT_REGISTRY_FILE = REGISTRY_FILES.accountRegistry.file;

export type AccountBindingRefusal =
  | 'account_without_registry' | 'invalid_registry_dir' | 'invalid_account_id'
  | 'unknown_account' | 'suspended' | 'pending_delete' | 'deleted'
  | 'data_dir_mismatch' | 'session_dir_mismatch' | 'transport_mismatch';

export class AccountBindingError extends Error {
  constructor(readonly refusal: AccountBindingRefusal) {
    super(`Account binding refused: ${refusal}`);
    this.name = 'AccountBindingError';
  }
}

export interface AccountBinding {
  registry?: AccountRegistry;
  account?: AccountRecord;
}

/** Open (creating when needed) the registry file in its own owner-only directory. */
export function openAccountRegistry(registryDir: string): AccountRegistry {
  const dir = canonicalDir(resolve(registryDir));
  if (!dir) throw new AccountBindingError('invalid_registry_dir');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return new AccountRegistry(openDatabase(join(dir, ACCOUNT_REGISTRY_FILE)), dir);
}

/**
 * #866: the registry as it is, for a plan that writes nothing. It creates no directory or database
 * and changes no permissions; a registry that does not exist yet reads as empty.
 */
export function readAccountRegistry(registryDir: string): AccountRegistryReader {
  const dir = canonicalDir(resolve(registryDir));
  if (!dir) throw new AccountBindingError('invalid_registry_dir');
  const file = join(dir, ACCOUNT_REGISTRY_FILE);
  if (!existsSync(file)) return { get: () => undefined, findByNumber: () => [] };
  return new AccountRegistry(openReadOnlyDatabase(file), dir, { migrate: false });
}

/** Compared as written and as the filesystem resolves them, so a symlinked path cannot stand in. */
function sameDir(given: string, registered: string): boolean {
  const written = canonicalDir(resolve(given));
  return written === registered && resolvedDir(written) === resolvedDir(registered);
}

export function resolveAccountBinding(input: {
  registryDir?: string;
  accountId?: string;
  dataDir: string;
  sessionDir: string;
  transport: AccountTransport;
  open?: (registryDir: string) => AccountRegistry;
}): AccountBinding {
  const registryDir = input.registryDir?.trim();
  const accountId = input.accountId?.trim();
  if (!registryDir) {
    if (accountId) throw new AccountBindingError('account_without_registry');
    return {};
  }
  const registry = (input.open ?? openAccountRegistry)(registryDir);
  if (!accountId) return { registry };
  if (!isAccountId(accountId)) throw new AccountBindingError('invalid_account_id');
  const decision = registry.resolveForAttach(accountId);
  if (!decision.allowed) throw new AccountBindingError(decision.reason);
  const { account } = decision;
  if (!sameDir(input.dataDir, account.dataDir)) throw new AccountBindingError('data_dir_mismatch');
  if (!sameDir(input.sessionDir, account.sessionDir)) throw new AccountBindingError('session_dir_mismatch');
  if (input.transport !== account.transport) throw new AccountBindingError('transport_mismatch');
  return { registry, account };
}
