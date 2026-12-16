import type { Database } from 'bun:sqlite';
import { chmodSync, lstatSync, mkdirSync, readdirSync, realpathSync, statfsSync, unlinkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { openLockDatabase } from '../persistence/sqlite/datastore';
import { buildSpawnEnv } from '../spawn-env';

const GUARD_DIR = '.wa-session-owner';
// Explicit local Linux filesystem types. Unknown and network filesystem
// types fail closed; Docker's local overlay and test tmpfs are supported.
const LOCAL_LINUX_FILESYSTEMS = new Set([0xef53, 0x58465342, 0x9123683e, 0x01021994, 0x794c7630, 0x2fc12fc1]);

function assertLocalFilesystem(directory: string): void {
  if (process.platform === 'linux') {
    if (!LOCAL_LINUX_FILESYSTEMS.has(statfsSync(directory).type >>> 0)) {
      throw new Error('Session ownership requires a supported local filesystem');
    }
    return;
  }
  // Darwin's statfs numeric filesystem type is assigned at runtime, not a
  // stable magic. The system df -l reports only locally mounted filesystems.
  const probe = spawnSync('/bin/df', ['-l', directory], { encoding: 'utf8', timeout: 2000, maxBuffer: 16384, env: buildSpawnEnv(process.env) });
  if (probe.error || probe.status !== 0 || probe.stdout.trim().split('\n').length < 2) {
    throw new Error('Session ownership requires a locally mounted filesystem');
  }
}

function missing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

/**
 * Single-host advisory ownership of a canonical local session directory.
 * SQLite holds a kernel-backed exclusive transaction on a separate guard
 * database. No PID expiry, unlink, or stale-file takeover is needed after a crash.
 * The directory and guard must not be renamed/deleted externally while owned.
 */
export class SessionOwnership {
  private released = false;

  private constructor(readonly sessionDir: string, private readonly database: Database, private readonly guardIdentity: { dev: number; ino: number }) {}

  static acquire(sessionDir: string): SessionOwnership {
    if (sessionDir === ':memory:' || (process.platform !== 'darwin' && process.platform !== 'linux')) {
      throw new Error('Session ownership requires a supported local filesystem directory');
    }
    mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
    const canonical = realpathSync(sessionDir);
    assertLocalFilesystem(canonical);
    const sessionInfo = lstatSync(canonical);
    if (!sessionInfo.isDirectory() ||
        (typeof process.getuid === 'function' && sessionInfo.uid !== process.getuid())) {
      throw new Error('Session ownership requires a directory owned by this user');
    }
    // Existing installs may have been created with the process umask rather
    // than 0700. Restrict access before opening any credential or guard file.
    if ((sessionInfo.mode & 0o777) !== 0o700) chmodSync(canonical, 0o700);
    const guard = join(canonical, GUARD_DIR);
    mkdirSync(guard, { recursive: true, mode: 0o700 });
    const info = lstatSync(guard);
    if (!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o077) !== 0 ||
        (typeof process.getuid === 'function' && info.uid !== process.getuid())) {
      throw new Error('Session ownership guard must be a private directory owned by this user');
    }
    const file = join(guard, 'lease.sqlite');
    try {
      const fileInfo = lstatSync(file);
      if (!fileInfo.isFile() || fileInfo.isSymbolicLink() || fileInfo.nlink !== 1) {
        throw new Error('Invalid session ownership guard file');
      }
    } catch (error) {
      if (!missing(error)) throw error;
    }
    const database = openLockDatabase(file);
    try {
      database.exec('BEGIN EXCLUSIVE');
      return new SessionOwnership(canonical, database, { dev: info.dev, ino: info.ino });
    } catch (error) {
      database.close();
      if (error instanceof Error && 'code' in error && (error.code === 'SQLITE_BUSY' || error.code === 'SQLITE_LOCKED')) {
        throw new Error('Session is already owned by another WhatsApp runtime', { cause: error });
      }
      throw error;
    }
  }

  clearCredentials(): void {
    if (this.released) throw new Error('Session ownership is not held');
    // Keep the guard inode stable. Removing the directory or lock while owned
    // would let another process acquire a different inode for the same session.
    const sameGuard = (info: { dev: number; ino: number }) =>
      info.dev === this.guardIdentity.dev && info.ino === this.guardIdentity.ino;
    if (!sameGuard(lstatSync(join(this.sessionDir, GUARD_DIR)))) {
      throw new Error('Session ownership guard was replaced');
    }
    // Baileys multi-file auth is flat. Never recursively remove a directory:
    // it could contain another runtime's live guard. Preflight before deleting
    // anything, then unlink only leaf entries (a raced-in directory fails closed).
    const credentials = readdirSync(this.sessionDir).flatMap((name) => {
      const path = join(this.sessionDir, name);
      const info = lstatSync(path);
      if (sameGuard(info)) return [];
      if (info.isDirectory()) throw new Error('Refusing to clear a session containing a nested directory');
      return [path];
    });
    for (const path of credentials) unlinkSync(path);
  }

  release(): void {
    if (this.released) return;
    this.database.close();
    this.released = true;
  }
}
