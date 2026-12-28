/**
 * OAuth 2.1 client provider for remote MCP servers (`@modelcontextprotocol/sdk` v1.32.2).
 *
 * SDK invariants respected:
 * - Objects passed to `saveClientInformation()` and `saveTokens()` are stored
 *   verbatim without stripping fields so `issuer` stays bound to the server
 *   that issued them.
 * - PKCE code verifiers, tokens, and client credentials are AES-256-GCM sealed
 *   via `McpConnectionStore` with per-server AAD.
 * - `state()` produces a CSPRNG nonce verified with `crypto.timingSafeEqual` on callback.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import type { McpConnectionStoreLike } from './mcp-client-types';
import { isRecord } from './records';

export class McpOAuthRedirectRequiredError extends Error {
  constructor(readonly authorizationUrl: string) {
    super('OAuth authorization required');
    this.name = 'McpOAuthRedirectRequiredError';
  }
}

export function timingSafeStateMatch(provided: string, expected: string): boolean {
  if (!provided || !expected) return false;
  const key = randomBytes(32);
  const a = createHmac('sha256', key).update(provided).digest();
  const b = createHmac('sha256', key).update(expected).digest();
  return timingSafeEqual(a, b);
}

function isOAuthTokens(value: unknown): value is OAuthTokens {
  return isRecord(value) && typeof value.access_token === 'string' && typeof value.token_type === 'string';
}

function isClientInformation(value: unknown): value is OAuthClientInformationMixed {
  return isRecord(value) && typeof value.client_id === 'string';
}

export interface McpStoreOAuthProviderOptions {
  serverId: string;
  serverName: string;
  redirectUrl: string;
  store: McpConnectionStoreLike;
  clientName?: string;
}

export class McpStoreOAuthProvider implements OAuthClientProvider {
  private readonly serverId: string;
  private readonly redirectUrlValue: string;
  private readonly store: McpConnectionStoreLike;
  private readonly clientName: string;
  private lastRedirectUrl?: string;

  constructor(options: McpStoreOAuthProviderOptions) {
    this.serverId = options.serverId;
    this.redirectUrlValue = options.redirectUrl;
    this.store = options.store;
    this.clientName = options.clientName ?? `Fable WhatsApp Agent (${options.serverName})`;
  }

  get redirectUrl(): string {
    return this.redirectUrlValue;
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      redirect_uris: [this.redirectUrlValue],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      client_name: this.clientName,
    };
  }

  getLastRedirectUrl(): string | undefined {
    return this.lastRedirectUrl;
  }

  state(): string {
    const existing = this.store.getOAuthState(this.serverId);
    if (existing?.pendingState) return existing.pendingState;
    const nonce = randomBytes(24).toString('base64url');
    this.store.saveOAuthState(this.serverId, { pendingState: nonce });
    return nonce;
  }

  clientInformation(): OAuthClientInformationMixed | undefined {
    const state = this.store.getOAuthState(this.serverId);
    if (!state?.clientInfo || !isClientInformation(state.clientInfo)) return undefined;
    const info: Record<string, unknown> = { ...state.clientInfo };
    if (typeof info.issuer !== 'string' && state.expectedIssuer) {
      info.issuer = state.expectedIssuer;
    }
    return isClientInformation(info) ? info : undefined;
  }

  saveClientInformation(clientInformation: OAuthClientInformationMixed): void {
    const raw: Record<string, unknown> = { ...clientInformation };
    const issuer = typeof raw.issuer === 'string' && raw.issuer.trim() ? raw.issuer.trim() : undefined;
    const update: Parameters<McpConnectionStoreLike['saveOAuthState']>[1] = { clientInfo: raw };
    if (issuer) update.expectedIssuer = issuer;
    this.store.saveOAuthState(this.serverId, update);
  }

  tokens(): OAuthTokens | undefined {
    const state = this.store.getOAuthState(this.serverId);
    if (!state?.tokens || !isOAuthTokens(state.tokens)) return undefined;
    return state.tokens;
  }

  saveTokens(tokens: OAuthTokens): void {
    const raw: Record<string, unknown> = { ...tokens };
    const issuer = typeof raw.issuer === 'string' && raw.issuer.trim() ? raw.issuer.trim() : undefined;
    const update: Parameters<McpConnectionStoreLike['saveOAuthState']>[1] = {
      tokens: raw,
      pendingState: null,
      pendingAuthUrl: null,
    };
    if (issuer) update.expectedIssuer = issuer;
    this.store.saveOAuthState(this.serverId, update);
  }

  redirectToAuthorization(authorizationUrl: URL): void {
    const urlStr = authorizationUrl.toString();
    this.lastRedirectUrl = urlStr;
    this.store.saveOAuthState(this.serverId, { pendingAuthUrl: urlStr });
    throw new McpOAuthRedirectRequiredError(urlStr);
  }

  saveCodeVerifier(codeVerifier: string): void {
    this.store.saveOAuthState(this.serverId, { codeVerifier });
  }

  codeVerifier(): string {
    const verifier = this.store.getOAuthState(this.serverId)?.codeVerifier;
    if (!verifier) {
      throw new Error(`Missing OAuth PKCE code verifier for server '${this.serverId}'`);
    }
    return verifier;
  }

  invalidateCredentials(scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery'): void {
    if (scope === 'all') {
      this.store.clearOAuthState(this.serverId);
      return;
    }
    if (scope === 'client') {
      this.store.saveOAuthState(this.serverId, { clientInfo: null, expectedIssuer: null });
    } else if (scope === 'tokens') {
      this.store.saveOAuthState(this.serverId, { tokens: null });
    } else if (scope === 'verifier') {
      this.store.saveOAuthState(this.serverId, { codeVerifier: null });
    } else if (scope === 'discovery') {
      this.store.saveOAuthState(this.serverId, { pendingAuthUrl: null, pendingState: null });
    }
  }
}
