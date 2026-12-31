import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { insideDataDir } from '../src/cli-contact-command';

// #1060: a contact export holds a customer's messages, so it is never written into the data
// directory, where a backup or a restore would carry it along.
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function layout() {
  const root = mkdtempSync(join(tmpdir(), 'export-path-'));
  dirs.push(root);
  const dataDir = join(root, 'data');
  const outside = join(root, 'exports');
  mkdirSync(join(dataDir, 'sub'), { recursive: true });
  mkdirSync(outside);
  return { root, dataDir, outside };
}

describe('contact export path (#1060)', () => {
  test('a file in the data directory or below it is refused', () => {
    const { dataDir } = layout();
    expect(insideDataDir(join(dataDir, 'x.json'), dataDir)).toBe(true);
    expect(insideDataDir(join(dataDir, 'sub', 'x.json'), dataDir)).toBe(true);
  });

  test('a file next to the data directory is allowed, even with a similar name', () => {
    const { root, dataDir, outside } = layout();
    expect(insideDataDir(join(outside, 'x.json'), dataDir)).toBe(false);
    mkdirSync(join(root, 'data-exports'));
    expect(insideDataDir(join(root, 'data-exports', 'x.json'), dataDir)).toBe(false);
  });

  test('a symlink that points into the data directory is followed and refused', () => {
    const { root, dataDir } = layout();
    symlinkSync(dataDir, join(root, 'link'));
    expect(insideDataDir(join(root, 'link', 'x.json'), dataDir)).toBe(true);
  });
});
