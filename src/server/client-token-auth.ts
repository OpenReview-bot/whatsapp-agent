/**
 * #1112 slice 2: a scoped client token on the dashboard REST surface.
 *
 * A bearer that carries the client-token prefix is looked up in the store; a
 * live one resolves to the `client_token` principal and the shared execution
 * gate decides by its scopes. A wrong, revoked, expired or other-account
 * token gets exactly the answer a wrong owner token gets. A client token is
 * refused on a request that reached the server over plain HTTP from another
 * machine, so it never crosses a network in the clear; loopback, HTTPS, and
 * HTTPS ended at a trusted proxy are accepted.
 */
import type { Context } from 'hono';
import type { Principal } from '../security/execution-authorization';
import { CLIENT_TOKEN_PREFIX, type ClientTokenStore } from '../security/client-token-store';

export interface ClientTokenAuthOptions {
  tokens: () => ClientTokenStore | undefined;
  /** The account this process serves; a token bound to another account is refused. */
  accountId?: string;
  /** Proxies whose X-Forwarded-Proto is believed. */
  trustedProxies: ReadonlySet<string>;
}

export type ClientTokenResolution =
  /** The request carries no client token: the owner checks decide. */
  | { kind: 'none' }
  | { kind: 'principal'; principal: Principal }
  /** Answered like a wrong owner token. */
  | { kind: 'unauthenticated' }
  | { kind: 'insecure_transport' };

const LOOPBACK_PEERS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

export function clientBearer(authorization: string | undefined): string | undefined {
  const bearer = /^Bearer\s+(.+)$/i.exec(authorization ?? '')?.[1]?.trim();
  return bearer?.startsWith(CLIENT_TOKEN_PREFIX) ? bearer : undefined;
}

function arrivedSecurely(c: Context, peer: string, trustedProxies: ReadonlySet<string>): boolean {
  if (LOOPBACK_PEERS.has(peer)) return true;
  if (new URL(c.req.url).protocol === 'https:') return true;
  return trustedProxies.has(peer) && c.req.header('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase() === 'https';
}

export function resolveClientToken(c: Context, peer: string, options: ClientTokenAuthOptions): ClientTokenResolution {
  const presented = clientBearer(c.req.header('authorization'));
  if (!presented) return { kind: 'none' };
  if (!arrivedSecurely(c, peer, options.trustedProxies)) return { kind: 'insecure_transport' };
  const store = options.tokens();
  const record = store?.verify(presented);
  if (!record) return { kind: 'unauthenticated' };
  if (record.accountId !== null && record.accountId !== (options.accountId ?? null)) return { kind: 'unauthenticated' };
  return { kind: 'principal', principal: { kind: 'client_token', tokenId: record.id, scopes: record.scopes } };
}
