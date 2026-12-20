import { describe, expect, it } from 'bun:test';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ACCOUNT_ISOLATION_INVENTORY,
  multiplexingBlocked,
} from '../src/persistence/account-isolation-inventory';

/**
 * #216 (AC-21) guard: every account-isolation scope has an owner, a migration
 * risk, and — when claimed proven — a negative test. A new store, cache,
 * worker, queue, or table that appears without an inventory entry fails here,
 * so an unproven scope can never silently join a multiplexed runtime.
 */

const ROOT = join(import.meta.dir, '..');

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(path));
    else if (entry.name.endsWith('.ts')) out.push(path);
  }
  return out;
}

const srcFiles = walk(join(ROOT, 'src')).map((path) => path.slice(ROOT.length + 1));
const claimedPaths = new Set(ACCOUNT_ISOLATION_INVENTORY.flatMap((scope) => scope.ownerPaths));

describe('account isolation inventory (#216 AC-21)', () => {
  it('every scope names an owner, a scope key, and a migration risk', () => {
    const ids = new Set<string>();
    for (const scope of ACCOUNT_ISOLATION_INVENTORY) {
      expect(scope.id.length).toBeGreaterThan(0);
      expect(ids.has(scope.id)).toBe(false);
      ids.add(scope.id);
      expect(scope.ownerPaths.length).toBeGreaterThan(0);
      for (const path of scope.ownerPaths) expect(existsSync(join(ROOT, path))).toBe(true);
      expect(scope.scopeKey.length).toBeGreaterThan(0);
      expect(['low', 'medium', 'high']).toContain(scope.migrationRisk);
      expect(scope.migrationNote.length).toBeGreaterThan(0);
    }
  });

  it('a scope claimed proven cites a negative test that exists; anything else blocks multiplexing', () => {
    for (const scope of ACCOUNT_ISOLATION_INVENTORY) {
      if (scope.proof === 'proven') {
        expect(scope.negativeTest).not.toBeNull();
        const testPath = (scope.negativeTest ?? '').split(' :: ')[0] ?? '';
        expect(existsSync(join(ROOT, testPath))).toBe(true);
        expect(multiplexingBlocked(scope)).toBe(false);
      } else {
        expect(multiplexingBlocked(scope)).toBe(true);
      }
    }
  });

  it('every store, cache, ledger, worker, and queue file is inventoried', () => {
    const uninventoried = srcFiles.filter(
      (path) => /(store|cache|ledger|worker|queue)/.test(path) && !claimedPaths.has(path),
    );
    expect(uninventoried).toEqual([]);
  });

  it('every SQLite table is created by an inventoried owner file', () => {
    const unclaimed: string[] = [];
    for (const path of srcFiles) {
      const text = readFileSync(join(ROOT, path), 'utf8');
      const tables = text.match(/CREATE TABLE(?: IF NOT EXISTS)? [a-z_]+/g) ?? [];
      if (tables.length > 0 && !claimedPaths.has(path)) unclaimed.push(path);
    }
    expect(unclaimed).toEqual([]);
  });

  it('the architecture doc lists every inventoried scope', () => {
    const doc = readFileSync(join(ROOT, 'docs/architecture/account-isolation-inventory.md'), 'utf8');
    for (const scope of ACCOUNT_ISOLATION_INVENTORY) expect(doc).toContain(scope.id);
  });
});
