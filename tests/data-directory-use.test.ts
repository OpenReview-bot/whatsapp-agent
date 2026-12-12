import { afterEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DataDirectoryUse } from '../src/persistence/data-directory-use';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'data-use-'));
  dirs.push(dir);
  return dir;
}

describe('who is using a data directory (#249)', () => {
  it('lets several runtimes share a data directory', () => {
    const dir = scratch();
    const first = DataDirectoryUse.share(dir);
    const second = DataDirectoryUse.share(dir);
    first.release();
    second.release();
  });

  it('refuses maintenance while a runtime shares the directory, and allows it once the runtime stops', () => {
    const dir = scratch();
    const runtime = DataDirectoryUse.share(dir);
    expect(() => DataDirectoryUse.takeOver(dir)).toThrow(/in use by a running agent/);
    runtime.release();
    DataDirectoryUse.takeOver(dir).release();
  });

  it('keeps a runtime from starting while maintenance runs', () => {
    const dir = scratch();
    const maintenance = DataDirectoryUse.takeOver(dir);
    expect(() => DataDirectoryUse.share(dir)).toThrow(/maintenance/);
    maintenance.release();
    DataDirectoryUse.share(dir).release();
  });

  it('takes no lock and makes no folder for an in-memory data directory', () => {
    const before = existsSync(join(process.cwd(), ':memory:'));
    DataDirectoryUse.share(':memory:').release();
    DataDirectoryUse.takeOver(':memory:').release();
    expect(existsSync(join(process.cwd(), ':memory:'))).toBe(before);
  });
});
