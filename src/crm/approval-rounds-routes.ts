import type { Hono } from 'hono';
import type { Deliverable } from '../domain/approval-rounds';
import { InvalidDeliverableError, type ApprovalRoundsStore } from '../domain/approval-rounds-store';
import { isRecord } from '../domain/sqlite-values';
import type { AgentDraft } from '../domain/types';
import type { SalesDialect } from '../sales/types';
import { isAppLocalOwner, isAppOwnerSession } from '../server/dashboard-auth';

/**
 * #931 part 2: the owner's routes for a client's deliverables. Asking for approval opens a round and
 * puts the request in the client's chat as a pending draft; the owner sends it, edits it or drops it,
 * so every request goes out through the send ledger and nothing is sent from here.
 */
export interface ApprovalRoundsRoutesDeps {
  rounds: ApprovalRoundsStore;
  drafts?: { saveDraft(draft: AgentDraft): void };
  dialect?: (brandId: string) => SalesDialect;
}

const BASE = '/api/brands/:brandId/deliverables';
const validBrand = (id: string): boolean => /^[A-Za-z0-9_-]{1,64}$/.test(id);
const validChat = (id: unknown): id is string => typeof id === 'string' && id.length > 0 && id.length <= 200;

/** The request the client reads; the two reply words are the ones readClientAnswer accepts. */
export function approvalRequestText(title: string, round: number, dialect: SalesDialect): string {
  if (dialect === 'en') {
    return `Please review "${title}"${round > 1 ? ` (round ${round})` : ''}. Reply "approved" to approve it, or "changes:" followed by what you'd like changed.`;
  }
  const verb = dialect === 'ar-SA' ? 'ابغى' : 'عايز';
  return `ممكن تراجع "${title}"${round > 1 ? ` (المراجعة رقم ${round})` : ''}؟ لو تمام ابعت "موافق"، ولو ${verb} تعديل ابعت "تعديل:" وبعدها المطلوب.`;
}

const withChanges = (deps: ApprovalRoundsRoutesDeps, brandId: string, deliverable: Deliverable) =>
  ({ ...deliverable, changes: deps.rounds.changesFor(brandId, deliverable.id) });

export function registerApprovalRoundsRoutes(app: Hono, deps: ApprovalRoundsRoutesDeps): void {
  // Deliverables name a client's chat: an owner session only, like the orders routes.
  for (const path of [BASE, `${BASE}/*`]) {
    app.use(path, async (c, next) => {
      if (!isAppOwnerSession(app, c) && !isAppLocalOwner(app)) return c.json({ error: 'Owner access required' }, 403);
      if (!validBrand(c.req.param('brandId') ?? '')) return c.json({ error: 'Invalid brand' }, 400);
      return next();
    });
  }

  app.get(BASE, (c) => {
    const brandId = c.req.param('brandId');
    const chatId = c.req.query('chatId');
    if (!validChat(chatId)) return c.json({ error: 'chatId is required' }, 400);
    return c.json({ deliverables: deps.rounds.listForChat(brandId, chatId).map((d) => withChanges(deps, brandId, d)) });
  });

  app.post(BASE, async (c) => {
    const brandId = c.req.param('brandId');
    const body: unknown = await c.req.json().catch(() => null);
    if (!isRecord(body)) return c.json({ error: 'Invalid body' }, 400);
    const { chatId, title, includedRounds } = body;
    if (!validChat(chatId) || typeof title !== 'string' || typeof includedRounds !== 'number') {
      return c.json({ error: 'chatId, title and includedRounds are required' }, 400);
    }
    try {
      return c.json({ deliverable: withChanges(deps, brandId, deps.rounds.create(brandId, { chatId, title, includedRounds })) }, 201);
    } catch (error) {
      if (error instanceof InvalidDeliverableError) return c.json({ error: error.message }, 400);
      throw error;
    }
  });

  app.post(`${BASE}/:id/request`, (c) => {
    const brandId = c.req.param('brandId');
    if (!deps.drafts) return c.json({ error: 'Drafts are not available in this runtime' }, 503);
    const outcome = deps.rounds.apply(brandId, c.req.param('id'), { type: 'request', now: Date.now() });
    if (!outcome) return c.json({ error: 'Deliverable not found' }, 404);
    if (!outcome.ok) return c.json({ error: outcome.reason }, 409);
    const { deliverable } = outcome;
    const now = Date.now();
    deps.drafts.saveDraft({
      id: `draft_approval_${deliverable.id}_${deliverable.round}`,
      chatId: deliverable.chatId,
      incomingMessageId: `approval_${deliverable.id}_${deliverable.round}`,
      incomingText: '[Approval request]',
      proposedReply: approvalRequestText(deliverable.title, deliverable.round, deps.dialect?.(brandId) ?? 'ar-EG'),
      reasoning: `The owner asked the client to approve "${deliverable.title}", round ${deliverable.round}.`,
      confidence: 1,
      createdAt: now,
      status: 'pending',
      intent: 'crm_approval_request',
      gate: { action: 'draft', reason: 'approval_request', features: { deterministic: true } },
    });
    return c.json({ deliverable: withChanges(deps, brandId, deliverable), drafted: true });
  });

  app.post(`${BASE}/:id/cancel`, (c) => {
    const brandId = c.req.param('brandId');
    const outcome = deps.rounds.apply(brandId, c.req.param('id'), { type: 'cancel', now: Date.now() });
    if (!outcome) return c.json({ error: 'Deliverable not found' }, 404);
    if (!outcome.ok) return c.json({ error: outcome.reason }, 409);
    return c.json({ deliverable: withChanges(deps, brandId, outcome.deliverable) });
  });
}
