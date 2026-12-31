import type { Context, Hono } from 'hono';
import { logEvent } from '../observability/safe-log';
import type { AuditChain } from '../security/audit-chain';

/**
 * #930: reading a customer's file or conversation leaves a row in the audit chain. Only a
 * successful GET counts, and the row holds the route's action and the (hashed) chat id.
 */
export const SENSITIVE_READS: ReadonlyArray<{ pattern: RegExp; action: string; entity: string }> = [
  { pattern: /^\/api\/chats\/([^/]+)\/messages$/, action: 'conversation.read', entity: 'chat' },
  { pattern: /^\/api\/chats\/([^/]+)\/notes$/, action: 'conversation.notes.read', entity: 'chat' },
  { pattern: /^\/api\/chats\/([^/]+)\/agreements$/, action: 'contact.agreements.read', entity: 'chat' },
  { pattern: /^\/api\/contacts\/([^/]+)\/dossier$/, action: 'contact.dossier.read', entity: 'contact' },
  { pattern: /^\/api\/contacts\/([^/]+)\/memories$/, action: 'contact.memories.read', entity: 'contact' },
  // #945: the delivery address of an order taken in the chat.
  { pattern: /^\/api\/brands\/[^/]+\/sales\/orders\/([^/]+)\/delivery-address$/, action: 'order.address.read', entity: 'order' },
  // #1131: the transfer references customers sent, waiting on the owner's check.
  { pattern: /^\/api\/brands\/([^/]+)\/sales\/transfer-claims$/, action: 'transfer_claims.read', entity: 'brand' },
];

function sensitiveRead(path: string): { action: string; entity: string; entityId: string } | undefined {
  for (const read of SENSITIVE_READS) {
    const match = read.pattern.exec(path);
    const raw = match?.[1];
    if (raw) {
      try {
        return { action: read.action, entity: read.entity, entityId: decodeURIComponent(raw) };
      } catch {
        return { action: read.action, entity: read.entity, entityId: raw };
      }
    }
  }
  return undefined;
}

export function registerSensitiveReadAudit(
  app: Hono,
  chain: Pick<AuditChain, 'recordRead'>,
  resolveActor: (c: Context) => string = () => 'owner',
): void {
  app.use('/api/*', async (c, next) => {
    await next();
    if (c.req.method !== 'GET' || c.res.status !== 200) return;
    const read = sensitiveRead(c.req.path);
    if (!read) return;
    try {
      chain.recordRead({ actor: resolveActor(c), ...read });
    } catch (error) {
      // The owner keeps the page; the missing row is reported, never hidden.
      logEvent('error', 'audit_read_not_recorded', { action: read.action, error: error instanceof Error ? error.name : 'unknown' });
    }
  });
}
