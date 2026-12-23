/**
 * Contact dossier and contact memory routes, moved out of api.ts (#270) with no behavior change: the
 * dossier (read, edit, facts, commitments, re-extraction) and per-contact memories (list, add,
 * delete). The memory routes used to register later in api.ts; they touch distinct paths, so
 * registering them here with the dossier changes no match.
 */
import type { Context, Hono } from 'hono';
import { normalizeIdempotencyKey } from '../domain/idempotency-receipts';
import { UserMemoryManager } from '../domain/user-memory';
import type { ApiDependencies } from './api';
import { respondIdempotent, runIdempotent } from './idempotency';

export type ContactRouteDeps = Pick<ApiDependencies, 'dossierReextraction' | 'memoryStore' | 'sse' | 'whatsappClient'>;

export interface ContactRouteReceipts {
  idempotency: ReturnType<ApiDependencies['memoryStore']['getIdempotencyReceipts']>;
  /** The owner's idempotency scope: one key space per browser session. */
  ownerScope: (c: Context) => string;
}

export function registerContactRoutes(app: Hono, deps: ContactRouteDeps, receipts: ContactRouteReceipts): void {
  const { idempotency, ownerScope } = receipts;
  // Contact Dossier (Entity Memory & Commitments)
  app.get('/api/contacts/:chatId/dossier', async (c) => {
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) {
      chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    }
    const dossier = deps.memoryStore.getDossier(chatId) ?? {
      chatId,
      name: chatId.split('@')[0],
      stage: 'lead',
      facts: [],
      commitments: [],
      updatedAt: Date.now()
    };
    return c.json({ dossier });
  });

  app.put('/api/contacts/:chatId/dossier', async (c) => {
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) {
      chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    }
    const body = await c.req.json();
    const existing = deps.memoryStore.getDossier(chatId) ?? {
      chatId,
      name: body.name || chatId.split('@')[0],
      stage: 'lead',
      facts: [],
      commitments: [],
      updatedAt: Date.now()
    };

    const updated = {
      ...existing,
      ...body,
      chatId,
      updatedAt: Date.now()
    };
    // #625: an operator-supplied fact/commitment list replaces the records;
    // dropping them lets the store reconcile (kept provenance survives,
    // removed texts retract as operator edits, new texts become operator records).
    if (Array.isArray(body.facts)) delete updated.factRecords;
    if (Array.isArray(body.commitments)) delete updated.commitmentRecords;
    deps.memoryStore.saveDossier(updated);
    deps.sse.broadcast('dossier_updated', { chatId, dossier: updated });
    return c.json({ success: true, dossier: updated });
  });

  app.post('/api/contacts/:chatId/dossier/facts', async (c) => {
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) {
      chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    }
    const body = await c.req.json();
    const fact = String(body.fact || '').trim();
    if (!fact) return c.json({ error: 'Fact is required' }, 400);

    const keyInfo = normalizeIdempotencyKey(c.req.header('Idempotency-Key'));
    const outcome = await runIdempotent(idempotency, {
      scope: `dashboard:${ownerScope(c)}:POST /api/contacts/:chatId/dossier/facts`,
      key: keyInfo.key,
      invalidKey: keyInfo.invalid,
      identity: { chatId, fact },
      chatId,
      route: 'POST /api/contacts/:chatId/dossier/facts',
    }, async () => {
      deps.memoryStore.addFactToDossier(chatId, fact);
      const updated = deps.memoryStore.getDossier(chatId);
      deps.sse.broadcast('dossier_updated', { chatId, dossier: updated });
      return { status: 200, body: { success: true, dossier: updated } };
    });
    return respondIdempotent(c, outcome, 'dashboard');
  });

  app.post('/api/contacts/:chatId/dossier/commitments', async (c) => {
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) {
      chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    }
    const body = await c.req.json();
    const commitment = String(body.commitment || '').trim();
    if (!commitment) return c.json({ error: 'Commitment is required' }, 400);

    const keyInfo = normalizeIdempotencyKey(c.req.header('Idempotency-Key'));
    const outcome = await runIdempotent(idempotency, {
      scope: `dashboard:${ownerScope(c)}:POST /api/contacts/:chatId/dossier/commitments`,
      key: keyInfo.key,
      invalidKey: keyInfo.invalid,
      identity: { chatId, commitment },
      chatId,
      route: 'POST /api/contacts/:chatId/dossier/commitments',
    }, async () => {
      deps.memoryStore.addCommitmentToDossier(chatId, commitment);
      const updated = deps.memoryStore.getDossier(chatId);
      deps.sse.broadcast('dossier_updated', { chatId, dossier: updated });
      return { status: 200, body: { success: true, dossier: updated } };
    });
    return respondIdempotent(c, outcome, 'dashboard');
  });

  app.post('/api/contacts/:chatId/dossier/reextract', async (c) => {
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) {
      chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    }
    if (!deps.dossierReextraction) {
      return c.json({ error: 'Dossier re-extraction is not wired in this runtime' }, 503);
    }
    // Operator-triggered re-extraction over current stored truth (#625):
    // stale records resolve to reactivated/superseded/retracted.
    deps.dossierReextraction.requestReextraction(chatId);
    await deps.dossierReextraction.flush(chatId);
    const dossier = deps.memoryStore.getDossier(chatId);
    deps.sse.broadcast('dossier_updated', { chatId, dossier });
    return c.json({ success: true, dossier });
  });

  // Contact Memory Routes
  app.get('/api/contacts/:jid/memories', (c) => {
    const jid = c.req.param('jid');
    const memories = deps.memoryStore.getContactMemories('default', jid);
    return c.json({ memories });
  });

  app.post('/api/contacts/:jid/memories', async (c) => {
    const jid = c.req.param('jid');
    const body = await c.req.json().catch(() => ({}));
    const manager = new UserMemoryManager(deps.memoryStore.getSqliteStore());

    const commandText = body.command || `Remember that ${body.content || ''}`;
    const keyInfo = normalizeIdempotencyKey(c.req.header('Idempotency-Key'));
    const outcome = await runIdempotent(idempotency, {
      scope: `dashboard:${ownerScope(c)}:POST /api/contacts/:jid/memories`,
      key: keyInfo.key,
      invalidKey: keyInfo.invalid,
      identity: { jid, commandText: String(commandText) },
      chatId: jid,
      route: 'POST /api/contacts/:jid/memories',
    }, async () => {
      const result = await manager.handleCommand('default', jid, commandText);
      // A credential rejection is re-screened on retry, never replayed.
      return result.status === 'rejected_credential'
        ? { status: 422, body: result, store: false }
        : { status: 200, body: result };
    });
    return respondIdempotent(c, outcome, 'dashboard');
  });

  app.delete('/api/contacts/:jid/memories/:id', (c) => {
    const jid = c.req.param('jid');
    const memoryId = c.req.param('id');
    const success = deps.memoryStore.deleteContactMemory('default', jid, memoryId);
    return c.json({ success });
  });
}
