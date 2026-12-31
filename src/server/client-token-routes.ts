import type { Hono } from 'hono';
import { isRecord } from '../mcp/records';
import type { AuditChain } from '../security/audit-chain';
import { ClientTokenInputError, type ClientTokenStore } from '../security/client-token-store';
import { isAppLocalOwner, isAppOwnerSession } from './dashboard-auth';

/**
 * #1112 slice 1: the owner issues, lists and revokes scoped dashboard client
 * tokens. Only the owner reaches these routes, never a client token, and the
 * owner token itself is not managed here. A new token's secret is in the
 * create answer once and nowhere else. Every create and revoke lands in the
 * audit chain, without the secret.
 */
export interface ClientTokenRoutesDeps {
  tokens: () => ClientTokenStore;
  audit: Pick<AuditChain, 'recordChange'>;
}

const BASE = '/api/client-tokens';

function readExpiry(value: unknown): number | null | undefined {
  if (value === undefined || value === null) return null;
  return typeof value === 'number' ? value : undefined;
}

export function registerClientTokenRoutes(app: Hono, deps: ClientTokenRoutesDeps): void {
  app.use(BASE, async (c, next) => {
    if (!isAppOwnerSession(app, c) && !isAppLocalOwner(app)) return c.json({ error: 'Owner access required' }, 403);
    c.header('Cache-Control', 'no-store');
    return next();
  });
  app.use(`${BASE}/*`, async (c, next) => {
    if (!isAppOwnerSession(app, c) && !isAppLocalOwner(app)) return c.json({ error: 'Owner access required' }, 403);
    c.header('Cache-Control', 'no-store');
    return next();
  });

  app.get(BASE, (c) => c.json({ tokens: deps.tokens().list() }));

  app.post(BASE, async (c) => {
    const body: unknown = await c.req.json().catch(() => undefined);
    const record: Record<string, unknown> = isRecord(body) ? body : {};
    const expiresAt = readExpiry(record.expiresAt);
    const accountId = typeof record.accountId === 'string' && record.accountId.trim() ? record.accountId.trim() : null;
    if (expiresAt === undefined) return c.json({ error: 'expiresAt must be a time in milliseconds' }, 400);
    try {
      const created = deps.tokens().create({
        label: typeof record.label === 'string' ? record.label : '',
        scopes: record.scopes,
        expiresAt,
        accountId,
      });
      deps.audit.recordChange(
        { actor: 'owner', action: 'client_token.create', entity: 'client_token', entityId: created.record.id },
        null,
        { label: created.record.label, scopes: created.record.scopes, expiresAt: created.record.expiresAt, accountId: created.record.accountId },
      );
      return c.json({ token: created.record, secret: created.plaintext }, 201);
    } catch (error) {
      if (error instanceof ClientTokenInputError) return c.json({ error: error.message }, 400);
      throw error;
    }
  });

  app.post(`${BASE}/:id/revoke`, (c) => {
    const id = c.req.param('id');
    const tokens = deps.tokens();
    const existing = tokens.get(id);
    if (!existing) return c.json({ error: 'No such client token' }, 404);
    if (!tokens.revoke(id)) return c.json({ token: existing });
    deps.audit.recordChange(
      { actor: 'owner', action: 'client_token.revoke', entity: 'client_token', entityId: id },
      { revoked: false },
      { revoked: true },
    );
    return c.json({ token: tokens.get(id) });
  });
}
