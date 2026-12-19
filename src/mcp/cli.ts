import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { DATA_DIRECTORIES } from '../persistence/sqlite/data-files';

/** The standalone runtime's share of its data directory, held until the process exits. */
let dataDirectoryUse: { release(): void } | undefined;

async function createStandaloneRuntime() {
  // Reject an unavailable datastore before loading provider/transport modules:
  // the cutover guard must fail fast and write nothing.
  const { resolveRuntimeDatastore } = await import('../persistence/postgres/runtime-selection');
  resolveRuntimeDatastore();
  // Keep datastore/provider modules out of the attached client's startup path.
  const { createGeminiClient } = await import('../ai/provider-config');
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
  const geminiClient = createGeminiClient(process.env);
  const moderatorAgent = new ModeratorAgent(geminiClient, memoryStore, { requirePersonaSetup: true });
  // One unified model: whatever the owner picks in Settings answers customers, the team and the CEO.
  geminiClient.setUnifiedModel(() => moderatorAgent.getPersona().model);

  // MCP_WHATSAPP_CHANNEL=none runs read-only tools without opening a WhatsApp socket.
  // The default starts a managed socket from the saved session: do not run it while
  // the main app holds the same session (DATA_DIR/session), WhatsApp allows one live socket per session.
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
    channelMode: process.env.MCP_WHATSAPP_CHANNEL === 'none' ? 'none' : 'managed',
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
  const mode = process.env.MCP_WHATSAPP_CHANNEL;
  if (mode !== undefined && mode !== 'none' && mode !== 'managed' && mode !== 'attach') {
    throw new Error('Unsupported MCP_WHATSAPP_CHANNEL');
  }
  const runtime = mode === 'attach'
    ? await import('./runtime-attach-client').then(({ createAttachedMcpRuntime, readRuntimeAttachClientConfig }) =>
        createAttachedMcpRuntime(readRuntimeAttachClientConfig(process.env)))
    : await createStandaloneRuntime();
  const transport = new StdioServerTransport();
  await runtime.server.connect(transport);
  // A host that closes stdio without a signal must not leave the WhatsApp socket running.
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    void runtime.shutdown().then(() => process.exit(0), () => process.exit(1));
  };
  Object.assign(runtime.server, { onclose: stop });
  console.error('[Fable Agentic WhatsApp] MCP Server listening on stdio');
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

main().catch((err) => {
  console.error('[Fable Agentic WhatsApp] Fatal MCP error:', err);
  process.exit(1);
});
