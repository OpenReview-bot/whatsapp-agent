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
export interface ApprovalDrafts {
  saveDraft(draft: AgentDraft): void;
  getDraft(id: string): AgentDraft | undefined;
  updateDraftStatus(id: string, status: AgentDraft['status']): AgentDraft | undefined;
}

export interface ApprovalRoundsRoutesDeps {
  rounds: ApprovalRoundsStore;
  /** The brand the runtime's drafts belong to; deliverables live under it only. */
  brandId: string;
  drafts?: ApprovalDrafts;
  dialect?: (brandId: string) => SalesDialect;
}

/** The pending draft that carries a round's request. */
export const approvalDraftId = (deliverable: Pick<Deliverable, 'id' | 'round'>): string => `draft_approval_${deliverable.id}_${deliverable.round}`;
/** The draft that carries the one satisfaction question for an approved deliverable. */
export const satisfactionDraftId = (deliverable: Pick<Deliverable, 'id'>): string => `draft_satisfaction_${deliverable.id}`;

export function satisfactionQuestionText(title: string, dialect: SalesDialect): string {
  if (dialect === 'en') return `How happy are you with "${title}"? Reply with a number from 0 to 10.`;
  return `قد إيه انت راضي عن "${title}"؟ ابعت رقم من 0 لـ 10.`;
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

/** A draft that is waiting to be sent or already went out, so the client may be answering it. */
const isOut = (draft: AgentDraft | undefined): boolean => draft !== undefined && draft.status !== 'rejected' && draft.status !== 'expired';

/** A request the client may be answering; one whose draft was dropped or expired never reached them. */
const requestOut = (deps: ApprovalRoundsRoutesDeps, deliverable: Deliverable): boolean =>
  deliverable.status === 'awaiting_client' && (!deps.drafts || isOut(deps.drafts.getDraft(approvalDraftId(deliverable))));

const withChanges = (deps: ApprovalRoundsRoutesDeps, brandId: string, deliverable: Deliverable) => ({
  ...deliverable,
  changes: deps.rounds.changesFor(brandId, deliverable.id),
  ratingAsked: deliverable.satisfaction === undefined && isOut(deps.drafts?.getDraft(satisfactionDraftId(deliverable))),
  requestOut: requestOut(deps, deliverable),
});

export function registerApprovalRoundsRoutes(app: Hono, deps: ApprovalRoundsRoutesDeps): void {
  // Deliverables name a client's chat: an owner session only, like the orders routes.
  for (const path of [BASE, `${BASE}/*`]) {
    app.use(path, async (c, next) => {
      if (!isAppOwnerSession(app, c) && !isAppLocalOwner(app)) return c.json({ error: 'Owner access required' }, 403);
      const brandId = c.req.param('brandId') ?? '';
      if (!validBrand(brandId)) return c.json({ error: 'Invalid brand' }, 400);
      // Drafts and their outcomes belong to the runtime brand, so deliverables can't live under another.
      if (brandId !== deps.brandId) return c.json({ error: 'Unknown brand' }, 404);
      return next();
    });
  }

  // The cockpit asks which brand its deliverables live under, so it never guesses one.
  app.get('/api/deliverables/brand', (c) => {
    if (!isAppOwnerSession(app, c) && !isAppLocalOwner(app)) return c.json({ error: 'Owner access required' }, 403);
    return c.json({ brandId: deps.brandId });
  });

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
    const id = c.req.param('id');
    const drafts = deps.drafts;
    if (!drafts) return c.json({ error: 'Drafts are not available in this runtime' }, 503);
    const current = deps.rounds.get(brandId, id);
    if (!current) return c.json({ error: 'Deliverable not found' }, 404);
    const now = Date.now();
    // An open request whose draft the owner dropped (or that expired) never reached the client, so it
    // is taken back and asked again; a draft still pending or already sent keeps the request open.
    if (current.status === 'awaiting_client') {
      const sent = drafts.getDraft(approvalDraftId(current));
      if (!sent || sent.status === 'rejected' || sent.status === 'expired') deps.rounds.apply(brandId, id, { type: 'withdraw', now });
    }
    // A reply is read only when one request waits in the chat, so a second one would leave both unanswerable.
    // Another deliverable's request whose draft was dropped never reached the client, so it is taken back.
    const others = deps.rounds.listForChat(brandId, current.chatId).filter((item) => item.id !== id && item.status === 'awaiting_client');
    if (others.some((item) => requestOut(deps, item))) return c.json({ error: 'another_request_waiting' }, 409);
    for (const item of others) deps.rounds.apply(brandId, item.id, { type: 'withdraw', now });
    const dialect = deps.dialect?.(brandId) ?? 'ar-EG';
    const outcome = deps.rounds.apply(brandId, id, { type: 'request', now });
    if (!outcome) return c.json({ error: 'Deliverable not found' }, 404);
    if (!outcome.ok) return c.json({ error: outcome.reason }, 409);
    const { deliverable } = outcome;
    try {
      drafts.saveDraft({
        id: approvalDraftId(deliverable),
        chatId: deliverable.chatId,
        incomingMessageId: `approval_${deliverable.id}_${deliverable.round}`,
        incomingText: '[Approval request]',
        proposedReply: approvalRequestText(deliverable.title, deliverable.round, dialect),
        reasoning: `The owner asked the client to approve "${deliverable.title}", round ${deliverable.round}.`,
        confidence: 1,
        createdAt: now,
        status: 'pending',
        intent: 'crm_approval_request',
        gate: { action: 'draft', reason: 'approval_request', features: { deterministic: true } },
      });
    } catch (error) {
      // No draft, no request: the round is taken back so the owner can try again.
      deps.rounds.apply(brandId, id, { type: 'withdraw', now });
      throw error;
    }
    return c.json({ deliverable: withChanges(deps, brandId, deliverable), drafted: true });
  });

  // The one satisfaction question, only after approval and only once.
  app.post(`${BASE}/:id/satisfaction-request`, (c) => {
    const brandId = c.req.param('brandId');
    const drafts = deps.drafts;
    if (!drafts) return c.json({ error: 'Drafts are not available in this runtime' }, 503);
    const deliverable = deps.rounds.get(brandId, c.req.param('id'));
    if (!deliverable) return c.json({ error: 'Deliverable not found' }, 404);
    if (deliverable.status !== 'approved') return c.json({ error: 'not_approved' }, 409);
    if (deliverable.satisfaction !== undefined) return c.json({ error: 'already_rated' }, 409);
    if (isOut(drafts.getDraft(satisfactionDraftId(deliverable)))) return c.json({ error: 'already_asked' }, 409);
    // A score is read only when one question is out in the chat, so a second one waits for the first answer.
    const asked = deps.rounds.unratedForChat(brandId, deliverable.chatId).some((item) => item.id !== deliverable.id && isOut(drafts.getDraft(satisfactionDraftId(item))));
    if (asked) return c.json({ error: 'another_question_waiting' }, 409);
    drafts.saveDraft({
      id: satisfactionDraftId(deliverable),
      chatId: deliverable.chatId,
      incomingMessageId: `satisfaction_${deliverable.id}`,
      incomingText: '[Satisfaction question]',
      proposedReply: satisfactionQuestionText(deliverable.title, deps.dialect?.(brandId) ?? 'ar-EG'),
      reasoning: `The owner asked the client to rate "${deliverable.title}" after approving it.`,
      confidence: 1,
      createdAt: Date.now(),
      status: 'pending',
      intent: 'crm_satisfaction_question',
      gate: { action: 'draft', reason: 'satisfaction_question', features: { deterministic: true } },
    });
    return c.json({ drafted: true });
  });

  app.post(`${BASE}/:id/cancel`, (c) => {
    const brandId = c.req.param('brandId');
    const before = deps.rounds.get(brandId, c.req.param('id'));
    const outcome = deps.rounds.apply(brandId, c.req.param('id'), { type: 'cancel', now: Date.now() });
    if (!outcome || !before) return c.json({ error: 'Deliverable not found' }, 404);
    // A request still waiting as a draft must not go out for a cancelled deliverable. A repeat cancel
    // expires it too, so a failure between the two writes is mended by trying again.
    const cancelled = outcome.ok ? outcome.deliverable : before;
    if (cancelled.status === 'cancelled' && deps.drafts?.getDraft(approvalDraftId(before))?.status === 'pending') {
      deps.drafts.updateDraftStatus(approvalDraftId(before), 'expired');
    }
    if (!outcome.ok) return c.json({ error: outcome.reason }, 409);
    return c.json({ deliverable: withChanges(deps, brandId, outcome.deliverable) });
  });
}
