/**
 * #1055 Part 4: `cli send` through the running agent's SendLedger.
 *
 * Safety shape (ban-risk surface, highest care):
 * - Default-off flag `CLI_SEND_ENABLED=1`, kill switch
 *   `CLI_SEND_KILL_SWITCH=1`. Flag off refuses before anything else.
 * - No direct transport: the send goes to the owner's running agent
 *   over the runtime-attach channel as `whatsapp_send_message` with
 *   `mutationId` = idempotency key, so the ledger's rate limit, dedup
 *   and approval rules are the same as MCP send.
 * - Receipt-before-submit: a private receipt (key, destination,
 *   payload hash, state — never the message body) is persisted before
 *   the first submission. Same key + same payload returns the stored
 *   result without a second send; same key + different payload is a
 *   conflict; an uncertain outcome exits 8 and is never auto-resent —
 *   `cli sends lookup --idempotency-key <key>` resolves it.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveDataDir } from './domain/data-dir';
import { CLI_EXIT, cliOk, emitCliResult } from './cli-output';

export const SEND_USAGE =
  'Usage: bun run cli send <chatId> --text <msg> [--idempotency-key <key>] [--wait <seconds>] | cli sends lookup --idempotency-key <key>';

export interface SendToolCaller {
  callTool(name: string, args: Record<string, unknown>): Promise<unknown>;
}

export interface SendReceipt {
  key: string;
  chatId: string;
  payloadHash: string;
  state: 'submitted' | 'sent' | 'uncertain' | 'failed';
  intentId?: string;
  messageId?: string | null;
  updatedAt: string;
}

export function cliSendEnabled(env: Record<string, string | undefined>): boolean {
  return env.CLI_SEND_ENABLED === '1' && env.CLI_SEND_KILL_SWITCH !== '1';
}

export function payloadHash(chatId: string, text: string): string {
  return createHash('sha256').update(`${chatId}\n${text}`).digest('hex');
}

function receiptsPath(dataDir: string): string {
  return join(dataDir, 'cli-send-receipts.json');
}

export function readReceipts(dataDir: string): SendReceipt[] {
  const path = receiptsPath(dataDir);
  if (!existsSync(path)) return [];
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (!Array.isArray(parsed)) throw new Error('Invalid cli send receipts file');
  return parsed.filter(
    (entry): entry is SendReceipt =>
      entry !== null && typeof entry === 'object' && typeof Reflect.get(entry, 'key') === 'string',
  );
}

export function writeReceipt(dataDir: string, receipt: SendReceipt): void {
  const receipts = readReceipts(dataDir).filter((entry) => entry.key !== receipt.key);
  receipts.push(receipt);
  writeFileSync(receiptsPath(dataDir), `${JSON.stringify(receipts, null, 2)}\n`, { mode: 0o600 });
}

function parseSendArgs(args: string[]): { chatId: string; text: string; key: string; waitSeconds?: number } | undefined {
  const chatId = args.find((arg) => !arg.startsWith('--'));
  const textIndex = args.indexOf('--text');
  const text = textIndex === -1 ? undefined : args[textIndex + 1];
  const keyIndex = args.indexOf('--idempotency-key');
  const key = keyIndex === -1 ? crypto.randomUUID() : args[keyIndex + 1];
  const waitIndex = args.indexOf('--wait');
  const waitSeconds = waitIndex === -1 ? undefined : Number(args[waitIndex + 1]);
  if (!chatId || !text?.trim() || !key) return undefined;
  if (waitSeconds !== undefined && (!Number.isFinite(waitSeconds) || waitSeconds <= 0)) return undefined;
  return { chatId, text, key, ...(waitSeconds !== undefined ? { waitSeconds } : {}) };
}

function readSendResult(result: unknown): { intentId?: string; state?: string; messageId?: string | null } {
  const content = result && typeof result === 'object' ? Reflect.get(result, 'content') : undefined;
  const first: unknown = Array.isArray(content) ? content[0] : undefined;
  const text = first && typeof first === 'object' ? Reflect.get(first, 'text') : undefined;
  if (typeof text !== 'string') return {};
  const parsed: unknown = JSON.parse(text);
  if (!parsed || typeof parsed !== 'object') return {};
  const intentId = Reflect.get(parsed, 'intentId');
  const state = Reflect.get(parsed, 'state');
  const messageId = Reflect.get(parsed, 'messageId');
  return {
    ...(typeof intentId === 'string' ? { intentId } : {}),
    ...(typeof state === 'string' ? { state } : {}),
    ...(typeof messageId === 'string' || messageId === null ? { messageId } : {}),
  };
}

export interface SendCommandDeps {
  env: Record<string, string | undefined>;
  dataDir: string;
  connect: () => Promise<{ caller: SendToolCaller; close: () => Promise<void> }>;
}

function emitSend(jsonMode: boolean, data: unknown, human: string): void {
  if (jsonMode) emitCliResult(cliOk('send', data), (line) => console.log(line));
  else console.log(human);
}

export async function sendCommand(args: string[], jsonMode: boolean, deps: SendCommandDeps): Promise<void> {
  if (!cliSendEnabled(deps.env)) {
    console.error('cli send is disabled. Set CLI_SEND_ENABLED=1 (and clear CLI_SEND_KILL_SWITCH) to enable it.');
    process.exitCode = CLI_EXIT.accessRefused;
    return;
  }
  const parsed = parseSendArgs(args);
  if (!parsed) {
    console.error(SEND_USAGE);
    process.exitCode = CLI_EXIT.invalidInput;
    return;
  }
  const hash = payloadHash(parsed.chatId, parsed.text);
  const existing = readReceipts(deps.dataDir).find((entry) => entry.key === parsed.key);
  if (existing) {
    if (existing.payloadHash !== hash || existing.chatId !== parsed.chatId) {
      console.error(`Idempotency key ${parsed.key} was already used with different input.`);
      process.exitCode = CLI_EXIT.invalidInput;
      return;
    }
    // Replay: return the stored outcome, never a second send.
    emitSend(jsonMode, { ...existing, replayed: true },
      `Already submitted (key ${existing.key}, state ${existing.state}); not resending.`);
    process.exitCode = existing.state === 'uncertain' ? CLI_EXIT.uncertainOutcome : CLI_EXIT.ok;
    return;
  }
  const receipt: SendReceipt = {
    key: parsed.key,
    chatId: parsed.chatId,
    payloadHash: hash,
    state: 'submitted',
    updatedAt: new Date().toISOString(),
  };
  writeReceipt(deps.dataDir, receipt);
  const { caller, close } = await deps.connect();
  try {
    const call = caller.callTool('whatsapp_send_message', {
      chatId: parsed.chatId,
      text: parsed.text,
      mutationId: parsed.key,
    });
    const result = parsed.waitSeconds
      ? await Promise.race([
          call,
          Bun.sleep(parsed.waitSeconds * 1000).then(() => 'wait-deadline' as const),
        ])
      : await call;
    if (result === 'wait-deadline') {
      console.error(`Send still in flight after ${parsed.waitSeconds}s; resolve with: cli sends lookup --idempotency-key ${parsed.key}`);
      process.exitCode = CLI_EXIT.waitDeadline;
      return;
    }
    const outcome = readSendResult(result);
    const uncertain = outcome.state === 'uncertain' || outcome.state === undefined;
    const finalReceipt: SendReceipt = {
      ...receipt,
      state: uncertain ? 'uncertain' : 'sent',
      ...(outcome.intentId ? { intentId: outcome.intentId } : {}),
      ...(outcome.messageId !== undefined ? { messageId: outcome.messageId } : {}),
      updatedAt: new Date().toISOString(),
    };
    writeReceipt(deps.dataDir, finalReceipt);
    emitSend(jsonMode, finalReceipt,
      uncertain
        ? `Send outcome uncertain (key ${parsed.key}); never auto-resend — lookup resolves it.`
        : `Sent (intent ${outcome.intentId ?? 'unknown'}, state ${outcome.state}).`);
    process.exitCode = uncertain ? CLI_EXIT.uncertainOutcome : CLI_EXIT.ok;
  } catch (error) {
    writeReceipt(deps.dataDir, { ...receipt, state: 'uncertain', updatedAt: new Date().toISOString() });
    console.error(`Send outcome uncertain: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = CLI_EXIT.uncertainOutcome;
  } finally {
    await close();
  }
}

export function sendsLookupCommand(args: string[], jsonMode: boolean, dataDir: string): void {
  const keyIndex = args.indexOf('--idempotency-key');
  const key = keyIndex === -1 ? undefined : args[keyIndex + 1];
  if (args[0] !== 'lookup' || !key) {
    console.error(SEND_USAGE);
    process.exitCode = CLI_EXIT.invalidInput;
    return;
  }
  const receipt = readReceipts(dataDir).find((entry) => entry.key === key);
  if (!receipt) {
    console.error(`No send receipt for key ${key}.`);
    process.exitCode = CLI_EXIT.invalidInput;
    return;
  }
  emitSend(jsonMode, receipt, `key ${receipt.key} chat ${receipt.chatId} state ${receipt.state} intent ${receipt.intentId ?? 'unknown'}`);
  process.exitCode = receipt.state === 'uncertain' ? CLI_EXIT.uncertainOutcome : CLI_EXIT.ok;
}

export function defaultSendDeps(): SendCommandDeps {
  return {
    env: process.env,
    dataDir: resolveDataDir(),
    connect: async () => {
      const { connectAttachedClient, readRuntimeAttachClientConfig } = await import('./mcp/runtime-attach-client');
      const client = await connectAttachedClient(readRuntimeAttachClientConfig(process.env));
      return {
        caller: { callTool: (name, toolArgs) => client.callTool({ name, arguments: toolArgs }) },
        close: async () => {
          await client.close();
        },
      };
    },
  };
}
