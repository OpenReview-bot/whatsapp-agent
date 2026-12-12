#!/usr/bin/env bun
/**
 * Universal Multi-Core Parallel Test Orchestrator
 *
 * Discovers available CPU physical/logical cores and saturates hardware threads
 * across all project test suites (Bun test workers, Node UI test concurrency,
 * Pytest xdist multi-worker, and Changelog-site).
 */

import { availableParallelism, cpus } from 'node:os';
import { join } from 'node:path';

export interface ParallelTestOptions {
  all?: boolean;
  backend?: boolean;
  ui?: boolean;
  python?: boolean;
  changelog?: boolean;
  cores?: number;
  bail?: boolean;
  filters?: string[];
}

export interface SuiteExecutionResult {
  name: string;
  command: string[];
  durationMs: number;
  exitCode: number;
  success: boolean;
}

/**
 * Detect available CPU logical cores / hardware threads reliably.
 */
export function detectCpuCores(override?: number): number {
  if (override && override > 0) {
    return Math.floor(override);
  }
  const envVal = process.env.TEST_CONCURRENCY || process.env.TEST_CORES;
  if (envVal) {
    const parsed = parseInt(envVal, 10);
    if (!Number.isNaN(parsed) && parsed > 0) {
      return parsed;
    }
  }
  try {
    if (typeof availableParallelism === 'function') {
      const cores = availableParallelism();
      if (cores > 0) return cores;
    }
  } catch {
    // fallback
  }
  const list = cpus();
  return Array.isArray(list) && list.length > 0 ? list.length : 4;
}

/**
 * Build backend command line with full worker saturation.
 */
export function buildBackendTestCommand(cores: number, filters: string[] = [], bail = false): string[] {
  const cmd = ['bun', 'test', '--timeout=20000', `--parallel=${cores}`, '--parallel-delay=0'];
  if (bail) {
    cmd.push('--bail');
  }
  if (filters.length > 0) {
    cmd.push(...filters);
  }
  return cmd;
}

/**
 * Build UI command line with full test concurrency.
 */
export function buildUiTestCommand(cores: number, bail = false): { cwd: string; cmd: string[] } {
  const cmd = ['node', '--test', `--test-concurrency=${cores}`, 'tests/*.test.mjs'];
  if (bail) {
    cmd.push('--test-bail');
  }
  return {
    cwd: 'ui',
    cmd,
  };
}

/**
 * Build Python test command using pytest-xdist.
 */
export function buildPythonTestCommand(cores: number): { cwd: string; cmd: string[] } {
  return {
    cwd: 'workers/media-python',
    cmd: ['uv', 'run', 'pytest', `-n=${cores}`, '--dist=loadscope'],
  };
}

/**
 * Build Changelog site test command.
 */
export function buildChangelogTestCommand(cores: number): { cwd: string; cmd: string[] } {
  return {
    cwd: 'changelog-site',
    cmd: ['bun', 'test', `--parallel=${cores}`],
  };
}

/**
 * Parse CLI arguments into typed options.
 */
export function parseParallelArgs(args: string[]): ParallelTestOptions {
  const options: ParallelTestOptions = {
    filters: [],
  };

  for (let i = 0; i < args.length; i++) {
    const rawArg = args[i];
    if (typeof rawArg !== 'string') continue;

    if (rawArg === '--all') {
      options.all = true;
    } else if (rawArg === '--backend') {
      options.backend = true;
    } else if (rawArg === '--ui') {
      options.ui = true;
    } else if (rawArg === '--python') {
      options.python = true;
    } else if (rawArg === '--changelog') {
      options.changelog = true;
    } else if (rawArg === '--bail') {
      options.bail = true;
    } else if (rawArg === '--cores' || rawArg === '-c') {
      const nextArg = args[i + 1];
      if (typeof nextArg === 'string' && /^[1-9]\d*$/.test(nextArg)) {
        options.cores = parseInt(nextArg, 10);
        i++;
      } else {
        throw new Error(`Option '${rawArg}' requires a positive integer argument`);
      }
    } else if (rawArg.startsWith('--cores=')) {
      const val = rawArg.slice('--cores='.length);
      if (/^[1-9]\d*$/.test(val)) {
        options.cores = parseInt(val, 10);
      } else {
        throw new Error(`Option '--cores' requires a positive integer argument`);
      }
    } else if (rawArg === '--help' || rawArg === '-h') {
      printHelp();
      process.exit(0);
    } else if (!rawArg.startsWith('-')) {
      options.filters?.push(rawArg);
    }
  }

  // Default to backend if nothing selected
  if (!options.all && !options.backend && !options.ui && !options.python && !options.changelog) {
    options.backend = true;
  }

  return options;
}

function printHelp(): void {
  console.log(`
Universal Multi-Core Parallel Test Orchestrator
------------------------------------------------
Usage: bun run scripts/test-parallel.ts [options] [patterns...]

Options:
  --all             Run all suites (backend, UI, Python media, changelog)
  --backend         Run backend test suite with bun test --parallel (default)
  --ui              Run UI test suite with node --test --test-concurrency
  --python          Run Python media-python suite with pytest -n <cores>
  --changelog       Run changelog-site test suite with bun test --parallel
  --cores, -c <N>   Override number of parallel CPU worker cores
  --bail            Exit immediately upon the first suite failure
  --help, -h        Display this help message

Examples:
  bun run scripts/test-parallel.ts                       # Backend tests across all cores
  bun run scripts/test-parallel.ts --all                 # All suites in parallel
  bun run scripts/test-parallel.ts tests/mcp-*.test.ts   # Filtered backend tests in parallel
  bun run scripts/test-parallel.ts --ui                  # UI test suite in parallel
`);
}

/**
 * Execute command asynchronously with live inherited I/O using Bun.spawn.
 */
async function runCommand(cmd: string[], cwd?: string): Promise<number> {
  try {
    const targetDir = cwd ? join(process.cwd(), cwd) : process.cwd();
    const proc = Bun.spawn(cmd, {
      cwd: targetDir,
      stdio: ['inherit', 'inherit', 'inherit'],
      env: process.env,
    });
    const code = await proc.exited;
    return code ?? 0;
  } catch (err) {
    console.error(`Failed to execute ${cmd.join(' ')}:`, err);
    return 1;
  }
}

/**
 * Main execution orchestration.
 */
export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  let options: ParallelTestOptions;
  try {
    options = parseParallelArgs(argv);
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  const cores = detectCpuCores(options.cores);

  console.log('='.repeat(64));
  console.log(`⚡ Multi-Core Parallel Test Suite Runner`);
  console.log(`   Cores / Workers: ${cores} threads across all physical/logical cores`);
  console.log(`   Platform: ${process.platform} (${process.arch})`);
  console.log('='.repeat(64));

  const results: SuiteExecutionResult[] = [];
  const totalStartTime = performance.now();

  const suitesToRun: Array<{
    name: string;
    action: () => Promise<SuiteExecutionResult>;
  }> = [];

  if (options.all || options.backend) {
    suitesToRun.push({
      name: 'Backend Test Pyramid (Bun)',
      action: async () => {
        const cmd = buildBackendTestCommand(cores, options.filters, options.bail);
        console.log(`\n🚀 [1/X] Running Backend Suite (${cores} workers in parallel)...`);
        console.log(`   $ ${cmd.join(' ')}`);
        const start = performance.now();
        const exitCode = await runCommand(cmd);
        return {
          name: 'Backend Tests',
          command: cmd,
          durationMs: performance.now() - start,
          exitCode,
          success: exitCode === 0,
        };
      },
    });
  }

  if (options.all || options.ui) {
    suitesToRun.push({
      name: 'UI SSR & Component Suite (Node)',
      action: async () => {
        const { cwd, cmd } = buildUiTestCommand(cores, options.bail);
        console.log(`\n🎨 [2/X] Running UI Suite (concurrency: ${cores})...`);
        console.log(`   $ (cd ${cwd} && ${cmd.join(' ')})`);
        const start = performance.now();
        const exitCode = await runCommand(cmd, cwd);
        return {
          name: 'UI Tests',
          command: cmd,
          durationMs: performance.now() - start,
          exitCode,
          success: exitCode === 0,
        };
      },
    });
  }

  if (options.all || options.python) {
    suitesToRun.push({
      name: 'Media Python Worker Suite (Pytest-Xdist)',
      action: async () => {
        const { cwd, cmd } = buildPythonTestCommand(cores);
        console.log(`\n🐍 [3/X] Running Python Suite (xdist: ${cores} workers)...`);
        console.log(`   $ (cd ${cwd} && ${cmd.join(' ')})`);
        const start = performance.now();
        const exitCode = await runCommand(cmd, cwd);
        return {
          name: 'Python Media Worker Tests',
          command: cmd,
          durationMs: performance.now() - start,
          exitCode,
          success: exitCode === 0,
        };
      },
    });
  }

  if (options.all || options.changelog) {
    suitesToRun.push({
      name: 'Changelog Site Suite (Bun)',
      action: async () => {
        const { cwd, cmd } = buildChangelogTestCommand(cores);
        console.log(`\n📰 [4/X] Running Changelog Site Suite (${cores} workers)...`);
        console.log(`   $ (cd ${cwd} && ${cmd.join(' ')})`);
        const start = performance.now();
        const exitCode = await runCommand(cmd, cwd);
        return {
          name: 'Changelog Site Tests',
          command: cmd,
          durationMs: performance.now() - start,
          exitCode,
          success: exitCode === 0,
        };
      },
    });
  }

  for (const suite of suitesToRun) {
    const res = await suite.action();
    results.push(res);
    if (!res.success && options.bail) {
      console.error(`\n❌ Suite "${suite.name}" failed with code ${res.exitCode}. Bailing early.`);
      break;
    }
  }

  const totalDurationSec = ((performance.now() - totalStartTime) / 1000).toFixed(2);
  const allPassed = results.every((r) => r.success);

  console.log('\n' + '='.repeat(64));
  console.log(`🏁 Parallel Test Execution Summary (${totalDurationSec}s total)`);
  console.log('='.repeat(64));
  for (const res of results) {
    const status = res.success ? '✅ PASS' : '❌ FAIL';
    const dur = (res.durationMs / 1000).toFixed(2) + 's';
    console.log(`  ${status.padEnd(8)} ${res.name.padEnd(30)} ${dur.padStart(8)} (exit code: ${res.exitCode})`);
  }
  console.log('='.repeat(64));

  return allPassed ? 0 : 1;
}

if (import.meta.main) {
  void main()
    .then((code) => {
      process.exit(code);
    })
    .catch((err) => {
      console.error('Fatal test runner error:', err);
      process.exit(1);
    });
}
