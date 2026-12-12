import { describe, expect, it } from 'bun:test';
import {
  buildBackendTestCommand,
  buildChangelogTestCommand,
  buildPythonTestCommand,
  buildUiTestCommand,
  detectCpuCores,
  parseParallelArgs,
} from '../scripts/test-parallel';

describe('Parallel Test Orchestrator (Multi-Core)', () => {
  it('detects available CPU logical cores / hardware threads', () => {
    const cores = detectCpuCores();
    expect(cores).toBeGreaterThanOrEqual(1);
    expect(Number.isInteger(cores)).toBe(true);
  });

  it('respects explicit core overrides', () => {
    expect(detectCpuCores(8)).toBe(8);
    expect(detectCpuCores(16)).toBe(16);
  });

  it('respects environment variable overrides', () => {
    const prev = process.env.TEST_CONCURRENCY;
    try {
      process.env.TEST_CONCURRENCY = '12';
      expect(detectCpuCores()).toBe(12);
    } finally {
      if (prev !== undefined) {
        process.env.TEST_CONCURRENCY = prev;
      } else {
        delete process.env.TEST_CONCURRENCY;
      }
    }
  });

  it('builds backend command with parallel worker saturation', () => {
    const cmd = buildBackendTestCommand(10, ['tests/mcp-*.test.ts'], true);
    expect(cmd).toEqual([
      'bun',
      'test',
      '--timeout=20000',
      '--parallel=10',
      '--parallel-delay=0',
      '--bail',
      'tests/mcp-*.test.ts',
    ]);
  });

  it('builds UI command with test concurrency', () => {
    const ui = buildUiTestCommand(10, true);
    expect(ui.cwd).toBe('ui');
    expect(ui.cmd).toEqual(['node', '--test', '--test-concurrency=10', 'tests/*.test.mjs', '--test-bail']);
  });

  it('builds Python command with pytest-xdist', () => {
    const py = buildPythonTestCommand(10);
    expect(py.cwd).toBe('workers/media-python');
    expect(py.cmd).toEqual(['uv', 'run', 'pytest', '-n=10', '--dist=loadscope']);
  });

  it('builds Changelog site command with parallel execution', () => {
    const site = buildChangelogTestCommand(10);
    expect(site.cwd).toBe('changelog-site');
    expect(site.cmd).toEqual(['bun', 'test', '--parallel=10']);
  });

  it('parses command line arguments properly', () => {
    const opts1 = parseParallelArgs(['--all', '--cores=12', '--bail']);
    expect(opts1.all).toBe(true);
    expect(opts1.cores).toBe(12);
    expect(opts1.bail).toBe(true);

    const opts2 = parseParallelArgs(['--ui', '-c', '6']);
    expect(opts2.ui).toBe(true);
    expect(opts2.cores).toBe(6);
    expect(opts2.backend).toBeUndefined();

    const opts3 = parseParallelArgs(['-c', '4', '--ui']);
    expect(opts3.ui).toBe(true);
    expect(opts3.cores).toBe(4);
    expect(opts3.backend).toBeUndefined();

    const opts4 = parseParallelArgs(['tests/sample.test.ts']);
    expect(opts4.backend).toBe(true);
    expect(opts4.filters).toEqual(['tests/sample.test.ts']);
  });

  it('rejects invalid or missing core counts without consuming subsequent flags', () => {
    expect(() => parseParallelArgs(['-c', '--ui'])).toThrow(
      "Option '-c' requires a positive integer argument"
    );
    expect(() => parseParallelArgs(['--cores', '--backend'])).toThrow(
      "Option '--cores' requires a positive integer argument"
    );
    expect(() => parseParallelArgs(['-c'])).toThrow(
      "Option '-c' requires a positive integer argument"
    );
    expect(() => parseParallelArgs(['--cores=0'])).toThrow(
      "Option '--cores' requires a positive integer argument"
    );
    expect(() => parseParallelArgs(['--cores=invalid'])).toThrow(
      "Option '--cores' requires a positive integer argument"
    );
  });
});
