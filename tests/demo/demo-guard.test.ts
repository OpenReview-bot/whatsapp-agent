import { test, expect } from 'bun:test';
import { join } from 'node:path';
import {
  assertDemoEnvironment,
  DemoRefusalError,
  isLoopbackHost,
  resolveDemoDataDir,
  DEMO_FORBIDDEN_VARS,
  type DemoEnv,
} from '../../src/demo/demo-guard';

function refusalFor(env: DemoEnv): DemoRefusalError {
  try {
    assertDemoEnvironment(env);
  } catch (error) {
    if (error instanceof DemoRefusalError) return error;
    throw error;
  }
  throw new Error('expected demo environment to be refused');
}

test('loopback hosts pass, everything else fails closed', () => {
  for (const host of ['127.0.0.1', '::1', 'localhost', '[::1]', ' LOCALHOST ']) {
    expect(isLoopbackHost(host)).toBe(true);
  }
  for (const host of ['0.0.0.0', '192.168.1.10', 'example.com', '127.0.0.2', '']) {
    expect(isLoopbackHost(host)).toBe(false);
  }
});

test('non-loopback HOST refuses, naming HOST and never its value', () => {
  const refusal = refusalFor({ HOST: '203.0.113.7' });
  expect(refusal.variable).toBe('HOST');
  expect(refusal.message).not.toContain('203.0.113.7');
});

test('each real-deployment variable refuses by name only', () => {
  for (const name of DEMO_FORBIDDEN_VARS) {
    const refusal = refusalFor({ [name]: 'sentinel-value' });
    expect(refusal.variable).toBe(name);
    expect(refusal.message).not.toContain('sentinel-value');
  }
});

test('credential-shaped variable names refuse; clean and loopback envs pass', () => {
  expect(refusalFor({ SOME_PROVIDER_API_KEY: 'x' }).variable).toBe('SOME_PROVIDER_API_KEY');
  expect(() => assertDemoEnvironment({})).not.toThrow();
  expect(() => assertDemoEnvironment({ HOST: '127.0.0.1', PORT: '41731' })).not.toThrow();
  expect(() => assertDemoEnvironment({ AGENT_DASHBOARD_TOKEN: '  ' })).not.toThrow();
});

test('demo data dir is per-pid under temp and never the production dir', () => {
  const dir = resolveDemoDataDir({ env: {}, pid: 4242, tmpRoot: '/tmp/demo-test', cwd: '/srv/app' });
  expect(dir).toBe(join('/tmp/demo-test', 'whatsapp-agent-demo-4242'));
  expect(dir).not.toContain(join('/srv/app', 'data'));
  const other = resolveDemoDataDir({ env: {}, pid: 4243, tmpRoot: '/tmp/demo-test', cwd: '/srv/app' });
  expect(other).not.toBe(dir);
});

test('demo data dir refuses overlap with configured DATA_DIR', () => {
  expect(() => resolveDemoDataDir({
    env: { DATA_DIR: '/tmp/demo-test' },
    pid: 4242,
    tmpRoot: '/tmp/demo-test',
    cwd: '/srv/app',
  })).toThrow(DemoRefusalError);
  expect(() => resolveDemoDataDir({
    env: { DATA_DIR: 'data' },
    pid: 4242,
    tmpRoot: '/srv/app/data/tmp',
    cwd: '/srv/app',
  })).toThrow(DemoRefusalError);
});
