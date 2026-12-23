/**
 * Owner shareable-source routes (#622), moved out of api.ts (#270) with no behavior change: reading
 * the configured locations and contact cards, the share audit, materializing a card from a CRM
 * contact, and sending a configured source by id.
 */
import { createHash } from 'node:crypto';
import type { Context, Hono } from 'hono';
import { normalizeIdempotencyKey } from '../domain/idempotency-receipts';
import { renderContactSummary, renderLocationSummary } from '../domain/location-contact-message';
import type { SendIntentService } from '../domain/send-intent-service';
import {
  materializeShareableCard, parseShareSelection, resolveSharePayload, shareSourceMetadata,
  SHAREABLE_CARD_FIELDS, type ShareableCardField,
} from '../domain/shareable-sources';
import { isRecord } from '../domain/sqlite-values';
import type { ApiDependencies } from './api';
import type { DashboardAuth } from './dashboard-auth';
import { respondIdempotent, runIdempotent } from './idempotency';

export type ShareableSourceRouteDeps = Pick<ApiDependencies, 'moderatorAgent' | 'memoryStore' | 'whatsappClient'>;

export interface ShareableSourceRouteContext {
  isVerifiedDashboardOwner: DashboardAuth;
  idempotency: ReturnType<ApiDependencies['memoryStore']['getIdempotencyReceipts']>;
  /** The owner's idempotency scope: one key space per browser session. */
  ownerScope: (c: Context) => string;
  /** The send-intent service, built on first use. */
  getDelivery: () => SendIntentService;
  /** The send-intent service if one exists yet, without building it. */
  currentDelivery: () => SendIntentService | undefined;
  /** Expires held drafts once a human send for the chat is accepted. */
  supersedeHeldDraftsAfterHumanSend: (chatId: string, state: string, createdAt: number) => void;
}

export function registerShareableSourceRoutes(app: Hono, deps: ShareableSourceRouteDeps, context: ShareableSourceRouteContext): void {
  const { isVerifiedDashboardOwner, idempotency, ownerScope, getDelivery, currentDelivery, supersedeHeldDraftsAfterHumanSend } = context;
  // #622: owner-configured shareable sources. Settings (PUT /api/persona)
  // own the CRUD; these routes read them, materialize cards from CRM
  // contacts, send by id, and expose the send audit.
  app.get('/api/shareable-sources', (c) => {
    if (!isVerifiedDashboardOwner(c)) return c.json({ error: 'Owner authentication required' }, 403);
    const persona = deps.moderatorAgent.getPersona();
    return c.json({
      businessLocations: persona.businessLocations ?? [],
      shareableContactCards: persona.shareableContactCards ?? [],
      sources: shareSourceMetadata(persona),
    });
  });

  app.get('/api/shareable-sources/audit', (c) => {
    if (!isVerifiedDashboardOwner(c)) return c.json({ error: 'Owner authentication required' }, 403);
    return c.json({ sends: deps.memoryStore.getSendLedger().listShareSends(50) });
  });

  app.post('/api/shareable-sources/cards/from-contact', async (c) => {
    if (!isVerifiedDashboardOwner(c)) return c.json({ error: 'Owner authentication required' }, 403);
    const body: unknown = await c.req.json().catch(() => null);
    if (!isRecord(body) || Object.keys(body).some((key) => !['contactId', 'fields', 'extras'].includes(key))) {
      return c.json({ error: 'Only contactId, fields and extras are accepted' }, 400);
    }
    if (typeof body.contactId !== 'string' || !body.contactId.trim()) {
      return c.json({ error: 'contactId is required' }, 400);
    }
    let contactId = body.contactId;
    if (deps.whatsappClient?.canonicalizeJid) contactId = await deps.whatsappClient.canonicalizeJid(contactId);
    const fields = Array.isArray(body.fields)
      ? body.fields.filter((field): field is ShareableCardField => SHAREABLE_CARD_FIELDS.some((known) => known === field))
      : [];
    if (fields.length === 0) return c.json({ error: 'Select at least one shareable field' }, 400);
    const chat = deps.memoryStore.getChat(contactId);
    if (!chat) return c.json({ error: 'Contact not found' }, 404);
    const extras = isRecord(body.extras) ? body.extras : {};
    const materialized = materializeShareableCard(
      { name: chat.name, phoneNumber: chat.phoneNumber },
      fields,
      {
        organization: typeof extras.organization === 'string' ? extras.organization : undefined,
        title: typeof extras.title === 'string' ? extras.title : undefined,
        email: typeof extras.email === 'string' ? extras.email : undefined,
        url: typeof extras.url === 'string' ? extras.url : undefined,
      },
    );
    if (!materialized.ok) return c.json({ error: 'Contact cannot become a shareable card', fields: materialized.errors }, 400);
    return c.json({ card: materialized.value, sourceContactId: contactId, sharedFields: fields });
  });

  app.post('/api/shareable-sources/send', async (c) => {
    if (!isVerifiedDashboardOwner(c)) return c.json({ error: 'Owner authentication required' }, 403);
    if (!currentDelivery()?.locationContactAvailable) return c.json({ error: 'Location/contact delivery unavailable' }, 503);
    const body: unknown = await c.req.json().catch(() => null);
    if (!isRecord(body) || Object.keys(body).some((key) => !['chatId', 'kind', 'sourceId', 'replyToMessageId'].includes(key))) {
      return c.json({ error: 'Only chatId, kind, sourceId and replyToMessageId are accepted' }, 400);
    }
    const selection = parseShareSelection({ kind: body.kind, sourceId: body.sourceId });
    if (!selection || typeof body.chatId !== 'string' || !body.chatId.trim()) {
      return c.json({ error: 'A configured source id and chatId are required' }, 400);
    }
    const payload = resolveSharePayload(deps.moderatorAgent.getPersona(), selection);
    if (!payload) return c.json({ error: 'Share source not configured', code: 'share_source_not_configured' }, 404);
    let chatId = body.chatId;
    if (deps.whatsappClient?.canonicalizeJid) chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    const replyToMessageId = typeof body.replyToMessageId === 'string' ? body.replyToMessageId : undefined;
    const keyInfo = normalizeIdempotencyKey(c.req.header('Idempotency-Key'));
    if (!keyInfo.key || keyInfo.invalid) return c.json({ error: 'A valid Idempotency-Key is required' }, 400);
    const scope = `dashboard:${ownerScope(c)}:POST /api/shareable-sources/send`;
    const sourceId = `${chatId}:ui:share:${selection.sourceId}:` + createHash('sha256').update(JSON.stringify([scope, keyInfo.key])).digest('hex');
    const outcome = await runIdempotent(idempotency, {
      scope, key: keyInfo.key, invalidKey: keyInfo.invalid,
      identity: { chatId, selection, replyToMessageId },
      chatId, route: 'POST /api/shareable-sources/send'
    }, async () => {
      try {
        const result = 'location' in payload
          ? await getDelivery().sendLocation({
            sourceKind: 'ui', sourceId, sourceRevision: 1, actionKind: 'location',
            chatId, text: renderLocationSummary(payload.location), location: payload.location,
            replyToMessageId, policyRevision: 1,
          })
          : await getDelivery().sendContact({
            sourceKind: 'ui', sourceId, sourceRevision: 1, actionKind: 'contact',
            chatId, text: renderContactSummary(payload.contact), contact: payload.contact,
            replyToMessageId, policyRevision: 1,
          });
        const success = ['accepted', 'delivered', 'read'].includes(result.intent.state);
        supersedeHeldDraftsAfterHumanSend(chatId, result.intent.state, result.intent.createdAt);
        return {
          status: success ? 200 : result.intent.state === 'failed' ? 409 : 202,
          body: { success, state: result.intent.state, intentId: result.intent.id, message: result.message,
            sourceId: selection.sourceId, needsReconciliation: result.intent.state === 'uncertain' }
        };
      } catch (error) {
        if (error instanceof Error && error.name === 'SendIntentConflictError') {
          return { status: 409, body: { error: 'Idempotency conflict', code: 'idempotency_conflict' }, store: false };
        }
        if (error instanceof Error && error.name === 'RecipientBindingChangedError') {
          return { status: 409, body: { error: 'Current recipient identity is unavailable' }, store: false };
        }
        return { status: 500, body: { error: 'Unable to send shareable source' } };
      }
    });
    return respondIdempotent(c, outcome, 'dashboard');
  });
}
