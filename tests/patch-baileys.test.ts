import { afterEach, describe, expect, it } from 'bun:test';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const originalScript = join(import.meta.dir, '..', 'patch-baileys.mjs');
const fixtures: string[] = [];

// 7.2.4 upstream shape: requestOfflineBatch loops OFFLINE_BATCH_SIZE batches,
// noteOfflineStanza re-arms the next request per arriving offline stanza, and
// only the CB:ib,,offline end marker stops the catch-up (FL-057 full drain).
const socket724 = [
  "import { OFFLINE_BATCH_SIZE } from '../Defaults/index.js';",
  'const handleFrame = (frame) => { noteOfflineStanza(frame); };',
  'const requestOfflineBatch = async () => {',
  "  await sendNode({ tag: 'ib', attrs: {}, content: [{ tag: 'offline_batch', attrs: { count: OFFLINE_BATCH_SIZE.toString() } }] });",
  '};',
  'const noteOfflineStanza = (frame) => { if (offlineCatchUpActive) void requestOfflineBatch(); };',
  "ws.on('CB:ib,,offline_preview', async () => { offlineCatchUpActive = true; await requestOfflineBatch(); });",
  "ws.on('CB:ib,,offline', () => { stopOfflineCatchUp(); });",
  ''
].join('\n');

function runInstallerPatch(source: string, socketSource: string | null = socket724) {
  const root = mkdtempSync(join(tmpdir(), 'wa-baileys-patch-'));
  fixtures.push(root);
  const target = join(root, 'node_modules', '@whiskeysockets', 'baileys', 'lib', 'Utils', 'validate-connection.js');
  mkdirSync(join(root, 'node_modules', '@whiskeysockets', 'baileys', 'lib', 'Utils'), { recursive: true });
  writeFileSync(target, source);
  const socketTarget = join(root, 'node_modules', '@whiskeysockets', 'baileys', 'lib', 'Socket', 'socket.js');
  if (socketSource !== null) {
    mkdirSync(join(root, 'node_modules', '@whiskeysockets', 'baileys', 'lib', 'Socket'), { recursive: true });
    writeFileSync(socketTarget, socketSource);
  }
  copyFileSync(originalScript, join(root, 'patch-baileys.mjs'));
  const result = Bun.spawnSync({
    cmd: [process.execPath, join(root, 'patch-baileys.mjs')],
    cwd: root,
    stdout: 'pipe',
    stderr: 'pipe'
  });
  return {
    result,
    source: readFileSync(target, 'utf8'),
    socket: socketSource === null ? null : readFileSync(socketTarget, 'utf8'),
    stdout: result.stdout?.toString() ?? '',
    stderr: result.stderr?.toString() ?? ''
  };
}

afterEach(() => {
  for (const root of fixtures.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('Baileys postinstall patch correctness', () => {
  const baseline = 'passive: true,\n        pull: true,\nlidDbMigrated: false\n';
  it('replaces both exact protocol fields and succeeds', () => {
    const { result, source } = runInstallerPatch(baseline);
    expect(result.exitCode).toBe(0);
    expect(source).toContain('passive: false,');
    expect(source).toContain('/* lidDbMigrated removed */');
  });

  it('never claims patch success if whitespace prevents the replacement', () => {
    const { result, source, stdout } = runInstallerPatch('passive: true,\n\tpull: true,\nlidDbMigrated: false\n');
    expect(source).toContain('passive: false,');
    expect(source).not.toContain('passive: true,');
    expect(result.exitCode).toBe(0);
    expect(stdout).toContain('patched: passive flag');
  });

  it('fails loudly when a required patch target is missing', () => {
    const { result, stdout } = runInstallerPatch('unrelated source\n');
    expect(result.exitCode).not.toBe(0);
    expect(stdout).not.toContain('patch complete');
  });

  it('does not leave a partial first patch when the second required target is absent', () => {
    const source = 'passive: true,\n        pull: true,\n';
    const result = runInstallerPatch(source);
    expect(result.result.exitCode).not.toBe(0);
    expect(result.source).toBe(source);
    expect(result.stdout).not.toContain('patch complete');
  });

  it('is idempotent for an already patched dependency', () => {
    const { result, source } = runInstallerPatch('passive: false,\n        pull: true,\n/* lidDbMigrated removed */\n');
    expect(result.exitCode).toBe(0);
    expect(source).toContain('passive: false,');
    expect(source).toContain('/* lidDbMigrated removed */');
  });

  it('accepts the 7.2.4 upstream offline drain loop and leaves socket.js untouched (FL-057)', () => {
    const { result, socket, stdout } = runInstallerPatch(baseline);
    expect(result.exitCode).toBe(0);
    expect(socket).toBe(socket724);
    expect(stdout).toContain('offline drain');
  });

  it('fails loudly on the pre-7.2 one-shot offline_batch shape that truncates the queue', () => {
    const legacy = "ws.on('CB:ib,,offline_preview', async (node) => {\n  await sendNode({ content: [{ tag: 'offline_batch', attrs: { count: '100' } }] });\n});\n";
    const { result, stdout } = runInstallerPatch(baseline, legacy);
    expect(result.exitCode).not.toBe(0);
    expect(stdout).not.toContain('patch complete');
  });

  it('fails loudly when the drain loop loses its end-marker stop', () => {
    const broken = socket724.replace("ws.on('CB:ib,,offline', () => { stopOfflineCatchUp(); });\n", '');
    const { result, stdout } = runInstallerPatch(baseline, broken);
    expect(result.exitCode).not.toBe(0);
    expect(stdout).not.toContain('patch complete');
  });

  it('fails loudly when Socket/socket.js is missing so FL-057 stays unverifiable', () => {
    const { result, stdout } = runInstallerPatch(baseline, null);
    expect(result.exitCode).not.toBe(0);
    expect(stdout).not.toContain('patch complete');
  });

  it('still accepts the legacy dynamic-count patch shape on a downgraded tree', () => {
    const legacyPatched = "content: [{ tag: 'offline_batch', attrs: { count: String(Math.max(100, Number(getBinaryNodeChild(node, 'offline_preview')?.attrs?.count) || 100)) } }]\n";
    const { result } = runInstallerPatch(baseline, legacyPatched);
    expect(result.exitCode).toBe(0);
  });
});
