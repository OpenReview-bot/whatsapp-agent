/**
 * #1055 Part 3: operator read commands (`chats`, `messages`) and the
 * events-watch cursor contract. Default projections are redacted: phone
 * numbers masked (#1060, `--show-phones` to see them), no raw customer
 * text, no transport fields. Search
 * hits carry a bounded excerpt because the operator asked for the
 * match; logs never see it (stdout only, owner-authenticated CLI).
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolveDataDir } from './domain/data-dir';
import type { ChatSummary } from './domain/types';
import type { MessageSearchHit } from './domain/message-search';
import { CLI_EXIT, cliError, cliOk, emitCliResult } from './cli-output';
import { InspectionRefusedError, openInspectionSnapshot, type InspectionSnapshot } from './persistence/inspection-snapshot';
import { dataFilePath } from './persistence/sqlite/data-files';
import { AuditChain } from './security/audit-chain';
import { formatTailEvent, tailEvents } from './observability/event-tail';
import { localOwnerAddress } from './observability/owner-probe';
import { maskChatId, maskPhoneName, wantsPhones } from './cli-phone-mask';

export const READ_USAGE =
  'Usage: bun run cli chats list [--limit N] | chats search <query> [--limit N] | messages search <query> [--chat <id>] [--limit N]'
  + ' (phone numbers are masked; add --show-phones to see them, and --raw for whole message texts)';

/** How a projection treats phone numbers: masked unless the operator passed `--show-phones`. */
export interface ProjectionOptions {
  showPhones?: boolean;
  /** `--raw`: the whole message text in place of the bounded excerpt. */
  raw?: boolean;
}

export interface ChatProjection {
  id: string;
  name: string;
  unreadCount: number;
  lastTimestamp?: number;
  isGroup: boolean;
  agentMode: string;
  conversationStatus?: string;
}

export function projectChat(chat: ChatSummary, options: ProjectionOptions = {}): ChatProjection {
  return {
    id: options.showPhones ? chat.id : maskChatId(chat.id),
    name: options.showPhones ? chat.name : maskPhoneName(chat.name),
    unreadCount: chat.unreadCount,
    ...(chat.lastTimestamp !== undefined ? { lastTimestamp: chat.lastTimestamp } : {}),
    isGroup: chat.isGroup,
    agentMode: chat.agentMode,
    ...(chat.conversationStatus ? { conversationStatus: chat.conversationStatus } : {}),
  };
}

export interface MessageProjection {
  messageId: string;
  chatId: string;
  chatName?: string;
  timestamp: string;
  isFromMe: boolean;
  type: string;
  excerpt: string;
}

const EXCERPT_LIMIT = 160;

export function projectMessage(hit: MessageSearchHit, options: ProjectionOptions = {}): MessageProjection {
  return {
    messageId: hit.messageId,
    chatId: options.showPhones ? hit.chatId : maskChatId(hit.chatId),
    ...(hit.chatName ? { chatName: options.showPhones ? hit.chatName : maskPhoneName(hit.chatName) } : {}),
    timestamp: hit.timestamp,
    isFromMe: hit.isFromMe,
    type: hit.type,
    excerpt: options.raw || hit.text.length <= EXCERPT_LIMIT ? hit.text : `${hit.text.slice(0, EXCERPT_LIMIT)}…`,
  };
}

function parseLimit(args: string[]): number | undefined {
  const index = args.indexOf('--limit');
  if (index === -1) return 50;
  const value = Number(args[index + 1]);
  if (!Number.isSafeInteger(value) || value < 1 || value > 500) return undefined;
  return value;
}

function positional(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? '';
    if (arg === '--limit' || arg === '--chat') i++;
    else if (!arg.startsWith('--')) out.push(arg);
  }
  return out;
}

export function emit(command: string, jsonMode: boolean, data: unknown, human: string[]): void {
  if (jsonMode) emitCliResult(cliOk(command, data), (line) => console.log(line));
  else for (const line of human) console.log(line);
}

/**
 * #1060: a read runs on a private copy of the main database, so it is safe while the agent runs
 * and never upgrades or locks the live file. Each read leaves a row in the audit chain.
 */
export function withInspection(
  command: string, action: string, jsonMode: boolean, read: (snapshot: InspectionSnapshot) => void, options: { audit?: boolean } = {},
): void {
  const dataDir = resolveDataDir();
  let snapshot: InspectionSnapshot;
  try {
    snapshot = openInspectionSnapshot(dataDir);
  } catch (error) {
    if (!(error instanceof InspectionRefusedError)) throw error;
    if (jsonMode) emitCliResult(cliError(command, error.code, error.message), (line) => console.log(line));
    else console.error(error.message);
    process.exitCode = CLI_EXIT.unavailable;
    return;
  }
  try {
    if (options.audit !== false) {
      const chain = new AuditChain({ dbPath: dataFilePath('auditChain', dataDir) });
      try {
        chain.recordRead({ actor: 'cli', action: `${command}.${action}`, entity: 'inspection', entityId: command });
      } finally {
        chain.close();
      }
    }
    read(snapshot);
  } finally {
    snapshot.close();
  }
}

export function chatsCommand(args: string[], jsonMode: boolean): void {
  const [action, ...rest] = args;
  const limit = parseLimit(rest);
  const query = positional(rest).join(' ').trim();
  if ((action !== 'list' && action !== 'search') || limit === undefined || (action === 'search' && !query)) {
    console.error(READ_USAGE);
    process.exitCode = 2;
    return;
  }
  withInspection('chats', action, jsonMode, ({ memory }) => {
    const chats = memory
      .listChats(action === 'search' ? { query } : {})
      .slice(0, limit)
      .map((chat) => projectChat(chat, { showPhones: wantsPhones(rest) }));
    emit('chats', jsonMode, { chats }, chats.map((chat) =>
      `${chat.id}  ${chat.name}  unread=${chat.unreadCount}${chat.isGroup ? '  group' : ''}`));
  });
}

export function messagesCommand(args: string[], jsonMode: boolean): void {
  const [action, ...rest] = args;
  const limit = parseLimit(rest);
  const chatIndex = rest.indexOf('--chat');
  const chatId = chatIndex === -1 ? undefined : rest[chatIndex + 1];
  const query = positional(rest).join(' ').trim();
  if (action !== 'search' || limit === undefined || !query || (chatIndex !== -1 && !chatId)) {
    console.error(READ_USAGE);
    process.exitCode = 2;
    return;
  }
  withInspection('messages', action, jsonMode, ({ memory }) => {
    const page = memory.searchMessages({ query, limit, ...(chatId ? { chatId } : {}) });
    const raw = rest.includes('--raw');
    // stderr, so a --json reader still gets exactly one object on stdout.
    if (raw) console.error('Showing whole message texts (--raw). Do not paste this output into tickets or logs.');
    const messages = page.hits.map((hit) => projectMessage(hit, { showPhones: wantsPhones(rest), raw }));
    emit('messages', jsonMode, { messages, hasMore: page.hasMore, nextCursor: page.nextCursor },
      messages.map((message) => `${message.timestamp}  ${message.chatId}  ${message.excerpt}`));
  });
}

/** Cursor file: one JSON object {lastEventId}. Absent file = start fresh. */
export function readEventCursor(path: string): string | undefined {
  if (!existsSync(path)) return undefined;
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (parsed === null || typeof parsed !== 'object') throw new Error(`Invalid cursor file: ${path}`);
  const record: Record<string, unknown> = { ...parsed };
  if (typeof record.lastEventId !== 'string' || !record.lastEventId) {
    throw new Error(`Invalid cursor file: ${path}`);
  }
  return record.lastEventId;
}

export function writeEventCursor(path: string, lastEventId: string): void {
  writeFileSync(path, `${JSON.stringify({ lastEventId })}\n`, { mode: 0o600 });
}

/** One NDJSON watch line. Summary only — never message text. */
export function formatWatchLine(event: { event: string; id?: string }, summary: string): string {
  return JSON.stringify({ id: event.id ?? null, event: event.event, summary });
}

/** #201: tail the running agent's event stream; message text and pairing material never print. */
export async function eventsCommand(flags: string[]) {
  const watch = flags.includes('--watch');
  const ack = flags.includes('--ack');
  const cursorIndex = flags.indexOf('--cursor-file');
  const cursorFile = cursorIndex === -1 ? undefined : flags[cursorIndex + 1];
  if (cursorIndex !== -1 && !cursorFile) {
    console.error('Usage: bun run cli events [--watch] [--cursor-file <path>] [--ack] [--since <id>] [--all]');
    process.exitCode = 2;
    return;
  }
  let cursor: string | undefined;
  if (cursorFile) {
    try {
      cursor = readEventCursor(cursorFile);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 2;
      return;
    }
  }
  const sinceIndex = flags.indexOf('--since');
  const since = sinceIndex === -1 ? undefined : flags[sinceIndex + 1];
  if (sinceIndex !== -1 && !since) {
    console.error('Usage: bun run cli events [--since <id>] [--all]');
    process.exitCode = 1;
    return;
  }
  const controller = new AbortController();
  process.once('SIGINT', () => controller.abort());
  const error = await tailEvents({
    address: localOwnerAddress(process.env),
    token: process.env.AGENT_DASHBOARD_TOKEN?.trim() || undefined,
    ...(since ?? cursor ? { since: since ?? cursor } : {}),
    all: flags.includes('--all'),
    write: watch
      ? () => undefined
      : (line) => console.log(`${new Date().toISOString()} ${line}`),
    ...(watch
      ? {
          onEvent: (event: { event: string; data: string; id?: string }) => {
            if (event.event === 'resync_required') {
              console.error('Event cursor expired: rebuild required, no silent gap. Delete the cursor file to restart.');
              process.exitCode = 3;
              controller.abort();
              return;
            }
            console.log(formatWatchLine(event, formatTailEvent(event)));
            // Emission is not consumption: the cursor only advances with --ack.
            if (ack && cursorFile && event.id) writeEventCursor(cursorFile, event.id);
          },
        }
      : {}),
    signal: controller.signal,
  });
  if (error) {
    console.error(error);
    process.exitCode = 1;
  }
}

