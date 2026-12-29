import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, normalize, posix, relative, sep } from 'node:path';
import { SessionOwnership } from '../transport/session-ownership';
import { DataDirectoryUse } from './data-directory-use';
import { openReadOnlyDatabase } from './sqlite/datastore';
import { collectSchemaStatus } from './sqlite/db-status';
import {
  DATA_DIRECTORIES,
  DATA_FILE_IDS,
  STATE_FILES,
  dataFileSpec,
  existingDataFilePath,
  registeredDataFile,
} from './sqlite/data-files';
import type { SchemaVersion } from './sqlite/migrations';

/**
 * #249: an online snapshot of a data directory and its restore. A backup is a folder: every
 * registered SQLite file copied with `VACUUM INTO` (a consistent copy while the app keeps
 * writing), the non-SQLite state, the WhatsApp session unless left out, and `manifest.json` with
 * a SHA-256 and the schema versions of every file. Restore checks all of it before writing.
 */

export const BACKUP_FORMAT = 'fable-whatsapp-backup';
export const BACKUP_FORMAT_VERSION = 1;
const MANIFEST = 'manifest.json';
const DATA_ROOT = 'data';
/** The #231 ownership lease: never copied, and never restored. */
const SESSION_GUARD = '.wa-session-owner';
const SESSION_PREFIX = `${DATA_ROOT}/${DATA_DIRECTORIES.session.dir}/`;
/** Side files SQLite keeps next to a database; a stale one would be replayed onto a restored file. */
const SQLITE_SIDE_FILES = ['', '-wal', '-shm', '-journal'];

export type BackupEntryKind = 'database' | 'directory' | 'state';

export interface BackupEntry {
  /** POSIX path inside the archive, always under `data/`. */
  path: string;
  kind: BackupEntryKind;
  bytes: number;
  sha256: string;
  /** Schema versions recorded inside a database. */
  stores?: SchemaVersion[];
}

export interface BackupManifest {
  format: typeof BACKUP_FORMAT;
  formatVersion: number;
  createdAt: number;
  appVersion: string;
  includesSession: boolean;
  entries: BackupEntry[];
}

const HASH_CHUNK_BYTES = 1024 * 1024;

/** Hashed in chunks, so a database of several gigabytes needs no buffer of its size. */
function sha256(path: string): string {
  const hash = createHash('sha256');
  const buffer = Buffer.alloc(HASH_CHUNK_BYTES);
  const fd = openSync(path, 'r');
  try {
    let read = readSync(fd, buffer, 0, HASH_CHUNK_BYTES, null);
    while (read > 0) {
      hash.update(buffer.subarray(0, read));
      read = readSync(fd, buffer, 0, HASH_CHUNK_BYTES, null);
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest('hex');
}

function sqlString(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function isEmptyDirectory(path: string): boolean {
  return !existsSync(path) || readdirSync(path).length === 0;
}

/**
 * Plain files under a directory, recursively, as paths relative to it. Links, the session lease
 * and `*.tmp` files (a write in progress, renamed into place when done) are skipped.
 */
function filesUnder(root: string, skip?: string): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && !entry.isSymbolicLink() && !entry.name.endsWith('.tmp'))
    .map((entry) => relative(root, join(entry.parentPath, entry.name)))
    .filter((path) => !skip || (path !== skip && !path.startsWith(`${skip}${sep}`)))
    .toSorted();
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

function parsesAsJson(path: string): boolean {
  try {
    JSON.parse(readFileSync(path, 'utf8'));
    return true;
  } catch {
    return false;
  }
}

/** Tries for a file the app may be rewriting while the backup copies it. */
const JSON_COPY_ATTEMPTS = 5;

/**
 * Copies a file the running app may rewrite. A file that vanished (Baileys retires old keys) is
 * skipped; a JSON file caught half-written is copied again until it parses.
 */
function copyLiveFile(source: string, target: string, beforeCopy?: (path: string) => void): boolean {
  for (let attempt = 1; attempt <= JSON_COPY_ATTEMPTS; attempt += 1) {
    try {
      beforeCopy?.(source);
      copyFileSync(source, target);
    } catch (error) {
      if (isMissing(error)) return false;
      throw error;
    }
    if (!source.endsWith('.json') || parsesAsJson(target)) return true;
  }
  throw new Error(`${source} kept changing while it was copied; run the backup again`);
}

function toArchivePath(relativeToData: string): string {
  return posix.join(DATA_ROOT, ...relativeToData.split(sep));
}

function privateFile(path: string): void {
  chmodSync(path, 0o600);
}

/** A state file registered as private, such as the MCP vault key, keeps owner-only permissions. */
function isPrivateStateEntry(entry: BackupEntry): boolean {
  return entry.kind === 'state'
    && Object.values(STATE_FILES).some((spec) => 'private' in spec && spec.private && toArchivePath(spec.file) === entry.path);
}

/** Rounds of copying again what changed, for a folder the app keeps rewriting such as the session keys. */
const DIRECTORY_COPY_ROUNDS = 20;
/** Pause between rounds, so a rotation Baileys is in the middle of can finish. */
const DIRECTORY_COPY_PAUSE_MS = 50;

/** Size and change times of every file under a folder, to tell which ones changed since they were copied. */
function folderState(root: string, skip: string | undefined): Map<string, string> {
  const state = new Map<string, string>();
  for (const file of filesUnder(root, skip)) {
    try {
      const { size, mtimeMs, ctimeMs } = lstatSync(join(root, file));
      state.set(file, `${size}:${mtimeMs}:${ctimeMs}`);
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }
  return state;
}

/**
 * Copies a folder, then copies again only the files that changed or appeared since their copy and
 * drops the copies of files that went away, until a full look finds nothing new. Baileys rewrites
 * `creds.json` and the key files together, so the files a backup keeps then come from one moment
 * and the restored session decrypts, even on a number that is busy while the backup runs.
 */
function copyStableDirectory(
  root: string,
  skip: string | undefined,
  copyFile: (file: string) => BackupEntry | undefined,
  removeCopy: (file: string) => void
): BackupEntry[] {
  const copied = new Map<string, { state: string; entry: BackupEntry }>();
  for (let round = 1; round <= DIRECTORY_COPY_ROUNDS; round += 1) {
    const current = folderState(root, skip);
    for (const file of copied.keys()) {
      if (current.has(file)) continue;
      removeCopy(file);
      copied.delete(file);
    }
    const changed = [...current].filter(([file, state]) => copied.get(file)?.state !== state);
    if (changed.length === 0) return [...copied.values()].map(({ entry }) => entry).toSorted((a, b) => a.path.localeCompare(b.path));
    if (round > 1) Bun.sleepSync(DIRECTORY_COPY_PAUSE_MS);
    for (const [file, state] of changed) {
      const entry = copyFile(file);
      if (entry) {
        copied.set(file, { state, entry });
      } else {
        removeCopy(file);
        copied.delete(file);
      }
    }
  }
  throw new Error(`${root} kept changing while it was copied; run the backup again, or use --no-session`);
}

/**
 * Snapshots `dataDir` into `outDir`, which must be new or empty. The archive holds the session
 * keys unless `includeSession` is false, so it is written readable by this user only.
 */
export function createBackup(options: {
  dataDir: string;
  outDir: string;
  appVersion: string;
  includeSession?: boolean;
  now?: number;
  /** Test hook: runs before each non-SQLite file is copied. */
  beforeCopy?: (path: string) => void;
}): BackupManifest {
  const { dataDir, outDir } = options;
  if (!existsSync(dataDir)) throw new Error(`The data directory ${dataDir} does not exist; check DATA_DIR`);
  if (!isEmptyDirectory(outDir)) throw new Error(`The backup folder ${outDir} is not empty`);
  const premade = existsSync(outDir);
  if (!premade && !existsSync(dirname(outDir))) {
    throw new Error(`The parent folder of ${outDir} does not exist; create it first`);
  }
  // Shared like a runtime: an erasure or a restore cannot change the files during the copy.
  const use = DataDirectoryUse.share(dataDir);
  try {
    return writeBackup(options);
  } catch (error) {
    // Everything in the folder is this backup's own: it was empty or missing when the backup began.
    // A folder the user made (a mount point, say) stays; only what the backup wrote goes.
    if (premade) {
      for (const name of readdirSync(outDir)) rmSync(join(outDir, name), { recursive: true, force: true });
    } else {
      rmSync(outDir, { recursive: true, force: true });
    }
    throw error;
  } finally {
    use.release();
  }
}

/** Mode for a backup folder the backup creates; a folder the user made keeps its own. */
const PRIVATE_FOLDER = 0o700;

function writeBackup(options: Parameters<typeof createBackup>[0]): BackupManifest {
  const { dataDir, outDir, appVersion, beforeCopy } = options;
  const includeSession = options.includeSession ?? true;
  if (!existsSync(outDir)) {
    mkdirSync(outDir, { mode: PRIVATE_FOLDER });
    chmodSync(outDir, PRIVATE_FOLDER);
  }
  mkdirSync(join(outDir, DATA_ROOT), { mode: PRIVATE_FOLDER });
  chmodSync(join(outDir, DATA_ROOT), PRIVATE_FOLDER);
  const entries: BackupEntry[] = [];

  const copy = (kind: BackupEntryKind, relativeToData: string, write: (target: string) => boolean | void): BackupEntry | undefined => {
    const archivePath = toArchivePath(relativeToData);
    const target = join(outDir, archivePath);
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    if (write(target) === false) return undefined;
    privateFile(target);
    return { path: archivePath, kind, bytes: lstatSync(target).size, sha256: sha256(target) };
  };
  const add = (kind: BackupEntryKind, relativeToData: string, write: (target: string) => boolean | void): void => {
    const entry = copy(kind, relativeToData, write);
    if (entry) entries.push(entry);
  };

  for (const id of DATA_FILE_IDS) {
    const source = existingDataFilePath(id, dataDir);
    if (!existsSync(source)) continue;
    add('database', relative(dataDir, source), (target) => {
      // VACUUM INTO reads one committed state, so rows a writer has not committed stay out.
      const db = openReadOnlyDatabase(source);
      try {
        db.run(`VACUUM INTO ${sqlString(target)}`);
      } finally {
        db.close();
      }
    });
  }

  for (const [key, { dir }] of Object.entries(DATA_DIRECTORIES)) {
    if (key === 'session' && !includeSession) continue;
    const root = join(dataDir, dir);
    const skip = key === 'session' ? SESSION_GUARD : undefined;
    entries.push(
      ...copyStableDirectory(
        root,
        skip,
        (file) => copy('directory', join(dir, file), (target) => copyLiveFile(join(root, file), target, beforeCopy)),
        (file) => rmSync(join(outDir, toArchivePath(join(dir, file))), { force: true })
      )
    );
  }

  for (const { file } of Object.values(STATE_FILES)) {
    const source = join(dataDir, file);
    if (existsSync(source)) add('state', file, (target) => copyLiveFile(source, target, beforeCopy));
  }

  if (!entries.some((entry) => entry.kind === 'database')) {
    throw new Error(`${dataDir} holds no data files; check DATA_DIR`);
  }

  const versions = new Map(collectSchemaStatus(join(outDir, DATA_ROOT)).map((status) => [toArchivePath(status.file), status.stores]));
  for (const entry of entries) {
    if (entry.kind === 'database') entry.stores = versions.get(entry.path) ?? [];
  }

  const manifest: BackupManifest = {
    format: BACKUP_FORMAT,
    formatVersion: BACKUP_FORMAT_VERSION,
    createdAt: options.now ?? Date.now(),
    appVersion,
    includesSession: entries.some((entry) => entry.path.startsWith(SESSION_PREFIX)),
    entries,
  };
  const manifestPath = join(outDir, MANIFEST);
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  return manifest;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseStores(value: unknown): SchemaVersion[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error('The backup manifest has malformed schema versions');
  return value.map((item: unknown) => {
    if (!isRecord(item) || typeof item.store !== 'string' || !Number.isSafeInteger(item.version)) {
      throw new Error('The backup manifest has malformed schema versions');
    }
    return { store: item.store, version: Number(item.version) };
  });
}

/** The relative data path an entry restores to, or an error for anything that could leave the data directory. */
function restorePath(entry: BackupEntry): string {
  const { path } = entry;
  const normalized = posix.normalize(path);
  if (isAbsolute(path) || normalized !== path || !path.startsWith(`${DATA_ROOT}/`) || path.split('/').includes('..')) {
    throw new Error(`The backup entry ${path} points outside the data directory`);
  }
  const inside = path.slice(DATA_ROOT.length + 1);
  const top = inside.split('/')[0] ?? '';
  const allowed =
    (entry.kind === 'database' && registeredDataFile(inside) !== undefined) ||
    (entry.kind === 'state' && Object.values(STATE_FILES).some(({ file }) => file === inside)) ||
    (entry.kind === 'directory' && Object.values(DATA_DIRECTORIES).some(({ dir }) => dir === top) && !inside.split('/').includes(SESSION_GUARD));
  if (!allowed) throw new Error(`The backup entry ${path} is not a known data file`);
  return normalize(inside);
}

/** Reads the manifest and checks every file against it; returns the manifest when all match. */
export function verifyBackup(archiveDir: string): BackupManifest {
  const manifestPath = join(archiveDir, MANIFEST);
  if (!existsSync(manifestPath)) throw new Error(`${archiveDir} has no ${MANIFEST}; it is not a backup`);
  const raw: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (!isRecord(raw) || raw.format !== BACKUP_FORMAT || !Array.isArray(raw.entries)) {
    throw new Error(`${archiveDir} is not a ${BACKUP_FORMAT} archive`);
  }
  if (raw.formatVersion !== BACKUP_FORMAT_VERSION) {
    throw new Error(`The backup format is version ${String(raw.formatVersion)}; this app reads version ${BACKUP_FORMAT_VERSION}`);
  }
  const entries = raw.entries.map((item: unknown): BackupEntry => {
    if (
      !isRecord(item) || typeof item.path !== 'string' || typeof item.sha256 !== 'string' ||
      !Number.isSafeInteger(item.bytes) || (item.kind !== 'database' && item.kind !== 'directory' && item.kind !== 'state')
    ) {
      throw new Error('The backup manifest has a malformed entry');
    }
    return { path: item.path, kind: item.kind, bytes: Number(item.bytes), sha256: item.sha256, stores: parseStores(item.stores) };
  });
  const stores = new Set<string>();
  for (const entry of entries) {
    const inside = restorePath(entry);
    if (entry.kind === 'database') {
      const id = registeredDataFile(inside) ?? inside;
      if (stores.has(id)) throw new Error(`The backup lists the ${id} data more than once`);
      stores.add(id);
    }
    const file = join(archiveDir, entry.path);
    if (!existsSync(file) || !lstatSync(file).isFile()) throw new Error(`The backup is missing ${entry.path}`);
    if (sha256(file) !== entry.sha256) throw new Error(`The checksum of ${entry.path} does not match the manifest`);
  }
  return {
    format: BACKUP_FORMAT,
    formatVersion: BACKUP_FORMAT_VERSION,
    createdAt: Number(raw.createdAt),
    appVersion: String(raw.appVersion),
    includesSession: raw.includesSession === true,
    entries,
  };
}

/** Whether the data directory already holds data a restore would overwrite or mix with. */
function occupiedBy(dataDir: string): string | undefined {
  for (const id of DATA_FILE_IDS) {
    const { file, legacyName } = dataFileSpec(id);
    for (const name of legacyName ? [file, legacyName] : [file]) {
      for (const suffix of SQLITE_SIDE_FILES) {
        if (existsSync(join(dataDir, `${name}${suffix}`))) return `${name}${suffix}`;
      }
    }
  }
  for (const [key, { dir }] of Object.entries(DATA_DIRECTORIES)) {
    if (filesUnder(join(dataDir, dir), key === 'session' ? SESSION_GUARD : undefined).length > 0) return dir;
  }
  for (const { file } of Object.values(STATE_FILES)) {
    if (existsSync(join(dataDir, file))) return file;
  }
  return undefined;
}

/** The schema versions read from the archived database files the manifest lists; an unreadable one is refused. */
function archivedVersions(archiveDir: string, manifest: BackupManifest): SchemaVersion[] {
  const status = new Map(collectSchemaStatus(join(archiveDir, DATA_ROOT)).map((item) => [toArchivePath(item.file), item]));
  return manifest.entries
    .filter((entry) => entry.kind === 'database')
    .flatMap(({ path }) => {
      const item = status.get(path);
      const file = path.slice(DATA_ROOT.length + 1);
      if (!item) throw new Error(`The backup's ${file} could not be read: it is not a SQLite database`);
      if (item.error) throw new Error(`The backup's ${file} could not be read: ${item.error}`);
      return item.stores;
    });
}

function alreadyExists(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'EEXIST';
}

/**
 * Restores a verified archive into an empty data directory. It refuses an archive whose schema is
 * newer than this build, and holds the session lease while it writes, so an agent cannot connect
 * and write credentials in between. `supportedVersions` (what this build writes) is asked only once
 * the archive and the directory pass the cheap checks, since it starts a probe runtime. Stores this
 * build did not report come back in `uncheckedStores`: their own migrations check them on first open.
 */
export function restoreBackup(options: {
  archiveDir: string;
  dataDir: string;
  supportedVersions: () => readonly SchemaVersion[];
  /** Test hook: runs before each file is copied into the data directory. */
  beforeCopy?: (path: string) => void;
}): { files: number; manifest: BackupManifest; uncheckedStores: string[] } {
  const { archiveDir, dataDir } = options;
  const manifest = verifyBackup(archiveDir);
  const refuseOccupied = (): void => {
    const occupied = occupiedBy(dataDir);
    if (occupied) throw new Error(`The data directory ${dataDir} is not empty (${occupied}); restore into an empty one`);
  };
  refuseOccupied();

  const supported = new Map(options.supportedVersions().map(({ store, version }) => [store, version]));
  const uncheckedStores: string[] = [];
  for (const { store, version } of archivedVersions(archiveDir, manifest)) {
    const latest = supported.get(store);
    if (latest === undefined) {
      uncheckedStores.push(store);
    } else if (version > latest) {
      throw new Error(
        `The backup's ${store} data is at schema version ${version}, newer than this app supports (${latest}). Update the app before restoring it.`
      );
    }
  }

  mkdirSync(dataDir, { recursive: true });
  // No runtime may have the stores open while files land under it, connected to WhatsApp or not.
  const use = DataDirectoryUse.takeOver(dataDir);
  let ownership: SessionOwnership;
  try {
    ownership = SessionOwnership.acquire(join(dataDir, DATA_DIRECTORIES.session.dir));
  } catch (error) {
    use.release();
    throw error;
  }
  const written: string[] = [];
  try {
    refuseOccupied();
    for (const entry of manifest.entries) {
      const target = join(dataDir, restorePath(entry));
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      try {
        options.beforeCopy?.(target);
        // An agent can open a store before it takes the session lease; a file that appeared since the
        // check fails the restore instead of being overwritten under the agent.
        copyFileSync(join(archiveDir, entry.path), target, constants.COPYFILE_EXCL);
      } catch (error) {
        if (!alreadyExists(error)) rmSync(target, { force: true });
        throw error;
      }
      written.push(target);
      if (entry.path.startsWith(SESSION_PREFIX) || isPrivateStateEntry(entry)) privateFile(target);
    }
  } catch (error) {
    // Leave the directory as empty as it was, so the restore can be run again.
    for (const path of written) rmSync(path, { force: true });
    throw error;
  } finally {
    ownership.release();
    use.release();
  }
  return { files: manifest.entries.length, manifest, uncheckedStores: [...new Set(uncheckedStores)].toSorted() };
}
