/**
 * Operation routes, moved out of api.ts (#270) with no behavior change: captured decision envelopes
 * with their fenced dry-run replay (#214), and durable send-intent handles (#209) with cancel, retry
 * and the evidence-only reconcile (#215).
 */
import type { Hono } from 'hono';
import { envelopeCompleteness, verifyEnvelope } from '../ai/decision-envelope';
import { parseReplayCandidate, replayEnvelope } from '../ai/decision-replay';
import { ReconcileRefusal, type SendIntentService } from '../domain/send-intent-service';
import { sendOperationView } from '../domain/send-operation';
import { isRecord } from '../domain/sqlite-values';
import type { ApiDependencies } from './api';

export type OperationRouteDeps = Pick<ApiDependencies, 'memoryStore'>;

export interface OperationRouteDelivery {
  /** The one send-intent service of this API instance, created on first use. */
  getDelivery: () => SendIntentService;
  /** After a human send, held drafts for that chat that it made stale are superseded. */
  supersedeHeldDraftsAfterHumanSend: (chatId: string, state: string, createdAt: number) => void;
}

export function registerOperationRoutes(app: Hono, deps: OperationRouteDeps, delivery: OperationRouteDelivery): void {
  const { getDelivery, supersedeHeldDraftsAfterHumanSend } = delivery;
  // #214 slice 2: captured decision envelopes and a fenced dry-run replay.
  // The envelope holds hashes and references, never customer or reply text;
  // a replay reads only and reports would-have effects. Model re-runs stay
  // off on this surface.
  app.get('/api/decision-envelopes', (c) => {
    const chatId = c.req.query('chatId')?.trim();
    if (!chatId) return c.json({ error: 'chatId is required' }, 400);
    const limit = Number(c.req.query('limit') ?? 50);
    const envelopes = deps.memoryStore.getDecisionEnvelopeStore().listForChat(chatId, Number.isFinite(limit) ? limit : 50);
    c.header('Cache-Control', 'no-store');
    return c.json({ envelopes: envelopes.map((envelope) => Object.assign(envelope, { completeness: envelopeCompleteness(envelope), intact: verifyEnvelope(envelope) })) });
  });

  app.post('/api/decision-envelopes/:envelopeId/replay', async (c) => {
    const envelope = deps.memoryStore.getDecisionEnvelopeStore().get(c.req.param('envelopeId'));
    if (!envelope) return c.json({ error: 'Decision envelope not found' }, 404);
    const body: unknown = await c.req.json().catch(() => ({}));
    const candidate = isRecord(body) ? parseReplayCandidate(body.candidate) : undefined;
    if (!candidate) return c.json({ error: 'candidate needs an id and a positive integer version; model, rules and promptStampHash are optional' }, 400);
    const report = await replayEnvelope(envelope, {
      candidate,
      readInput: (chatId, messageId) => deps.memoryStore.getMessage(chatId, messageId)?.text,
    });
    c.header('Cache-Control', 'no-store');
    return c.json({ replay: report, modelRerun: 'off' });
  });

  // #209: durable operation handle. A client that lost its connection polls
  // by id; the view carries state and history, never message content.
  app.get('/api/send-intents/:intentId', (c) => {
    const view = sendOperationView(deps.memoryStore.getSendLedger(), c.req.param('intentId'));
    if (!view) return c.json({ error: 'Operation not found' }, 404);
    c.header('Cache-Control', 'no-store');
    return c.json({ operation: view });
  });

  app.post('/api/send-intents/:intentId/cancel', async (c) => {
    const body: unknown = await c.req.json().catch(() => ({}));
    if (!isRecord(body) || body.confirm !== true) return c.json({ error: 'Explicit cancel confirmation is required' }, 400);
    const intentId = c.req.param('intentId');
    const result = getDelivery().cancelQueued(intentId);
    const view = sendOperationView(deps.memoryStore.getSendLedger(), intentId);
    if (!view) return c.json({ error: 'Operation not found' }, 404);
    if (!result.cancelled) {
      return c.json({ error: 'Only a queued operation can be cancelled', code: 'not_cancellable', operation: view }, 409);
    }
    return c.json({ success: true, operation: view });
  });

  app.post('/api/send-intents/:intentId/retry', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    if (body.confirm !== true) return c.json({ error: 'Explicit retry confirmation is required' }, 400);
    const intentId = c.req.param('intentId');
    try {
      const result = await getDelivery().retryUncertain(
        intentId, String(body.clientMutationId || crypto.randomUUID())
      );
      const success = ['accepted', 'delivered', 'read'].includes(result.intent.state);
      supersedeHeldDraftsAfterHumanSend(result.intent.chatId, result.intent.state, result.intent.createdAt);
      const payload = {
        success,
        intentId: result.intent.id,
        state: result.intent.state,
        message: result.message,
        needsReconciliation: result.intent.state === 'uncertain',
        ...(result.metaError ? { metaError: result.metaError, error: result.metaError.summary } : {})
      };
      return success ? c.json(payload) : c.json(payload, 202);
    } catch (error: unknown) {
      // #215: a retry the evidence check refused says why, with the evidence it found.
      if (error instanceof ReconcileRefusal) return c.json({ error: error.message, code: error.code, evidence: error.evidence }, 409);
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 409);
    }
  });

  // #215 (AC-20, decision 5A): the evidence check on its own. It never resends; a send the chat
  // shows as delivered is reconciled as accepted, anything else is reported as it stands.
  app.post('/api/send-intents/:intentId/reconcile', async (c) => {
    const body: unknown = await c.req.json().catch(() => ({}));
    if (!isRecord(body) || body.confirm !== true) return c.json({ error: 'Explicit reconcile confirmation is required' }, 400);
    const intentId = c.req.param('intentId');
    const reconcile = getDelivery().reconcileUncertain(intentId);
    const view = sendOperationView(deps.memoryStore.getSendLedger(), intentId);
    if (!view) return c.json({ error: 'Operation not found' }, 404);
    return c.json({ reconcile, operation: view });
  });
}
