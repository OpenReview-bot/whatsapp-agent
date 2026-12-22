/**
 * #497: server-only vote-hash mapping. A decrypted WhatsApp vote carries
 * SHA-256 hashes of the chosen option names, never indexes. Mapping a hash
 * back to an option is exact byte equality against the options this poll
 * actually offered; an unknown hash makes the whole vote invalid (fail-safe)
 * instead of fabricating a tally entry for an option nobody offered.
 *
 * Kept apart from poll-message.ts because it needs node:crypto: the
 * dashboard imports the payload validator and snapshot types directly, and
 * its bundle must stay browser-safe.
 */

import { createHash } from 'node:crypto';

/** SHA-256 of an option name — the exact bytes a decrypted vote carries for it. */
export function pollOptionHash(optionName: string): Buffer {
  return createHash('sha256').update(optionName, 'utf8').digest();
}

export type PollVoteMapping =
  | { ok: true; indexes: number[] }
  | { ok: false; reason: 'unknown_option' | 'too_many_selections' | 'malformed_hash' };

/**
 * Maps decrypted vote hashes to option indexes. Every hash must match an
 * offered option exactly and the selection must fit the poll's
 * selectableCount; anything else is rejected whole so a partial or
 * fabricated tally can never form. An empty selection is a retracted vote.
 */
export function mapPollVoteHashes(
  options: readonly string[],
  selectableCount: number,
  selectedHashes: readonly (Uint8Array | string)[],
): PollVoteMapping {
  const byHash = new Map<string, number>();
  options.forEach((option, index) => byHash.set(pollOptionHash(option).toString('hex'), index));
  const indexes = new Set<number>();
  for (const hash of selectedHashes) {
    let hex: string;
    if (typeof hash === 'string') {
      hex = hash.trim().toLowerCase();
    } else if (hash instanceof Uint8Array) {
      hex = Buffer.from(hash).toString('hex');
    } else {
      return { ok: false, reason: 'malformed_hash' };
    }
    if (!/^[0-9a-f]{64}$/.test(hex)) return { ok: false, reason: 'malformed_hash' };
    const index = byHash.get(hex);
    if (index === undefined) return { ok: false, reason: 'unknown_option' };
    indexes.add(index);
  }
  if (indexes.size > selectableCount) return { ok: false, reason: 'too_many_selections' };
  return { ok: true, indexes: [...indexes].toSorted((a, b) => a - b) };
}
