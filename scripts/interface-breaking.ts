#!/usr/bin/env bun
/**
 * #1061 slice 3: report interface entries this branch removes, against a base ref.
 *
 *   bun run interfaces:breaking [-- --base origin/main] [--fail]
 *
 * It reports by default; `--fail` exits 1 when anything was removed. In GitHub Actions the
 * report is also written to the job summary.
 */
import { appendFileSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { LISTINGS_DIR } from './interface-listings-core';
import { removedEntries, renderRemoved } from './interface-breaking-core';

const args = process.argv.slice(2);
const baseIndex = args.indexOf('--base');
const baseRef = baseIndex >= 0 ? args[baseIndex + 1] ?? 'origin/main' : 'origin/main';
const rootDir = process.cwd();

function gitShow(ref: string, path: string): string | undefined {
  const result = Bun.spawnSync(['git', 'show', `${ref}:${path}`], { cwd: rootDir, stdout: 'pipe', stderr: 'ignore' });
  return result.exitCode === 0 ? result.stdout.toString() : undefined;
}

function baseFiles(ref: string): string[] {
  const result = Bun.spawnSync(['git', 'ls-tree', '--name-only', `${ref}:${LISTINGS_DIR}`], { cwd: rootDir, stdout: 'pipe', stderr: 'pipe' });
  if (result.exitCode !== 0) throw new Error(`cannot read ${LISTINGS_DIR} at ${ref}: ${result.stderr.toString().trim()}`);
  return result.stdout.toString().split('\n').filter((name) => name.endsWith('.txt'));
}

const base = new Map<string, string>();
for (const file of baseFiles(baseRef)) {
  const text = gitShow(baseRef, `${LISTINGS_DIR}/${file}`);
  if (text !== undefined) base.set(file, text);
}
const dir = join(rootDir, LISTINGS_DIR);
const head = new Map<string, string | undefined>();
for (const file of existsSync(dir) ? readdirSync(dir) : []) {
  if (file.endsWith('.txt')) head.set(file, readFileSync(join(dir, file), 'utf8'));
}

const report = removedEntries(base, head);
const text = renderRemoved(report, baseRef);
process.stdout.write(text);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
if (args.includes('--fail') && report.length) process.exit(1);
