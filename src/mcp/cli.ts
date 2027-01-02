import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { DATA_DIRECTORIES } from '../persistence/sqlite/data-files';
import { resolveMcpChannel } from '../runtime-mode';
import { startParentWatchdog } from './parent-watchdog';

/** The standalone runtime's share of its data directory, held until the process exits. */
let dataDirectoryUse: { release(): void } | undefined;

async function createStandaloneRuntime(channel: 'managed' | 'none', toolProfile: ReadonlySet<string> | undefined) {
  // Reject an unavailable datastore before loading provider/transport modules:
  // the cutover guard must fail fast and write nothing.
  const { resolveRuntimeDatastore } = await import('../persistence/postgres/runtime-selection');
  resolveRuntimeDatastore();
  // Keep datastore/provider modules out of the attached client's startup path.
  const { createLlmProvider } = await import('../ai/provider-config');
  const { ModeratorAgent } = await import('../ai/moderator-agent');
  const { MemoryStore } = await import('../domain/memory-store');
  const { resolveDataDir, resolveDataPath } = await import('../domain/data-dir');
  const { WhatsAppSocketClient } = await import('../transport/whatsapp-socket');
  const { resolveEgressProxyConfig } = await import('../transport/egress-proxy');
  const { createMcpRuntime } = await import('./runtime');
  const { MediaRetrievalService, resolveMediaReferenceSecret } = await import('../agent/media-retrieval');
  const dataDir = resolveDataDir();
  const { DataDirectoryUse } = await import('../persistence/data-directory-use');
  // #249: held for the process's life, so a restore or a contact erasure waits for it to stop.
  // Kept in a module variable: an unreferenced handle would be closed by garbage collection.
  dataDirectoryUse = DataDirectoryUse.share(dataDir);
  process.once('exit', () => dataDirectoryUse?.release());
  const memoryStore = new MemoryStore({ dataDir });
  const llmProvider = createLlmProvider(process.env);
  const moderatorAgent = new ModeratorAgent(llmProvider, memoryStore, { requirePersonaSetup: true });
  // One unified model: whatever the owner picks in Settings answers customers, the team and the CEO.
  llmProvider.setUnifiedModel(() => moderatorAgent.getPersona().model);

  // `none` runs read-only tools without opening a WhatsApp socket. `managed` starts a socket from
  // the saved session and is legacy mode only (#202): the running agent owns the session otherwise.
  // #579: the standalone MCP runner serves lazy media retrieval through the
  // same socket it manages; the fetcher resolves the client once created.
  let socketClient: InstanceType<typeof WhatsAppSocketClient> | undefined;
  const mediaRetrieval = new MediaRetrievalService({
    store: memoryStore.getMediaDescriptorStore(),
    cacheDir: resolveDataPath(DATA_DIRECTORIES.mediaCache.dir, dataDir),
    referenceSecret: resolveMediaReferenceSecret(dataDir),
    fetchers: {
      baileys: async (descriptor) => {
        if (!socketClient) throw new Error('WhatsApp socket is not connected');
        return socketClient.downloadMediaStream(descriptor);
      },
    },
  });

  return createMcpRuntime({
    memoryStore,
    moderatorAgent,
    mediaRetrieval,
    channelMode: channel,
    ...(toolProfile ? { toolProfile } : {}),
    createClient: (onStateChange) => {
      socketClient = new WhatsAppSocketClient({
      sessionDir: resolveDataPath(DATA_DIRECTORIES.session.dir, dataDir),
      // #580: history deliveries land through the side-effect-free ingest;
      // live traffic keeps its previous standalone behavior (not ingested).
      onMessage: (message, metadata) => {
        if (metadata?.historical && metadata.historySource) {
          memoryStore.ingestHistoricalMessage(message, metadata.historySource, { nameHint: metadata.nameHint });
        }
      },
      // #494: the MCP-managed socket obeys the same egress proxy policy.
      egressProxy: resolveEgressProxyConfig(process.env),
      onStateChange: ({ qrDataUrl, pairingCode, error, ...state }) => {
        onStateChange({
          ...state,
          qrDataUrl: qrDataUrl ?? undefined,
          pairingCode: pairingCode ?? undefined,
          error: error ?? undefined
        });
      }
      });
      return socketClient;
    },
    connectTimeoutMs: Number(process.env.MCP_CONNECT_TIMEOUT_MS) || undefined
  });

}

async function main() {
  // #1199: record the client parent before anything slow opens, so a client that dies during
  // startup (wrapper holding stdin open, no EOF ever) cannot leak this process. Until the
  // runtime exists there is nothing to drain, so parent death exits directly; afterwards it
  // takes the same shutdown path as SIGTERM. Stdin EOF stays soft via onclose below.
  const shutdown: { stop?: () => void } = {};
  const parentWatchdog = startParentWatchdog({
    onParentDeath: () => { if (shutdown.stop) shutdown.stop(); else process.exit(0); },
  });
  // #202: owner mode never starts a fallback socket; legacy mode is the explicit opt-in.
  const { channel, note } = resolveMcpChannel(process.env);
  if (note) console.error(`[MCP channel] ${note}`);
  // #1056: an unknown MCP_TOOL_PROFILE stops the process here, before any store or socket opens.
  const { mcpToolProfileTools, resolveMcpToolProfile } = await import('./tool-profiles');
  const profile = resolveMcpToolProfile(process.env);
  if (channel === 'attach' && profile !== 'full') {
    // An attached session's tools come from its attach grant; refusing beats serving more than asked.
    throw new Error(`MCP_TOOL_PROFILE=${profile} applies to the standalone runner only; an attached session's tools come from its attach grant.`);
  }
  const runtime = channel === 'attach'
    ? await import('./runtime-attach-client').then(({ createAttachedMcpRuntime, readRuntimeAttachClientConfig }) =>
        createAttachedMcpRuntime(readRuntimeAttachClientConfig(process.env)))
    : await createStandaloneRuntime(channel, mcpToolProfileTools(profile));
  const transport = new StdioServerTransport();
  await runtime.server.connect(transport);
  // A host that closes stdio without a signal must not leave the WhatsApp socket running.
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    parentWatchdog?.stop();
    void runtime.shutdown().then(() => process.exit(0), () => process.exit(1));
  };
  shutdown.stop = stop;
  Object.assign(runtime.server, { onclose: stop });
  console.error('[Fable Agentic WhatsApp] MCP Server listening on stdio');
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

main().catch((err) => {
  console.error('[Fable Agentic WhatsApp] Fatal MCP error:', err);
  process.exit(1);
});
