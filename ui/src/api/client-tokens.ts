import { BASE_URL, handleResponse } from './http';
import { array, fields, nullable, number, oneOf, string, type ContractOutput } from './response-contract-primitives';

/** #1112: scoped tokens the owner issues for other clients of the dashboard API. */
export const CLIENT_TOKEN_SCOPES = ['read', 'drafts', 'send', 'settings', 'admin'] as const;
export type ClientTokenScope = (typeof CLIENT_TOKEN_SCOPES)[number];

const clientToken = fields({
  id: string,
  label: string,
  prefix: string,
  scopes: array(oneOf(...CLIENT_TOKEN_SCOPES)),
  accountId: nullable(string),
  createdAt: number,
  expiresAt: nullable(number),
  revokedAt: nullable(number),
  lastUsedAt: nullable(number),
});
export type ClientToken = ContractOutput<typeof clientToken>;

const listed = fields({ tokens: array(clientToken) });
const created = fields({ token: clientToken, secret: string });
const revoked = fields({ token: clientToken });

export const clientTokensApi = {
  async list(signal?: AbortSignal): Promise<ClientToken[]> {
    return (await handleResponse(await fetch(`${BASE_URL}/client-tokens`, { cache: 'no-store', signal }), 'Failed to load client tokens', listed)).tokens;
  },
  async create(input: { label: string; scopes: ClientTokenScope[]; expiresAt: number | null }): Promise<{ token: ClientToken; secret: string }> {
    const res = await fetch(`${BASE_URL}/client-tokens`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input), cache: 'no-store',
    });
    return handleResponse(res, 'Failed to create the client token', created);
  },
  async revoke(id: string): Promise<ClientToken> {
    const res = await fetch(`${BASE_URL}/client-tokens/${encodeURIComponent(id)}/revoke`, { method: 'POST', cache: 'no-store' });
    return (await handleResponse(res, 'Failed to revoke the client token', revoked)).token;
  },
};

/** A token is live until it is revoked or its expiry passes. */
export function tokenState(token: ClientToken, now: number): 'live' | 'revoked' | 'expired' {
  if (token.revokedAt !== null) return 'revoked';
  if (token.expiresAt !== null && token.expiresAt <= now) return 'expired';
  return 'live';
}
