/**
 * #923: owner routes for a contact's standing agreements. Agreement text never enters logs; the
 * actor comes from the server-side principal, never from the payload.
 */
import type { Context, Hono } from 'hono';
import { MediaTooLargeError, readRequestBodyTextWithCap } from '../agent/media-bounds';
import { AGREEMENT_KINDS, MAX_AGREEMENT_CHARS, type AgreementFailure } from '../domain/contact-agreements-store';
import { isRecord } from '../domain/sqlite-values';
import { hashChatId, logEvent } from '../observability/safe-log';
import type { ApiDependencies } from './api';

const BODY_MAX_BYTES = 4_096;

export type ContactAgreementsRouteDeps = Pick<ApiDependencies, 'memoryStore' | 'sse'> &
  Partial<Pick<ApiDependencies, 'whatsappClient'>>;

const FAILURE_STATUS: Record<AgreementFailure, { status: 400 | 404 | 409; error: string }> = {
  chat_not_found: { status: 404, error: 'Chat not found' },
  not_found: { status: 404, error: 'Agreement not found' },
  invalid_kind: { status: 400, error: `kind must be one of ${AGREEMENT_KINDS.join(', ')}` },
  invalid_body: { status: 400, error: `body must be between 1 and ${MAX_AGREEMENT_CHARS} characters` },
  invalid_author: { status: 400, error: 'Invalid actor' },
  too_many_open: { status: 409, error: 'This contact already has the most open agreements allowed; close one first' },
  already_closed: { status: 409, error: 'Agreement is already closed' },
};

async function chatIdOf(c: Context, deps: ContactAgreementsRouteDeps): Promise<string> {
  const raw = c.req.param('chatId') ?? '';
  return deps.whatsappClient?.canonicalizeJid ? deps.whatsappClient.canonicalizeJid(raw) : raw;
}

async function readJson(c: Context): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; status: 400 | 413; error: string }> {
  let raw: string;
  try {
    raw = await readRequestBodyTextWithCap(c.req.raw, BODY_MAX_BYTES);
  } catch (err) {
    if (err instanceof MediaTooLargeError) return { ok: false, status: 413, error: 'Request body too large' };
    return { ok: false, status: 400, error: 'Invalid request body' };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? { ok: true, value: parsed } : { ok: false, status: 400, error: 'Body must be a JSON object' };
  } catch {
    return { ok: false, status: 400, error: 'Invalid JSON body' };
  }
}

export function registerContactAgreementsRoutes(
  app: Hono,
  deps: ContactAgreementsRouteDeps,
  options: { resolveActor?: (c: Context) => string } = {},
): void {
  const resolveActor = options.resolveActor ?? (() => 'owner');

  app.get('/api/chats/:chatId/agreements', async (c) => {
    const chatId = await chatIdOf(c, deps);
    c.header('Cache-Control', 'no-store');
    if (!deps.memoryStore.getChat(chatId)) return c.json({ error: 'Chat not found' }, 404);
    const includeClosed = c.req.query('includeClosed') === '1';
    return c.json({ chatId, agreements: deps.memoryStore.getContactAgreementsStore().list(chatId, { includeClosed }) });
  });

  app.post('/api/chats/:chatId/agreements', async (c) => {
    const chatId = await chatIdOf(c, deps);
    c.header('Cache-Control', 'no-store');
    const parsed = await readJson(c);
    if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);
    const body = typeof parsed.value.body === 'string' ? parsed.value.body : '';
    const result = deps.memoryStore.getContactAgreementsStore().add({ chatId, kind: parsed.value.kind, body, authorId: resolveActor(c) });
    if (!result.ok) return c.json({ error: FAILURE_STATUS[result.reason].error }, FAILURE_STATUS[result.reason].status);
    logEvent('info', 'contact_agreement_added', { chat: hashChatId(chatId), agreementId: result.agreement.id, kind: result.agreement.kind });
    deps.sse.broadcast('contact_agreements_updated', { chatId, action: 'added', agreementId: result.agreement.id });
    return c.json({ agreement: result.agreement }, 201);
  });

  app.post('/api/chats/:chatId/agreements/:agreementId/close', async (c) => {
    const chatId = await chatIdOf(c, deps);
    c.header('Cache-Control', 'no-store');
    const result = deps.memoryStore.getContactAgreementsStore().close({ chatId, id: c.req.param('agreementId') ?? '', actorId: resolveActor(c) });
    if (!result.ok) return c.json({ error: FAILURE_STATUS[result.reason].error }, FAILURE_STATUS[result.reason].status);
    logEvent('info', 'contact_agreement_closed', { chat: hashChatId(chatId), agreementId: result.agreement.id, kind: result.agreement.kind });
    deps.sse.broadcast('contact_agreements_updated', { chatId, action: 'closed', agreementId: result.agreement.id });
    return c.json({ agreement: result.agreement });
  });
}
