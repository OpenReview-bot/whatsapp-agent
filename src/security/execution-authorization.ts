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

export type Principal =
  /** The verified dashboard owner (or the local owner): everything the runtime offers. */
  | { kind: 'owner' }
  /** A standalone MCP process with no WhatsApp channel (`MCP_WHATSAPP_CHANNEL=none`): read tools only. */
  | { kind: 'mcp_read_only' }
  /** An attach grant: exactly the allowlisted tools, writes only when the owner opted in. */
  | { kind: 'scoped_reader'; allowedTools: ReadonlySet<string>; write: boolean }
  /** A scoped v1 API key: exactly its granted scopes on the v1 surface. */
  | { kind: 'api_key'; keyId: string; scopes: readonly string[] };

export type ExecutionRequest =
  | { surface: 'mcp'; tool: string; readOnlyTool: boolean }
  | { surface: 'v1'; scope: string }
  /** #205 slice 2: the owner dashboard REST surface (`/api/*`, SSE included). */
  | { surface: 'rest'; method: string; path: string };

export type AuthorizationDenial = 'read_only_principal' | 'tool_not_granted' | 'scope_missing' | 'surface_not_permitted';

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
