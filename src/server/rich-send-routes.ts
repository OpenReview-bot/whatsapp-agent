/**
 * Owner rich-message send routes, moved out of api.ts (#270) with no behavior change: Meta
 * interactive prompts, native polls (#497), and location pins and contact cards (#498), each through
 * the send ledger with an Idempotency-Key.
 */
import { createHash } from 'node:crypto';
import type { Context, Hono } from 'hono';
import { normalizeIdempotencyKey } from '../domain/idempotency-receipts';
import { validateInteractivePayload } from '../domain/interactive-message';
import {
  renderContactSummary, renderLocationSummary, validateContactCardPayload, validateLocationPayload,
} from '../domain/location-contact-message';
import { validatePollPayload } from '../domain/poll-message';
import { PollUnavailableError, type SendIntentService } from '../domain/send-intent-service';
import { isRecord } from '../domain/sqlite-values';
import type { ApiDependencies } from './api';
import type { DashboardAuth } from './dashboard-auth';
import { respondIdempotent, runIdempotent } from './idempotency';

export type RichSendRouteDeps = Pick<ApiDependencies, 'whatsappClient'>;

export interface RichSendRouteContext {
  isVerifiedDashboardOwner: DashboardAuth;
  idempotency: ReturnType<ApiDependencies['memoryStore']['getIdempotencyReceipts']>;
  /** The owner's idempotency scope: one key space per browser session. */
  ownerScope: (c: Context) => string;
  /** The send-intent service, built on first use. */
  getDelivery: () => SendIntentService;
  /** The send-intent service if one exists yet, without building it. */
  currentDelivery: () => SendIntentService | undefined;
  /** The service when Meta interactive prompts can be sent, otherwise undefined. */
  interactiveDelivery: () => SendIntentService | undefined;
  /** The service when native polls can be sent, otherwise undefined. */
  pollDelivery: () => SendIntentService | undefined;
  /** Expires held drafts once a human send for the chat is accepted. */
  supersedeHeldDraftsAfterHumanSend: (chatId: string, state: string, createdAt: number) => void;
}

export function registerRichSendRoutes(app: Hono, deps: RichSendRouteDeps, context: RichSendRouteContext): void {
  const {
    isVerifiedDashboardOwner, idempotency, ownerScope, getDelivery, currentDelivery,
    interactiveDelivery, pollDelivery, supersedeHeldDraftsAfterHumanSend,
  } = context;
  app.post('/api/chats/:chatId/interactive', async (c) => {
    if (!isVerifiedDashboardOwner(c)) return c.json({ error: 'Owner authentication required' }, 403);
    const service = interactiveDelivery();
    if (!service) return c.json({ error: 'Meta interactive delivery unavailable' }, 503);
    const chatId = c.req.param('chatId');
    if (!/^\d{5,20}@s\.whatsapp\.net$/.test(chatId)) return c.json({ error: 'A direct phone chat is required' }, 400);
    const body: unknown = await c.req.json().catch(() => null);
    if (!isRecord(body) || Object.keys(body).some((key) => key !== 'payload')) {
      return c.json({ error: 'Only an interactive payload is accepted' }, 400);
    }
    const validated = validateInteractivePayload(body.payload);
    if (!validated.ok) return c.json({ error: 'Invalid interactive payload', fields: validated.errors }, 400);
    const keyInfo = normalizeIdempotencyKey(c.req.header('Idempotency-Key'));
    if (!keyInfo.key || keyInfo.invalid) return c.json({ error: 'A valid Idempotency-Key is required' }, 400);
    const scope = `dashboard:${ownerScope(c)}:POST /api/chats/:chatId/interactive`;
    const sourceId = 'interactive:' + createHash('sha256').update(JSON.stringify([scope, keyInfo.key])).digest('hex');
    const outcome = await runIdempotent(idempotency, {
      scope, key: keyInfo.key, invalidKey: keyInfo.invalid, identity: { chatId, payload: validated.value },
      chatId, route: 'POST /api/chats/:chatId/interactive'
    }, async () => {
      try {
        const { intent, message } = await service.sendOwnerInteractive({ chatId, sourceId, payload: validated.value });
        const success = ['accepted', 'delivered', 'read'].includes(intent.state);
        supersedeHeldDraftsAfterHumanSend(chatId, intent.state, intent.createdAt);
        return {
          status: success ? 200 : intent.state === 'failed' ? 409 : 202,
          body: { success, state: intent.state, intentId: intent.id, message,
            needsReconciliation: intent.state === 'uncertain' }
        };
      } catch (error) {
        if (error instanceof Error && error.name === 'SendIntentConflictError') {
          return { status: 409, body: { error: 'Idempotency conflict', code: 'idempotency_conflict' }, store: false };
        }
        if (error instanceof Error && error.name === 'RecipientBindingChangedError') {
          return { status: 409, body: { error: 'Current recipient identity is unavailable' }, store: false };
        }
        return { status: 500, body: { error: 'Unable to send interactive prompt' } };
      }
    });
    return respondIdempotent(c, outcome, 'dashboard');
  });

  // #497: native polls. Direct chats and groups are both poll venues
  // (unlike Meta interactive prompts, which are direct-only).
  app.post('/api/chats/:chatId/poll', async (c) => {
    if (!isVerifiedDashboardOwner(c)) return c.json({ error: 'Owner authentication required' }, 403);
    const service = pollDelivery();
    if (!service) return c.json({ error: 'Native polls require the Baileys transport; Meta Cloud API has no poll message type', code: 'poll_transport_unavailable' }, 503);
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    if (!/^\d{5,20}@s\.whatsapp\.net$/.test(chatId) && !/^[0-9A-Za-z._:-]+@g\.us$/.test(chatId)) {
      return c.json({ error: 'A direct phone or group chat is required' }, 400);
    }
    const body: unknown = await c.req.json().catch(() => null);
    if (!isRecord(body) || Object.keys(body).some((key) => key !== 'payload')) {
      return c.json({ error: 'Only a poll payload is accepted' }, 400);
    }
    const validated = validatePollPayload(body.payload);
    if (!validated.ok) return c.json({ error: 'Invalid poll payload', fields: validated.errors }, 400);
    const keyInfo = normalizeIdempotencyKey(c.req.header('Idempotency-Key'));
    if (!keyInfo.key || keyInfo.invalid) return c.json({ error: 'A valid Idempotency-Key is required' }, 400);
    const scope = `dashboard:${ownerScope(c)}:POST /api/chats/:chatId/poll`;
    const sourceId = 'poll:' + createHash('sha256').update(JSON.stringify([scope, keyInfo.key])).digest('hex');
    const outcome = await runIdempotent(idempotency, {
      scope, key: keyInfo.key, invalidKey: keyInfo.invalid, identity: { chatId, payload: validated.value },
      chatId, route: 'POST /api/chats/:chatId/poll'
    }, async () => {
      try {
        const { intent, message } = await service.sendOwnerPoll({ chatId, sourceId, payload: validated.value });
        const success = ['accepted', 'delivered', 'read'].includes(intent.state);
        supersedeHeldDraftsAfterHumanSend(chatId, intent.state, intent.createdAt);
        return {
          status: success ? 200 : intent.state === 'failed' ? 409 : 202,
          body: { success, state: intent.state, intentId: intent.id, message, pollMessageId: intent.nativeMessageId,
            needsReconciliation: intent.state === 'uncertain' }
        };
      } catch (error) {
        if (error instanceof PollUnavailableError) {
          return { status: 503, body: { error: error.message, code: 'poll_transport_unavailable' }, store: false };
        }
        if (error instanceof Error && error.name === 'SendIntentConflictError') {
          return { status: 409, body: { error: 'Idempotency conflict', code: 'idempotency_conflict' }, store: false };
        }
        return { status: 500, body: { error: 'Unable to send poll' } };
      }
    });
    return respondIdempotent(c, outcome, 'dashboard');
  });

  // #498: owner-sent location pin through the send ledger. Both transports
  // send natively; Meta's 24-hour window is enforced inside its transport.
  app.post('/api/chats/:chatId/location', async (c) => {
    if (!isVerifiedDashboardOwner(c)) return c.json({ error: 'Owner authentication required' }, 403);
    if (!currentDelivery()?.locationContactAvailable) return c.json({ error: 'Location delivery unavailable' }, 503);
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    const body: unknown = await c.req.json().catch(() => null);
    if (!isRecord(body) || Object.keys(body).some((key) => key !== 'location' && key !== 'replyToMessageId')) {
      return c.json({ error: 'Only a location payload is accepted' }, 400);
    }
    const validated = validateLocationPayload(body.location);
    if (!validated.ok) return c.json({ error: 'Invalid location payload', fields: validated.errors }, 400);
    const replyToMessageId = typeof body.replyToMessageId === 'string' ? body.replyToMessageId : undefined;
    const keyInfo = normalizeIdempotencyKey(c.req.header('Idempotency-Key'));
    if (!keyInfo.key || keyInfo.invalid) return c.json({ error: 'A valid Idempotency-Key is required' }, 400);
    const scope = `dashboard:${ownerScope(c)}:POST /api/chats/:chatId/location`;
    const sourceId = 'location:' + createHash('sha256').update(JSON.stringify([scope, keyInfo.key])).digest('hex');
    const outcome = await runIdempotent(idempotency, {
      scope, key: keyInfo.key, invalidKey: keyInfo.invalid, identity: { chatId, location: validated.value, replyToMessageId },
      chatId, route: 'POST /api/chats/:chatId/location'
    }, async () => {
      try {
        const result = await getDelivery().sendLocation({
          sourceKind: 'ui', sourceId, sourceRevision: 1, actionKind: 'location',
          chatId, text: renderLocationSummary(validated.value), location: validated.value,
          replyToMessageId, policyRevision: 1,
        });
        const success = ['accepted', 'delivered', 'read'].includes(result.intent.state);
        supersedeHeldDraftsAfterHumanSend(chatId, result.intent.state, result.intent.createdAt);
        return {
          status: success ? 200 : result.intent.state === 'failed' ? 409 : 202,
          body: { success, state: result.intent.state, intentId: result.intent.id, message: result.message,
            needsReconciliation: result.intent.state === 'uncertain' }
        };
      } catch (error) {
        if (error instanceof Error && error.name === 'SendIntentConflictError') {
          return { status: 409, body: { error: 'Idempotency conflict', code: 'idempotency_conflict' }, store: false };
        }
        if (error instanceof Error && error.name === 'RecipientBindingChangedError') {
          return { status: 409, body: { error: 'Current recipient identity is unavailable' }, store: false };
        }
        return { status: 500, body: { error: 'Unable to send location' } };
      }
    });
    return respondIdempotent(c, outcome, 'dashboard');
  });

  // #498: owner-sent contact card. Only the fields in the payload reach the
  // card; phones normalize through the canonical phone machinery (#414).
  app.post('/api/chats/:chatId/contact', async (c) => {
    if (!isVerifiedDashboardOwner(c)) return c.json({ error: 'Owner authentication required' }, 403);
    if (!currentDelivery()?.locationContactAvailable) return c.json({ error: 'Contact card delivery unavailable' }, 503);
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    const body: unknown = await c.req.json().catch(() => null);
    if (!isRecord(body) || Object.keys(body).some((key) => key !== 'contact' && key !== 'replyToMessageId')) {
      return c.json({ error: 'Only a contact card payload is accepted' }, 400);
    }
    const validated = validateContactCardPayload(body.contact);
    if (!validated.ok) return c.json({ error: 'Invalid contact card payload', fields: validated.errors }, 400);
    const replyToMessageId = typeof body.replyToMessageId === 'string' ? body.replyToMessageId : undefined;
    const keyInfo = normalizeIdempotencyKey(c.req.header('Idempotency-Key'));
    if (!keyInfo.key || keyInfo.invalid) return c.json({ error: 'A valid Idempotency-Key is required' }, 400);
    const scope = `dashboard:${ownerScope(c)}:POST /api/chats/:chatId/contact`;
    const sourceId = 'contact:' + createHash('sha256').update(JSON.stringify([scope, keyInfo.key])).digest('hex');
    const outcome = await runIdempotent(idempotency, {
      scope, key: keyInfo.key, invalidKey: keyInfo.invalid, identity: { chatId, contact: validated.value, replyToMessageId },
      chatId, route: 'POST /api/chats/:chatId/contact'
    }, async () => {
      try {
        const result = await getDelivery().sendContact({
          sourceKind: 'ui', sourceId, sourceRevision: 1, actionKind: 'contact',
          chatId, text: renderContactSummary(validated.value), contact: validated.value,
          replyToMessageId, policyRevision: 1,
        });
        const success = ['accepted', 'delivered', 'read'].includes(result.intent.state);
        supersedeHeldDraftsAfterHumanSend(chatId, result.intent.state, result.intent.createdAt);
        return {
          status: success ? 200 : result.intent.state === 'failed' ? 409 : 202,
          body: { success, state: result.intent.state, intentId: result.intent.id, message: result.message,
            needsReconciliation: result.intent.state === 'uncertain' }
        };
      } catch (error) {
        if (error instanceof Error && error.name === 'SendIntentConflictError') {
          return { status: 409, body: { error: 'Idempotency conflict', code: 'idempotency_conflict' }, store: false };
        }
        if (error instanceof Error && error.name === 'RecipientBindingChangedError') {
          return { status: 409, body: { error: 'Current recipient identity is unavailable' }, store: false };
        }
        return { status: 500, body: { error: 'Unable to send contact card' } };
      }
    });
    return respondIdempotent(c, outcome, 'dashboard');
  });
}
