/**
 * #205 (D1 = A): one typed principal model and one shared execution gate.
 *
 * Before this, each surface carried its own boolean checks (MCP read-only
 * mode plus a flat allowlist, v1 scope strings, the owner session). Every
 * surface now resolves who is calling into a `Principal` and asks
 * `authorizeExecution` whether that principal may run the requested action,
 * getting a typed denial it can report honestly. Today's owner session is
 * the first principal, so behavior is unchanged on day one; surfaces move
 * onto the gate one at a time.
 */

import { clientTokenAllows, clientTokenScopeFor } from './client-token-scopes';

export type Principal =
  /** The verified dashboard owner (or the local owner): everything the runtime offers. */
  | { kind: 'owner' }
  /** A standalone MCP process with no WhatsApp channel (`MCP_WHATSAPP_CHANNEL=none`): read tools only. */
  | { kind: 'mcp_read_only' }
  /** An attach grant: exactly the allowlisted tools, writes only when the owner opted in. */
  | { kind: 'scoped_reader'; allowedTools: ReadonlySet<string>; write: boolean }
  /** A scoped v1 API key: exactly its granted scopes on the v1 surface. */
  | { kind: 'api_key'; keyId: string; scopes: readonly string[] }
  /** #205 slice 3: a local OS user who does not own the data directory and is not root. */
  | { kind: 'local_non_owner'; uid: number }
  /** #1112: a scoped dashboard client token: exactly the routes its scopes cover on the REST surface. */
  | { kind: 'client_token'; tokenId: string; scopes: readonly string[] };

export type ExecutionRequest =
  | { surface: 'mcp'; tool: string; readOnlyTool: boolean }
  | { surface: 'v1'; scope: string }
  /** #205 slice 2: the owner dashboard REST surface (`/api/*`, SSE included). */
  | { surface: 'rest'; method: string; path: string }
  /** #205 slice 3: the local operator CLI (`bun run cli <command>`). */
  | { surface: 'cli'; command: string };

export type AuthorizationDenial = 'read_only_principal' | 'tool_not_granted' | 'scope_missing' | 'surface_not_permitted' | 'not_data_owner';

export type AuthorizationDecision =
  | { allowed: true }
  | { allowed: false; code: AuthorizationDenial; message: string };

const ALLOW: AuthorizationDecision = { allowed: true };

function deny(code: AuthorizationDenial, message: string): AuthorizationDecision {
  return { allowed: false, code, message };
}

export function authorizeExecution(principal: Principal, request: ExecutionRequest): AuthorizationDecision {
  switch (principal.kind) {
    case 'owner':
      return ALLOW;
    case 'mcp_read_only':
      if (request.surface !== 'mcp') return deny('surface_not_permitted', 'This principal can only use the MCP surface');
      return request.readOnlyTool
        ? ALLOW
        : deny('read_only_principal', `Tool ${request.tool} is unavailable in read-only mode (MCP_WHATSAPP_CHANNEL=none).`);
    case 'scoped_reader':
      if (request.surface !== 'mcp') return deny('surface_not_permitted', 'This principal can only use the MCP surface');
      if (!principal.write && !request.readOnlyTool) return deny('read_only_principal', `Tool ${request.tool} is unavailable in read-only mode.`);
      return principal.allowedTools.has(request.tool)
        ? ALLOW
        : deny('tool_not_granted', `Tool ${request.tool} is not granted to this session.`);
    case 'api_key':
      if (request.surface !== 'v1') return deny('surface_not_permitted', 'API keys can only use the v1 API');
      return principal.scopes.includes(request.scope)
        ? ALLOW
        : deny('scope_missing', `Missing required scope '${request.scope}'`);
    case 'client_token': {
      if (request.surface !== 'rest') return deny('surface_not_permitted', 'Client tokens can only use the dashboard API');
      const required = clientTokenScopeFor(request.method, request.path);
      if (required === null) return deny('surface_not_permitted', 'This route is not available to client tokens');
      return clientTokenAllows(principal.scopes, required)
        ? ALLOW
        : deny('scope_missing', `Missing required scope '${required}'`);
    }
    case 'local_non_owner':
      // Customer data stays with the account that runs the agent; another local
      // account gets a clear way forward instead of a partial read or write.
      return deny('not_data_owner', 'Run the CLI as the user that owns the data directory, or as root.');
    default:
      // An unknown principal kind is never authorized.
      return deny('surface_not_permitted', 'Unknown principal');
  }
}

/**
 * #205 slice 2: the dashboard REST surface's principal. Only a verified owner
 * session (or the open local owner when no token is configured) reaches the
 * gate as a principal; anything else is unauthenticated and never gets one.
 */
export function dashboardPrincipal(verifiedOwner: boolean): Principal | undefined {
  return verifiedOwner ? { kind: 'owner' } : undefined;
}

/** The MCP server's principal from how it was constructed. */
export function mcpPrincipal(deps: { readOnly?: boolean; allowedTools?: ReadonlySet<string> }): Principal {
  if (deps.allowedTools) return { kind: 'scoped_reader', allowedTools: deps.allowedTools, write: deps.readOnly !== true };
  if (deps.readOnly) return { kind: 'mcp_read_only' };
  return { kind: 'owner' };
}

/**
 * #205 slice 3: the local CLI's principal. The CLI acts with the data
 * directory's own rights, so its principal is the owner when the process runs
 * as the directory's owner or as root. Where ownership cannot be read
 * (Windows, or a directory a command is about to create) the process already
 * holds whatever access the filesystem gives it, so it is the owner too.
 */
export function cliPrincipal(identity: { processUid?: number; dataDirUid?: number }): Principal {
  const { processUid, dataDirUid } = identity;
  if (processUid === undefined || dataDirUid === undefined) return { kind: 'owner' };
  if (processUid === 0 || processUid === dataDirUid) return { kind: 'owner' };
  return { kind: 'local_non_owner', uid: processUid };
}
