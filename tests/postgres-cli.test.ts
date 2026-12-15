import { describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { testDataDir } from './helpers/test-data-dir';

async function runCli(args: string[], env: Record<string, string | undefined> = {}) {
  const cliPath = join(import.meta.dir, '..', 'src', 'persistence', 'postgres', 'cli.ts');
  const proc = Bun.spawn(['bun', cliPath, ...args], {
    env: { ...process.env, ...env },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const stdout = await new Response(proc.stdout).text();
  const stderr = await new Response(proc.stderr).text();
  const exitCode = await proc.exited;
  return { exitCode, stdout, stderr };
}

describe('Postgres CLI (src/persistence/postgres/cli.ts)', () => {
  it('prints help and exits 0 when no action is specified', async () => {
    const { exitCode, stdout, stderr } = await runCli([]);
    expect(exitCode).toBe(0);
    expect(stdout).toContain('PostgreSQL / Supabase migration');
    expect(stdout).toContain('--schema');
    expect(stdout).toContain('--inspect');
    expect(stdout).toContain('--import');
    expect(stderr).toBe('');
  });

  it('fails with exit code 1 when multiple conflicting actions are supplied', async () => {
    const { exitCode, stdout, stderr } = await runCli(['--schema', '--inspect']);
    expect(exitCode).toBe(1);
    expect(stdout).toContain('PostgreSQL / Supabase migration');
    expect(stderr).toContain('Migration stopped: Choose exactly one action');
  });

  it('fails when --inspect is missing --data-dir', async () => {
    const { exitCode, stderr } = await runCli(['--inspect', '--legacy-brand', 'my-brand']);
    expect(exitCode).toBe(1);
    expect(stderr).toContain('Migration stopped: Missing --data-dir');
  });

  it('fails when --data-dir has no value or next flag starts with --', async () => {
    const { exitCode, stderr } = await runCli(['--inspect', '--data-dir', '--legacy-brand', 'my-brand']);
    expect(exitCode).toBe(1);
    expect(stderr).toContain('Migration stopped: Missing value for --data-dir');
  });

  it('fails when --inspect is missing --legacy-brand', async () => {
    const tempDir = testDataDir('pg-cli-missing-brand');
    const { exitCode, stderr } = await runCli(['--inspect', '--data-dir', tempDir]);
    expect(exitCode).toBe(1);
    expect(stderr).toContain('Migration stopped: Missing --legacy-brand');
  });

  it('fails when --apply is passed without --import', async () => {
    const tempDir = testDataDir('pg-cli-apply-no-import');
    const { exitCode, stderr } = await runCli([
      '--inspect',
      '--apply',
      '--data-dir',
      tempDir,
      '--legacy-brand',
      'test-brand',
    ]);
    expect(exitCode).toBe(1);
    expect(stderr).toContain('Migration stopped: --apply requires --import');
  });

  it('fails when --import --apply is missing DATABASE_URL', async () => {
    const tempDir = testDataDir('pg-cli-no-db-url');
    const { exitCode, stderr } = await runCli(
      ['--import', '--apply', '--data-dir', tempDir, '--legacy-brand', 'test-brand'],
      { DATABASE_URL: '' },
    );
    expect(exitCode).toBe(1);
    expect(stderr).toContain('Migration stopped: DATABASE_URL must be set for --apply');
  });

  it('fails when no SQLite source database exists in --data-dir', async () => {
    const tempDir = testDataDir('pg-cli-empty-dir');
    mkdirSync(tempDir, { recursive: true });

    const { exitCode, stderr } = await runCli([
      '--inspect',
      '--data-dir',
      tempDir,
      '--legacy-brand',
      'brand_alpha',
    ]);

    expect(exitCode).toBe(1);
    expect(stderr).toContain('Migration stopped: No existing SQLite source databases found');
  });

  it('executes --inspect on valid directory and returns dry-run JSON manifest without DB connection', async () => {
    const tempDir = testDataDir('pg-cli-inspect');
    mkdirSync(tempDir, { recursive: true });

    // Create a minimal valid SQLite source database matching SQLITE_TABLES
    const db = new Database(join(tempDir, 'agent-quality.sqlite'));
    db.run(`
      CREATE TABLE agent_evaluations (
        brand_id TEXT,
        scenario_id TEXT,
        intent TEXT,
        resolved INTEGER,
        supported INTEGER,
        missing_source INTEGER,
        question_hash TEXT,
        created_at INTEGER,
        PRIMARY KEY (brand_id, scenario_id)
      )
    `);
    db.close();

    const { exitCode, stdout, stderr } = await runCli([
      '--inspect',
      '--data-dir',
      tempDir,
      '--legacy-brand',
      'brand_alpha',
    ]);

    expect(exitCode).toBe(0);
    expect(stderr).toBe('');
    const parsed = JSON.parse(stdout);
    expect(parsed.applied).toBe(false);
    expect(parsed.note).toBe('Dry run only; no PostgreSQL changes');
    expect(typeof parsed.fingerprint).toBe('string');
    expect(Array.isArray(parsed.files)).toBe(true);
    expect(Array.isArray(parsed.tables)).toBe(true);
  });

  it('executes --import dry-run when --apply is omitted', async () => {
    const tempDir = testDataDir('pg-cli-import-dry');
    mkdirSync(tempDir, { recursive: true });

    const db = new Database(join(tempDir, 'agent-quality.sqlite'));
    db.run(`
      CREATE TABLE agent_evaluations (
        brand_id TEXT,
        scenario_id TEXT,
        intent TEXT,
        resolved INTEGER,
        supported INTEGER,
        missing_source INTEGER,
        question_hash TEXT,
        created_at INTEGER,
        PRIMARY KEY (brand_id, scenario_id)
      )
    `);
    db.close();

    const { exitCode, stdout, stderr } = await runCli([
      '--import',
      '--data-dir',
      tempDir,
      '--legacy-brand',
      'brand_alpha',
    ]);

    expect(exitCode).toBe(0);
    expect(stderr).toBe('');
    const parsed = JSON.parse(stdout);
    expect(parsed.applied).toBe(false);
    expect(parsed.note).toBe('Dry run only; no PostgreSQL changes');
  });
});
