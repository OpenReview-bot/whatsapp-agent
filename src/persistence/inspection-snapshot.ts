/**
 * #1060 slice 1: operator reads go through a private copy of the main
 * database, never the live file.
 *
 * `VACUUM INTO` on a read-only connection writes one consistent copy of the
 * database, write-ahead log included, into a fresh owner-only folder, so a
 * running agent's file is neither written nor locked for longer than one
 * read. The copy is then opened with the normal stores. If opening it would
 * upgrade its schema, the data directory belongs to an older release: the
 * read is refused, so an inspection never stands in for an upgrade.
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStore } from '../domain/memory-store';
import { openReadOnlyDatabase } from './sqlite/datastore';
import { DATA_FILES, existingDataFilePath } from './sqlite/data-files';
import { readSchemaVersions, type SchemaVersion } from './sqlite/migrations';

export type InspectionRefusal = 'no_data' | 'schema_behind';

export class InspectionRefusedError extends Error {
  constructor(readonly code: InspectionRefusal, message: string) {
    super(message);
  }
}

export interface InspectionSnapshot {
  memory: MemoryStore;
  /** The private copy of the main database, for reads the stores do not offer. */
  path: string;
  /** Closes the copy and deletes it. */
  close(): void;
}

const versionKey = (versions: readonly SchemaVersion[]) =>
  versions.map(({ store, version }) => `${store}@${version}`).join(',');

function quoteLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function copyMainDatabase(source: string, target: string): SchemaVersion[] {
  const db = openReadOnlyDatabase(source);
  try {
    const versions = readSchemaVersions(db);
    db.run(`VACUUM INTO ${quoteLiteral(target)}`);
    return versions;
  } finally {
    db.close();
  }
}

const behind = () => new InspectionRefusedError('schema_behind',
  'This data directory was written by an older release. Upgrade it (bun run cli upgrade) before inspecting it.');

/** Opens a private, disposable copy of the main database of `dataDir` for reading. */
export function openInspectionSnapshot(dataDir: string): InspectionSnapshot {
  const source = existingDataFilePath('main', dataDir);
  if (!existsSync(source)) throw new InspectionRefusedError('no_data', `No main database in ${dataDir} yet.`);
  const dir = mkdtempSync(join(tmpdir(), 'wa-inspect-'));
  const discard = () => rmSync(dir, { recursive: true, force: true });
  try {
    const target = join(dir, DATA_FILES.main.file);
    const before = copyMainDatabase(source, target);
    if (before.length === 0) throw behind();
    const memory = new MemoryStore({ dataDir: dir });
    const check = openReadOnlyDatabase(target);
    let after: SchemaVersion[];
    try {
      after = readSchemaVersions(check);
    } finally {
      check.close();
    }
    if (versionKey(before) !== versionKey(after)) {
      memory.close();
      throw behind();
    }
    return {
      memory,
      path: target,
      close: () => {
        memory.close();
        discard();
      },
    };
  } catch (error) {
    discard();
    throw error;
  }
}
