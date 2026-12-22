import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { pairThroughOwner, type PairingView } from '../src/mcp/attached-pairing';
import { readRuntimeAttachClientConfig } from '../src/mcp/runtime-attach-client';
import { readRuntimeAttachConfig, runtimeAttachAllowedTools } from '../src/server/runtime-attach';

// #201 slice 3: the pairing grant and the CLI's pairing loop.

const asResult = (view: PairingView) => ({ content: [{ type: 'text', text: JSON.stringify(view) }] });

function scripted(views: PairingView[]) {
  const calls: string[] = [];
  let index = 0;
  return {
    calls,
    caller: {
      callTool: async (name: string) => {
        calls.push(name);
        if (name === 'whatsapp_connect_whatsapp') return asResult({ state: 'initiated' });
        const view = views[Math.min(index, views.length - 1)] ?? { state: 'disconnected' };
        index += 1;
        return asResult(view);
      },
    },
  };
}

describe('pairThroughOwner', () => {
  test('shows each new QR as WhatsApp rotates it, then reports connected', async () => {
    const { caller } = scripted([
      { state: 'disconnected' },
      { state: 'qr_ready', qrText: 'qr-1' },
      { state: 'qr_ready', qrText: 'qr-1' },
      { state: 'qr_ready', qrText: 'qr-2' },
      { state: 'connected' },
    ]);
    const shown: string[] = [];
    const outcome = await pairThroughOwner({ caller, show: (kind, value) => { shown.push(`${kind}:${value}`); }, sleep: async () => undefined });
    expect(outcome).toBe('connected');
    expect(shown).toEqual(['qr:qr-1', 'qr:qr-2']);
  });

  test('does nothing when the agent is already connected', async () => {
    const { caller, calls } = scripted([{ state: 'connected' }]);
    expect(await pairThroughOwner({ caller, show: () => undefined, sleep: async () => undefined })).toBe('already_connected');
    expect(calls).toEqual(['whatsapp_get_pairing']);
  });

  test('gives up at the deadline', async () => {
    const { caller } = scripted([{ state: 'disconnected' }, { state: 'connecting' }]);
    let clock = 0;
    const outcome = await pairThroughOwner({
      caller, show: () => undefined, timeoutMs: 3_000,
      now: () => clock, sleep: async (ms) => { clock += ms; },
    });
    expect(outcome).toBe('timed_out');
  });
});

describe('pairing grant configuration', () => {
  const token = randomBytes(32).toString('base64url');
  const runtimeId = randomUUID();
  const base = { RUNTIME_ATTACH_PORT: '9876', RUNTIME_ATTACH_TOKEN: token, RUNTIME_ATTACH_ID: runtimeId };

  test('the owner opts in explicitly, and only on the TLS listener', () => {
    expect(readRuntimeAttachConfig(base)?.pair ?? false).toBe(false);
    expect(readRuntimeAttachConfig({ ...base, RUNTIME_ATTACH_PAIR: 'true' })?.pair ?? false).toBe(false);
    expect(() => readRuntimeAttachConfig({ ...base, RUNTIME_ATTACH_PAIR: '1' })).toThrow('pairing requires the pinned TLS listener');
    const dir = mkdtempSync(join(tmpdir(), 'wa-attach-pair-cfg-'));
    try {
      const certFile = join(dir, 'cert.pem');
      const keyFile = join(dir, 'key.pem');
      writeFileSync(certFile, 'certificate');
      writeFileSync(keyFile, 'key');
      expect(readRuntimeAttachConfig({ ...base, RUNTIME_ATTACH_PAIR: '1', RUNTIME_ATTACH_CERT_FILE: certFile, RUNTIME_ATTACH_KEY_FILE: keyFile }))
        .toMatchObject({ pair: true });
      // A client asks for one grant per session.
      expect(() => readRuntimeAttachClientConfig({ ...base, RUNTIME_ATTACH_CA_FILE: certFile, RUNTIME_ATTACH_PAIR: '1', RUNTIME_ATTACH_WRITE: '1' }))
        .toThrow('not both');
      expect(readRuntimeAttachClientConfig({ ...base, RUNTIME_ATTACH_CA_FILE: certFile, RUNTIME_ATTACH_PAIR: '1' })).toMatchObject({ pair: true, write: false });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('the pair grant adds the two pairing tools to the reads and nothing that sends', () => {
    const pair = runtimeAttachAllowedTools(false, true);
    expect(pair.has('whatsapp_connect_whatsapp')).toBe(true);
    expect(pair.has('whatsapp_get_pairing')).toBe(true);
    expect(pair.has('whatsapp_get_status')).toBe(true);
    expect(pair.has('whatsapp_send_message')).toBe(false);
    expect(pair.has('whatsapp_approve_draft')).toBe(false);
    expect(runtimeAttachAllowedTools(true).has('whatsapp_get_pairing')).toBe(false);
    expect(runtimeAttachAllowedTools(true).has('whatsapp_connect_whatsapp')).toBe(false);
  });
});
