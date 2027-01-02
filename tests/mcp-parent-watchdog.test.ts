import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  resolveParentWatchdogIntervalMs,
  startParentWatchdog,
} from '../src/mcp/parent-watchdog';

// #1199: stdio MCP parent watchdog. When an intermediate wrapper keeps stdin open after the
// MCP client dies, the server never sees EOF and leaks; polling the parent pid catches the
// reparent and exits instead. HTTP/SSE transports never start it.

function fakeScheduler() {
  const state: { callback?: () => void; intervalMs?: number; cleared: string[] } = { cleared: [] };
  return {
    state,
    schedule: (callback: () => void, intervalMs: number) => {
      state.callback = callback;
      state.intervalMs = intervalMs;
      return () => { state.cleared.push('timer-handle'); };
    },
    tick: () => state.callback?.(),
  };
}

describe('parent watchdog interval (#1199)', () => {
  test('defaults to 30s, 0 disables, positive values are floored and capped', () => {
    expect(resolveParentWatchdogIntervalMs({})).toBe(30_000);
    expect(resolveParentWatchdogIntervalMs({ WA_MCP_PARENT_WATCHDOG_S: '' })).toBe(30_000);
    expect(resolveParentWatchdogIntervalMs({ WA_MCP_PARENT_WATCHDOG_S: '0' })).toBe(0);
    expect(resolveParentWatchdogIntervalMs({ WA_MCP_PARENT_WATCHDOG_S: '5' })).toBe(5_000);
    expect(resolveParentWatchdogIntervalMs({ WA_MCP_PARENT_WATCHDOG_S: '0.1' })).toBe(1_000);
    expect(resolveParentWatchdogIntervalMs({ WA_MCP_PARENT_WATCHDOG_S: '999999' })).toBe(3_600_000);
  });

  test('an unparsable or negative value falls back to the default, never to disabled', () => {
    expect(resolveParentWatchdogIntervalMs({ WA_MCP_PARENT_WATCHDOG_S: 'soon' })).toBe(30_000);
    expect(resolveParentWatchdogIntervalMs({ WA_MCP_PARENT_WATCHDOG_S: '-5' })).toBe(30_000);
  });
});

describe('parent watchdog polling (#1199)', () => {
  test('exits once, with one log line, when the parent pid changes', () => {
    const scheduler = fakeScheduler();
    let ppid = 4242;
    let deaths = 0;
    const logs: string[] = [];
    const watchdog = startParentWatchdog({
      env: {},
      platform: 'linux',
      probeParentPid: () => ppid,
      onParentDeath: () => { deaths += 1; },
      log: (line) => logs.push(line),
      schedule: scheduler.schedule,
    });
    expect(watchdog).toBeDefined();
    expect(scheduler.state.intervalMs).toBe(30_000);

    scheduler.tick();
    expect(deaths).toBe(0);

    ppid = 1; // reparented to init after the client died
    scheduler.tick();
    expect(deaths).toBe(1);
    expect(logs).toHaveLength(1);
    expect(scheduler.state.cleared).toEqual(['timer-handle']);

    scheduler.tick();
    expect(deaths).toBe(1);
    expect(logs).toHaveLength(1);
  });

  test('a probe failure is ignored instead of causing a false exit', () => {
    const scheduler = fakeScheduler();
    const probes = [4242, Number.NaN, 0, -1, 4242];
    let deaths = 0;
    startParentWatchdog({
      env: { WA_MCP_PARENT_WATCHDOG_S: '2' },
      platform: 'darwin',
      probeParentPid: () => probes.shift() ?? 4242,
      onParentDeath: () => { deaths += 1; },
      log: () => undefined,
      schedule: scheduler.schedule,
    });
    expect(scheduler.state.intervalMs).toBe(2_000);
    scheduler.tick();
    scheduler.tick();
    scheduler.tick();
    scheduler.tick();
    expect(deaths).toBe(0);
  });

  test('stop() clears the timer and later ticks do nothing', () => {
    const scheduler = fakeScheduler();
    let ppid = 4242;
    let deaths = 0;
    const watchdog = startParentWatchdog({
      env: {},
      platform: 'linux',
      probeParentPid: () => ppid,
      onParentDeath: () => { deaths += 1; },
      log: () => undefined,
      schedule: scheduler.schedule,
    });
    watchdog?.stop();
    expect(scheduler.state.cleared).toEqual(['timer-handle']);
    ppid = 1;
    scheduler.tick();
    expect(deaths).toBe(0);
  });

  test('disabled, Windows, and already-parentless starts are documented no-ops', () => {
    for (const options of [
      { env: { WA_MCP_PARENT_WATCHDOG_S: '0' }, platform: 'linux', initialPpid: 4242 },
      { env: {}, platform: 'win32', initialPpid: 4242 },
      { env: {}, platform: 'linux', initialPpid: 1 },
    ]) {
      const scheduler = fakeScheduler();
      const watchdog = startParentWatchdog({
        env: options.env,
        platform: options.platform,
        probeParentPid: () => options.initialPpid,
        onParentDeath: () => { throw new Error('must not fire'); },
        log: () => undefined,
        schedule: scheduler.schedule,
      });
      expect(watchdog).toBeUndefined();
      expect(scheduler.state.callback).toBeUndefined();
    }
  });
});

describe('parent watchdog wiring (#1199)', () => {
  test('only the stdio entrypoint starts it, before the runtime is built', () => {
    const cli = readFileSync('src/mcp/cli.ts', 'utf8');
    expect(cli).toContain('startParentWatchdog');
    expect(cli.indexOf('startParentWatchdog')).toBeLessThan(cli.indexOf('createStandaloneRuntime(channel'));
    const http = readFileSync('src/mcp/http-endpoint.ts', 'utf8');
    expect(http).not.toContain('parent-watchdog');
  });

  test('the watchdog itself never touches stdin or exits the process (EOF stays soft)', () => {
    const source = readFileSync('src/mcp/parent-watchdog.ts', 'utf8');
    expect(source).not.toContain('process.stdin');
    expect(source).not.toContain('process.exit');
  });
});
