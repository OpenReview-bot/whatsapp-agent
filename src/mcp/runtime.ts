import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { MediaRetrievalService } from '../agent/media-retrieval';
import type { ModeratorAgent } from '../ai/moderator-agent';
import type { MemoryStore } from '../domain/memory-store';
import type { PairingState } from '../domain/types';
import { HistoryBackfillService } from '../domain/history-backfill';
import { createWhatsAppMcpServer } from './server';
import { startManagedChannel, type ManagedChannel, type ManagedChannelClient } from './managed-channel';

export interface McpRuntimeDeps<C extends ManagedChannelClient> {
  memoryStore: MemoryStore;
  moderatorAgent: ModeratorAgent;
  createClient: (onStateChange: (state: PairingState) => void) => C;
  /** #579: lazy media retrieval behind whatsapp_download_media. */
  mediaRetrieval?: MediaRetrievalService;
  connectTimeoutMs?: number;
  /** `none` skips the transport so the tools run read-only and report `disconnected`. */
  channelMode?: 'managed' | 'none';
  /** #1056: the tools MCP_TOOL_PROFILE keeps; unset serves every tool. */
  toolProfile?: ReadonlySet<string>;
  log?: (message: string) => void;
}

export interface McpRuntime<C extends ManagedChannelClient> {
  server: Server;
  channel: ManagedChannel<C> | null;
  shutdown: () => Promise<void>;
}

/**
 * Composes the standalone MCP runner: transport lifecycle first, then the tool server
 * bound to that same client. Kept separate from cli.ts so the composition is testable.
 */
export async function createMcpRuntime<C extends ManagedChannelClient>(deps: McpRuntimeDeps<C>): Promise<McpRuntime<C>> {
  const mode = deps.channelMode ?? 'managed';
  const channel = mode === 'managed'
    ? await startManagedChannel<C>({
        createClient: (onState) => deps.createClient(onState),
        connectTimeoutMs: deps.connectTimeoutMs,
        log: deps.log
      })
    : null;
  const client = channel?.client ?? deps.createClient(() => {});
  const server = createWhatsAppMcpServer({
    memoryStore: deps.memoryStore,
    moderatorAgent: deps.moderatorAgent,
    whatsappClient: client,
    mediaRetrieval: deps.mediaRetrieval,
    // #580: the standalone runner owns its socket, so it can fetch older
    // history too; read-only mode composes no fetcher and refuses honestly.
    historyBackfill: new HistoryBackfillService({
      store: deps.memoryStore,
      transportMode: 'baileys',
      fetcher: mode === 'managed'
        ? (chatId, count, anchor) => client.fetchOlderHistory(chatId, count, anchor)
        : undefined,
    }),
    readOnly: mode === 'none',
    ...(deps.toolProfile ? { toolProfile: deps.toolProfile } : {}),
  });
  return { server, channel, shutdown: async () => { await channel?.stop(); } };
}
