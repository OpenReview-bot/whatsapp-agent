/**
 * #218: the pairing lease every connect path takes when this process runs as a registered account.
 * #220: starting a new pairing also needs the owner's unexpired pairing grant for the account.
 * Unbound runtimes (no registry, or no account id) pair exactly as before.
 */
import { randomUUID } from 'node:crypto';
import type { AccountRegistry } from './account-registry';

/** How long a started pairing holds the account before another holder may try. */
export const PAIRING_LEASE_MS = 5 * 60_000;

let holder: string | undefined;
/** One holder per process, so the same process renews its own lease and nobody else takes it. */
export function processPairingHolder(): string {
  holder ??= `pid-${process.pid}-${randomUUID().slice(0, 8)}`;
  return holder;
}

export type PairingGate = { ok: true } | { ok: false; error: 'PAIRING_IN_PROGRESS' | 'PAIRING_NOT_APPROVED' | 'ACCOUNT_NOT_ACTIVE' | 'ACCOUNT_NOT_FOUND' };

export function takePairingLease(registry: AccountRegistry | undefined, accountId: string | undefined, now = Date.now()): PairingGate {
  if (!registry || !accountId) return { ok: true };
  const result = registry.beginPairing(accountId, processPairingHolder(), now, PAIRING_LEASE_MS);
  if (result.ok) return { ok: true };
  if (result.refusal === 'pairing_in_progress') return { ok: false, error: 'PAIRING_IN_PROGRESS' };
  if (result.refusal === 'pairing_not_approved') return { ok: false, error: 'PAIRING_NOT_APPROVED' };
  if (result.refusal === 'account_not_found') return { ok: false, error: 'ACCOUNT_NOT_FOUND' };
  return { ok: false, error: 'ACCOUNT_NOT_ACTIVE' };
}

export function releasePairingLease(registry: AccountRegistry | undefined, accountId: string | undefined): void {
  if (registry && accountId) registry.endPairing(accountId, processPairingHolder());
}
