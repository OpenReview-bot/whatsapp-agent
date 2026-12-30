import { test, expect } from 'bun:test';

const CLEAN_ENV: Record<string, string> = {
  PATH: process.env.PATH ?? '',
  HOME: process.env.HOME ?? '',
};

async function waitForDemo(port: number, timeoutMs = 25_000): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/status`);
      if (response.ok) {
        const body: unknown = await response.json();
        if (body !== null && typeof body === 'object') return { ...body };
      }
    } catch (error) {
      lastError = error;
    }
    await Bun.sleep(250);
  }
  throw lastError instanceof Error ? lastError : new Error('demo did not start in time');
}

test('bun run demo boots loopback with demo:true and seeded drafts', async () => {
  const port = 41_900 + Math.floor(Math.random() * 400);
  const proc = Bun.spawn(['bun', 'run', 'scripts/demo.ts'], {
    env: { ...CLEAN_ENV, DEMO_PORT: String(port) },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  try {
    const status = await waitForDemo(port);
    expect(status.demo).toBe(true);
    expect(status.pendingDraftsCount).toBe(3);
  } finally {
    proc.kill('SIGTERM');
    await proc.exited;
  }
}, 40_000);

test('demo refuses a non-loopback HOST, naming the variable only', async () => {
  const proc = Bun.spawn(['bun', 'run', 'scripts/demo.ts'], {
    env: { ...CLEAN_ENV, HOST: '203.0.113.7', DEMO_PORT: '41999' },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [exitCode, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stderr).text(),
  ]);
  expect(exitCode).not.toBe(0);
  expect(stderr).toContain('HOST');
  expect(stderr).not.toContain('203.0.113.7');
}, 40_000);
