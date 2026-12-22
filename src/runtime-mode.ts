/**
 * #202 slice 2 (decisions 1A and 2A): one explicit runtime mode.
 *
 * `owner` (the default) means the running agent is the only process that
 * opens the WhatsApp session; every other surface works through it or stays
 * read-only, and none starts a fallback socket. `legacy` is the explicit
 * opt-in for the older single-process setup, where a standalone MCP runner
 * may own the session itself and the owner's attach gateway stays off.
 * Switching is a flip of `WA_RUNTIME_MODE` and a restart; neither mode writes
 * anything to the data directory, so rolling back is the same flip.
 *
 * The one owner-mode exception is first pairing: `bun run cli pair` still
 * pairs standalone when no agent answers (#201 decision 2A).
 */

export type RuntimeMode = 'owner' | 'legacy';
export type McpChannel = 'none' | 'managed' | 'attach';

type Env = Readonly<Record<string, string | undefined>>;

export function resolveRuntimeMode(env: Env): RuntimeMode {
  const raw = (env.WA_RUNTIME_MODE ?? '').trim();
  if (raw === '' || raw === 'owner') return 'owner';
  if (raw === 'legacy') return 'legacy';
  throw new Error('Unsupported WA_RUNTIME_MODE; use owner (the default) or legacy');
}

/** The standalone MCP runner's channel, or a refusal that names the way forward. */
export function resolveMcpChannel(env: Env): { channel: McpChannel; note?: string } {
  const mode = resolveRuntimeMode(env);
  const requested = env.MCP_WHATSAPP_CHANNEL;
  if (requested !== undefined && requested !== 'none' && requested !== 'managed' && requested !== 'attach') {
    throw new Error('Unsupported MCP_WHATSAPP_CHANNEL');
  }
  if (requested === 'attach' || requested === 'none') return { channel: requested };
  if (mode === 'legacy') return { channel: 'managed' };
  if (requested === 'managed') {
    throw new Error('MCP_WHATSAPP_CHANNEL=managed opens a second WhatsApp socket, which needs WA_RUNTIME_MODE=legacy. Use MCP_WHATSAPP_CHANNEL=attach to work through the running agent, or none for read-only tools.');
  }
  return {
    channel: 'none',
    note: 'Owner mode: this MCP runner opens no WhatsApp socket and offers read-only tools. Set MCP_WHATSAPP_CHANNEL=attach to work through the running agent, or WA_RUNTIME_MODE=legacy to let this process own the session.',
  };
}

/** The owner's attach gateway exists only in owner mode. */
export function assertAttachAllowed(env: Env, attachConfigured: boolean): void {
  if (attachConfigured && resolveRuntimeMode(env) === 'legacy') {
    throw new Error('Runtime attach needs WA_RUNTIME_MODE=owner; legacy mode keeps the attach gateway off');
  }
}
