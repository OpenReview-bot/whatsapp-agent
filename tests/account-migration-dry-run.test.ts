import { afterEach, describe, expect, it } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ACCOUNT_REGISTRY_FILE, openAccountRegistry } from '../src/accounts/account-binding';
import { migrateAccountCommand } from '../src/cli-operations-command';

const roots: string[] = [];
const saved = { registry: process.env.WA_ACCOUNT_REGISTRY_DIR, dataDir: process.env.DATA_DIR, exitCode: process.exitCode };
const log = console.log;
const error = console.error;

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  if (saved.registry === undefined) delete process.env.WA_ACCOUNT_REGISTRY_DIR;
  else process.env.WA_ACCOUNT_REGISTRY_DIR = saved.registry;
  if (saved.dataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = saved.dataDir;
  process.exitCode = saved.exitCode;
  console.log = log;
  console.error = error;
});

function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), 'wa-migrate-866-'));
  roots.push(root);
  return root;
}

/** Runs the command with its output captured, so the plan can be read back. */
function dryRun(accountId: string, workDir: string): string[] {
  const lines: string[] = [];
  console.log = (...parts: unknown[]) => { lines.push(parts.join(' ')); };
  console.error = (...parts: unknown[]) => { lines.push(parts.join(' ')); };
  process.exitCode = 0;
  migrateAccountCommand([accountId, '--work', workDir]);
  console.log = log;
  console.error = error;
  return lines;
}

describe('#866 migrate-account dry run', () => {
  it('creates no registry folder or database when the registry does not exist yet', () => {
    const root = scratch();
    const registryDir = join(root, 'registry');
    process.env.WA_ACCOUNT_REGISTRY_DIR = registryDir;
    process.env.DATA_DIR = join(root, 'data');

    const output = dryRun('acct_sales', join(root, 'work'));

    expect(existsSync(registryDir)).toBe(false);
    expect(output.join('\n')).toContain('Blocked:');
    expect(process.exitCode).toBe(1);
  });

  it('leaves an existing registry folder, its mode and its database as they were', () => {
    const root = scratch();
    const registryDir = join(root, 'registry');
    const registry = openAccountRegistry(registryDir);
    const created = registry.create({
      label: 'Sales', transport: 'baileys', brandId: 'default', dataDir: join(root, 'acct-sales'), sessionDir: join(root, 'acct-sales', 'session'),
    }, 'owner', 1_000);
    if (!created.ok) throw new Error(created.refusal);
    chmodSync(registryDir, 0o755);
    const before = { mode: statSync(registryDir).mode & 0o777, files: readdirSync(registryDir).toSorted(), db: statSync(join(registryDir, ACCOUNT_REGISTRY_FILE)).mtimeMs };
    process.env.WA_ACCOUNT_REGISTRY_DIR = registryDir;
    process.env.DATA_DIR = join(root, 'data');

    const output = dryRun(created.value.id, join(root, 'work'));

    expect(statSync(registryDir).mode & 0o777).toBe(before.mode);
    expect(readdirSync(registryDir).toSorted()).toEqual(before.files);
    expect(statSync(join(registryDir, ACCOUNT_REGISTRY_FILE)).mtimeMs).toBe(before.db);
    const plan: unknown = JSON.parse(output.slice(0, -1).join('\n'));
    expect(plan).toMatchObject({ accountId: created.value.id, targetDataDir: join(root, 'acct-sales') });
  });
});
