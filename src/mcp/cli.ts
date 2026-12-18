import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { DATA_DIRECTORIES } from '../persistence/sqlite/data-files';

/** The standalone runtime's share of its data directory, held until the process exits. */
let dataDirectoryUse: { release(): void } | undefined;

async function createStandaloneRuntime() {
  // Keep datastore/provider modules out of the attached client's startup path.
  const { createGeminiClient } = await import('../ai/provider-config');
  const { ModeratorAgent } = await import('../ai/moderator-agent');
  const { MemoryStore } = await import('../domain/memory-store');
  const { resolveDataDir, resolveDataPath } = await import('../domain/data-dir');
  const { WhatsAppSocketClient } = await import('../transport/whatsapp-socket');
  const { resolveEgressProxyConfig } = await import('../transport/egress-proxy');
  const { createMcpRuntime } = await import('./runtime');
  const { resolveRuntimeDatastore } = await import('../persistence/postgres/runtime-selection');

  resolveRuntimeDatastore();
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
  return createMcpRuntime({
    memoryStore,
    moderatorAgent,
    channelMode: process.env.MCP_WHATSAPP_CHANNEL === 'none' ? 'none' : 'managed',
    createClient: (onStateChange) => new WhatsAppSocketClient({
      sessionDir: resolveDataPath(DATA_DIRECTORIES.session.dir, dataDir),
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
    }),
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
