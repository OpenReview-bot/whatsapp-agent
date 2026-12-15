/**
 * Whether saved Baileys credentials belong to a paired companion device.
 *
 * Baileys sets `creds.registered = true` only on the phone-code pairing path; a QR
 * pairing leaves it `false` while saving the account identity in `creds.me.id`.
 * Treating `registered` alone as "paired" misreports every QR-paired session.
 */
export function isPairedCreds(creds: unknown): boolean {
  if (!creds || typeof creds !== 'object') return false;
  const c = creds as { registered?: unknown; me?: { id?: unknown } | null };
  if (c.registered === true) return true;
  return typeof c.me?.id === 'string' && c.me.id.trim().length > 0;
}
