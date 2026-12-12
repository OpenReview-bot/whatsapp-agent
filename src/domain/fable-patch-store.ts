import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FablePatchSnapshot } from './fable-patch';
import { isRecord } from './sqlite-values';
import { STATE_FILES } from '../persistence/sqlite/data-files';

const MAX_SNAPSHOTS = 10;

export class FablePatchSnapshotStore {
  private readonly ephemeral: FablePatchSnapshot[] = [];

  constructor(private readonly directory: string | undefined) {}

  private filePath(): string {
    if (!this.directory) throw new Error('Snapshot storage directory unavailable');
    return join(this.directory, STATE_FILES.fablePatchSnapshots.file);
  }

  private readAll(): FablePatchSnapshot[] {
    if (!this.directory) return [...this.ephemeral];
    try {
      const raw = JSON.parse(readFileSync(this.filePath(), 'utf8'));
      if (!Array.isArray(raw)) return [];
      return raw.filter(
        (item): item is FablePatchSnapshot =>
          isRecord(item) &&
          typeof item.id === 'string' &&
          typeof item.createdAt === 'string' &&
          typeof item.label === 'string' &&
          isRecord(item.config),
      );
    } catch (error) {
      if (isRecord(error) && error.code === 'ENOENT') return [];
      throw error;
    }
  }

  private writeAll(snapshots: FablePatchSnapshot[]): void {
    const trimmed = snapshots.slice(0, MAX_SNAPSHOTS);
    if (!this.directory) {
      this.ephemeral.length = 0;
      this.ephemeral.push(...trimmed);
      return;
    }
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const target = this.filePath();
    const temporary = `${target}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify(trimmed, null, 2), { mode: 0o600, flag: 'wx' });
      renameSync(temporary, target);
    } finally {
      rmSync(temporary, { force: true });
    }
  }

  list(): FablePatchSnapshot[] {
    return this.readAll();
  }

  save(snapshot: Omit<FablePatchSnapshot, 'id' | 'createdAt'> & Partial<Pick<FablePatchSnapshot, 'id' | 'createdAt'>>): FablePatchSnapshot {
    const entry: FablePatchSnapshot = {
      id: snapshot.id ?? randomUUID(),
      createdAt: snapshot.createdAt ?? new Date().toISOString(),
      label: snapshot.label,
      config: snapshot.config,
    };
    const next = [entry, ...this.readAll().filter((s) => s.id !== entry.id)].slice(0, MAX_SNAPSHOTS);
    this.writeAll(next);
    return entry;
  }

  get(id: string): FablePatchSnapshot | undefined {
    return this.readAll().find((s) => s.id === id);
  }

  latest(): FablePatchSnapshot | undefined {
    return this.readAll()[0];
  }
}
