/**
 * #718: re-encrypts the retained voice samples under a new key.
 *
 * Each entry is opened with the previous key, re-sealed under the next key with fresh IVs, and
 * replaced atomically (temporary file, then rename). An entry that already opens under the next key
 * counts as current, so a rotation interrupted half way can simply run again. Expired entries are
 * purged instead of rotated. An entry that opens under neither key is left untouched and reported,
 * so the owner can erase it; the run never deletes audio it could not read.
 */
import { readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { isRecord } from '../domain/sqlite-values';
import { KEY_BYTES, isStoredEntry, openSample, sealSample, type StoredEntry } from './voice-sample-format';

export interface VoiceSampleKeyRotation {
  rotated: number;
  alreadyCurrent: number;
  expiredPurged: number;
  /** Entries left untouched, with why: a damaged file, or the GCM failure under the previous key. */
  unreadable: Array<{ entry: string; reason: string }>;
}

export interface RotateVoiceSampleKeyOptions {
  /** The store directory, `<dataDir>/voice-samples`. */
  directory: string;
  previousKey: Buffer;
  nextKey: Buffer;
  /** Count what would change without writing. */
  dryRun?: boolean;
  now?: Date;
}

type OpenAttempt = { opened: true } | { opened: false; reason: string };

/** GCM authentication fails under the wrong key, so a throw here is the answer, recorded as such. */
function tryOpen(key: Buffer, entry: StoredEntry): OpenAttempt {
  try {
    openSample(key, entry.ownerHash, entry.voiceId, 'source', entry.source);
    openSample(key, entry.ownerHash, entry.voiceId, 'consent', entry.consent);
    return { opened: true };
  } catch (error) {
    return { opened: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

function listEntryFiles(directory: string): string[] {
  let owners: string[];
  try {
    owners = readdirSync(directory);
  } catch (error) {
    if (isRecord(error) && error.code === 'ENOENT') return [];
    throw error;
  }
  return owners
    .filter((owner) => /^[0-9a-f]{64}$/.test(owner))
    .flatMap((owner) => readdirSync(join(directory, owner)).filter((name) => name.endsWith('.json')).map((name) => join(owner, name)))
    .toSorted();
}

function readEntry(path: string, relative: string): StoredEntry | undefined {
  let parsed: unknown;
  try { parsed = JSON.parse(readFileSync(path, 'utf8')); } catch { return undefined; }
  if (!isStoredEntry(parsed)) return undefined;
  // The file must sit where the store would look for it, or the entry belongs to someone else.
  return relative === join(parsed.ownerHash, `${parsed.voiceId}.json`) ? parsed : undefined;
}

function replaceEntry(path: string, entry: StoredEntry): void {
  const temporary = `${path}.${randomBytes(8).toString('hex')}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(entry), { mode: 0o600, flag: 'wx' });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

export function rotateVoiceSampleKey(options: RotateVoiceSampleKeyOptions): VoiceSampleKeyRotation {
  const { directory, previousKey, nextKey } = options;
  if (previousKey.length !== KEY_BYTES || nextKey.length !== KEY_BYTES) throw new Error('Voice-sample keys must be 32 bytes');
  if (previousKey.equals(nextKey)) throw new Error('The previous and next voice-sample keys are the same');
  const now = (options.now ?? new Date()).getTime();
  const result: VoiceSampleKeyRotation = { rotated: 0, alreadyCurrent: 0, expiredPurged: 0, unreadable: [] };
  for (const relative of listEntryFiles(directory)) {
    const path = join(directory, relative);
    const entry = readEntry(path, relative);
    if (!entry) {
      result.unreadable.push({ entry: relative, reason: 'not a voice-sample entry for this path' });
      continue;
    }
    if (Date.parse(entry.expiresAt) <= now) {
      if (!options.dryRun) rmSync(path, { force: true });
      result.expiredPurged++;
      continue;
    }
    if (tryOpen(nextKey, entry).opened) {
      result.alreadyCurrent++;
      continue;
    }
    const underPrevious = tryOpen(previousKey, entry);
    if (!underPrevious.opened) {
      result.unreadable.push({ entry: relative, reason: underPrevious.reason });
      continue;
    }
    if (!options.dryRun) {
      const reseal = (kind: 'source' | 'consent') => sealSample(nextKey, entry.ownerHash, entry.voiceId, kind,
        openSample(previousKey, entry.ownerHash, entry.voiceId, kind, entry[kind]));
      replaceEntry(path, { ...entry, source: reseal('source'), consent: reseal('consent') });
    }
    result.rotated++;
  }
  return result;
}
