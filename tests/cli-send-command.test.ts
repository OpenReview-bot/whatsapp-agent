import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  cliSendEnabled,
  payloadHash,
  readReceipts,
  sendCommand,
  sendsLookupCommand,
  type SendCommandDeps,
} from '../src/cli-send-command';
import { CLI_EXIT } from '../src/cli-output';

function deps(overrides: Partial<SendCommandDeps> = {}): SendCommandDeps & { calls: unknown[] } {
  const calls: unknown[] = [];
  return {
    env: { CLI_SEND_ENABLED: '1' },
    dataDir: mkdtempSync(join(tmpdir(), 'cli-send-')),
    calls,
    connect: async () => ({
      caller: {
        callTool: async (name, args) => {
          calls.push({ name, args });
          return {
            content: [{ type: 'text', text: JSON.stringify({ intentId: 'intent-1', state: 'sent', messageId: 'm1' }) }],
          };
        },
      },
      close: async () => undefined,
    }),
    ...overrides,
  };
}

afterEach(() => {
  process.exitCode = 0;
});

describe('cli send (#1055 part 4)', () => {
  test('flag off and kill switch both refuse before any connect', async () => {
    expect(cliSendEnabled({})).toBe(false);
    expect(cliSendEnabled({ CLI_SEND_ENABLED: '1' })).toBe(true);
    expect(cliSendEnabled({ CLI_SEND_ENABLED: '1', CLI_SEND_KILL_SWITCH: '1' })).toBe(false);
    const d = deps({ env: {} });
    await sendCommand(['chat-1', '--text', 'hi'], false, d);
    expect(process.exitCode).toBe(CLI_EXIT.accessRefused);
    expect(d.calls).toHaveLength(0);
  });

  test('send writes a body-free receipt and routes via mutationId', async () => {
    const d = deps();
    await sendCommand(['chat-1', '--text', 'hello secret', '--idempotency-key', 'k1'], false, d);
    expect(process.exitCode).toBe(CLI_EXIT.ok);
    expect(d.calls).toEqual([
      { name: 'whatsapp_send_message', args: { chatId: 'chat-1', text: 'hello secret', mutationId: 'k1' } },
    ]);
    const raw = readFileSync(join(d.dataDir, 'cli-send-receipts.json'), 'utf8');
    expect(raw).not.toContain('hello secret');
    const [receipt] = readReceipts(d.dataDir);
    expect(receipt?.state).toBe('sent');
    expect(receipt?.payloadHash).toBe(payloadHash('chat-1', 'hello secret'));
  });

  test('same key replay never resends; different payload conflicts', async () => {
    const d = deps();
    await sendCommand(['chat-1', '--text', 'hi', '--idempotency-key', 'k2'], false, d);
    await sendCommand(['chat-1', '--text', 'hi', '--idempotency-key', 'k2'], false, d);
    expect(d.calls).toHaveLength(1);
    await sendCommand(['chat-1', '--text', 'changed', '--idempotency-key', 'k2'], false, d);
    expect(process.exitCode).toBe(CLI_EXIT.invalidInput);
    expect(d.calls).toHaveLength(1);
  });

  test('uncertain outcome exits 8 and lookup resolves the receipt', async () => {
    const d = deps({
      connect: async () => ({
        caller: {
          callTool: async () => ({
            content: [{ type: 'text', text: JSON.stringify({ intentId: 'i9', state: 'uncertain', messageId: null }) }],
          }),
        },
        close: async () => undefined,
      }),
    });
    await sendCommand(['chat-1', '--text', 'hi', '--idempotency-key', 'k3'], false, d);
    expect(process.exitCode).toBe(CLI_EXIT.uncertainOutcome);
    sendsLookupCommand(['lookup', '--idempotency-key', 'k3'], false, d.dataDir);
    expect(process.exitCode).toBe(CLI_EXIT.uncertainOutcome);
    expect(readReceipts(d.dataDir)[0]?.intentId).toBe('i9');
  });
});
