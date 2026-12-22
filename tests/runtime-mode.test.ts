import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertAttachAllowed, resolveMcpChannel, resolveRuntimeMode } from '../src/runtime-mode';
import { runDoctor } from '../src/doctor';

// #202 slice 2: one explicit runtime mode; owner mode never starts a fallback socket.

const probes = (env: Record<string, string>) => ({
  bunVersion: '1.4.5', env, openStorage: () => 0, uiBuilt: () => true,
  gcloudAuthenticated: async () => true, sessionPaired: () => true,
});
const find = async (env: Record<string, string>) =>
  (await runDoctor(probes(env), { preflightOnly: true })).checks.find((check) => check.id === 'runtime-mode');

describe('resolveRuntimeMode', () => {
  test('defaults to owner and accepts only owner or legacy', () => {
    expect(resolveRuntimeMode({})).toBe('owner');
    expect(resolveRuntimeMode({ WA_RUNTIME_MODE: ' ' })).toBe('owner');
    expect(resolveRuntimeMode({ WA_RUNTIME_MODE: 'owner' })).toBe('owner');
    expect(resolveRuntimeMode({ WA_RUNTIME_MODE: 'legacy' })).toBe('legacy');
    expect(() => resolveRuntimeMode({ WA_RUNTIME_MODE: 'standalone' })).toThrow('Unsupported WA_RUNTIME_MODE');
  });
});

describe('resolveMcpChannel', () => {
  test('owner mode offers read-only tools by default and explains the way forward', () => {
    const resolved = resolveMcpChannel({});
    expect(resolved.channel).toBe('none');
    expect(resolved.note).toContain('MCP_WHATSAPP_CHANNEL=attach');
  });

  test('owner mode refuses a managed socket with the flag that allows it', () => {
    expect(() => resolveMcpChannel({ MCP_WHATSAPP_CHANNEL: 'managed' })).toThrow('needs WA_RUNTIME_MODE=legacy');
  });

  test('attach and none work in either mode', () => {
    for (const WA_RUNTIME_MODE of ['owner', 'legacy']) {
      expect(resolveMcpChannel({ WA_RUNTIME_MODE, MCP_WHATSAPP_CHANNEL: 'attach' })).toEqual({ channel: 'attach' });
      expect(resolveMcpChannel({ WA_RUNTIME_MODE, MCP_WHATSAPP_CHANNEL: 'none' })).toEqual({ channel: 'none' });
    }
  });

  test('legacy mode keeps the standalone socket, by default or by name', () => {
    expect(resolveMcpChannel({ WA_RUNTIME_MODE: 'legacy' })).toEqual({ channel: 'managed' });
    expect(resolveMcpChannel({ WA_RUNTIME_MODE: 'legacy', MCP_WHATSAPP_CHANNEL: 'managed' })).toEqual({ channel: 'managed' });
  });

  test('an unknown channel or mode is refused', () => {
    expect(() => resolveMcpChannel({ MCP_WHATSAPP_CHANNEL: 'socket' })).toThrow('Unsupported MCP_WHATSAPP_CHANNEL');
    expect(() => resolveMcpChannel({ WA_RUNTIME_MODE: 'x' })).toThrow('Unsupported WA_RUNTIME_MODE');
  });
});

describe('assertAttachAllowed', () => {
  test('keeps the attach gateway off in legacy mode', () => {
    expect(() => assertAttachAllowed({}, true)).not.toThrow();
    expect(() => assertAttachAllowed({ WA_RUNTIME_MODE: 'legacy' }, false)).not.toThrow();
    expect(() => assertAttachAllowed({ WA_RUNTIME_MODE: 'legacy' }, true)).toThrow('needs WA_RUNTIME_MODE=owner');
  });
});

describe('doctor reports the runtime mode', () => {
  test('names owner, legacy, and fails an unknown value', async () => {
    expect(await find({})).toMatchObject({ level: 'pass', label: expect.stringContaining('Runtime mode: owner') });
    expect(await find({ WA_RUNTIME_MODE: 'legacy' })).toMatchObject({ level: 'pass', label: expect.stringContaining('Runtime mode: legacy') });
    expect(await find({ WA_RUNTIME_MODE: 'other' })).toMatchObject({ level: 'fail', label: 'Unsupported WA_RUNTIME_MODE' });
  });
});

describe('the standalone MCP runner in owner mode', () => {
  test('refuses MCP_WHATSAPP_CHANNEL=managed before opening anything', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'mcp-owner-'));
    try {
      const child = Bun.spawn([process.execPath, 'src/mcp/cli.ts'], {
        env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', DATA_DIR: dataDir, MCP_WHATSAPP_CHANNEL: 'managed' },
        stdin: 'pipe', stdout: 'pipe', stderr: 'pipe',
      });
      const exitCode = await child.exited;
      const stderr = await new Response(child.stderr).text();
      expect(exitCode).not.toBe(0);
      expect(stderr).toContain('needs WA_RUNTIME_MODE=legacy');
      expect(readdirSync(dataDir)).toEqual([]);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  }, 30_000);
});
