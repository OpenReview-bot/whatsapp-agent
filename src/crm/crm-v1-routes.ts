import { authorizeExecution } from '../security/execution-authorization';
import type { Context, Hono } from 'hono';
import { normalizeIdempotencyKey } from '../domain/idempotency-receipts';
import { respondIdempotent, runIdempotent } from '../server/idempotency';
import type { ContactDossier } from '../domain/types';
import { looksLikeScopedApiKey } from './api-keys';
import { ApiKeyRateLimiter } from './api-rate-limit';
import {
  canonicalizePhoneDigits,
  normalizePhoneToChatId,
  phoneVariantChatIds,
  samePhoneIdentity,
} from './phone';
import type { ApiScope, ScopedApiKeyRecord } from './types';
import { validateInteractivePayload } from '../domain/interactive-message';
import { validatePollPayload } from '../domain/poll-message';
import {
  renderContactSummary, renderLocationSummary, validateContactCardPayload, validateLocationPayload,
} from '../domain/location-contact-message';
import {
  type CrmRoutesDeps,
  isRecord,
  parseStage,
  scopeReplayedContactOutcome,
  v1ContactView,
} from './crm-route-support';


/** The public scoped REST API (/api/v1/*), authenticated and rate limited per API key. */
export function registerCrmV1Routes(app: Hono, deps: CrmRoutesDeps): void {
  const { crmStore, memoryStore } = deps;
  // --- Public Scoped REST API (/api/v1/*) ---
  // #448 L2: every authenticated v1 call spends from its key's bucket.
  const v1RateLimiter = deps.v1RateLimiter ?? new ApiKeyRateLimiter();
  const authenticateV1 = (
    c: Context,
    requiredScope?: ApiScope,
  ): { ok: true; key: ScopedApiKeyRecord } | { ok: false; res: Response } => {
    const auth = c.req.header('authorization') ?? '';
    const match = /^Bearer\s+(.+)$/i.exec(auth);
    const token = match?.[1]?.trim();
    if (!token || !looksLikeScopedApiKey(token)) {
      return {
        ok: false,
        res: c.json({ error: { code: 'unauthorized', message: 'Valid scoped API key required' } }, 401),
      };
    }
    const key = crmStore.verifyApiKey(token);
    if (!key) {
      return {
        ok: false,
        res: c.json({ error: { code: 'unauthorized', message: 'Invalid or revoked API key' } }, 401),
      };
    }
    const budget = v1RateLimiter.take(key.id);
    if (!budget.ok) {
      c.header('Retry-After', String(budget.retryAfterSeconds));
      return {
        ok: false,
        res: c.json({ error: { code: 'rate_limited', message: 'Too many requests for this API key' } }, 429),
      };
    }
    // #205: the v1 surface asks the same execution gate as MCP.
    const decision = requiredScope
      ? authorizeExecution({ kind: 'api_key', keyId: key.id, scopes: key.scopes }, { surface: 'v1', scope: requiredScope })
      : { allowed: true as const };
    if (!decision.allowed) {
      return {
        ok: false,
        res: c.json({ error: { code: 'forbidden', message: decision.message } }, 403),
      };
    }
    return { ok: true, key };
  };

  app.get('/api/v1/me', (c) => {
    const auth = authenticateV1(c);
    if (!auth.ok) return auth.res;
    return c.json({ data: { key: auth.key } });
  });

  app.get('/api/v1/contacts', (c) => {
    const auth = authenticateV1(c, 'contacts:read');
    if (!auth.ok) return auth.res;
    const tag = c.req.query('tag')?.trim();
    const phoneQuery = c.req.query('phone')?.trim();
    let phoneDigits: string | null = null;
    if (phoneQuery) {
      phoneDigits = canonicalizePhoneDigits(phoneQuery);
      if (!phoneDigits) {
        return c.json({ error: { code: 'bad_request', message: 'Valid phone is required' } }, 400);
      }
    }
    const tagIds = tag ? new Set(crmStore.listChatIdsByTag(tag)) : null;
    const tagsMap = crmStore.listAllContactTagNames();
    const customFieldsMap = crmStore.listAllContactCustomFieldValues();
    const contacts = (phoneDigits ? memoryStore.listAllDossiers() : memoryStore.listDossiers())
      .filter((d) => !tagIds || tagIds.has(d.chatId))
      .filter((d) => !phoneDigits || samePhoneIdentity(`${phoneDigits}@s.whatsapp.net`, d.chatId) || (d.phone ? samePhoneIdentity(`${phoneDigits}@s.whatsapp.net`, d.phone) : false))
      .map((d) => v1ContactView(auth.key, d, tagsMap.get(d.chatId) ?? [], customFieldsMap.get(d.chatId) ?? {}));
    return c.json(phoneDigits ? { data: contacts, canonicalChatId: `${phoneDigits}@s.whatsapp.net` } : { data: contacts });
  });

  app.post('/api/v1/contacts', async (c) => {
    const auth = authenticateV1(c, 'contacts:write');
    if (!auth.ok) return auth.res;
    const body = await c.req.json().catch(() => null);
    const phoneOrJid = typeof body?.phone === 'string' ? body.phone : typeof body?.chatId === 'string' ? body.chatId : '';
    const normalized = normalizePhoneToChatId(phoneOrJid);
    if (!normalized) {
      return c.json({ error: { code: 'bad_request', message: 'Valid phone or chatId is required' } }, 400);
    }
    const keyInfo = normalizeIdempotencyKey(c.req.header('idempotency-key'));
    const outcome = await runIdempotent(deps.idempotency, {
      scope: `v1:${auth.key.id}:POST /api/v1/contacts`,
      key: keyInfo.key,
      invalidKey: keyInfo.invalid,
      identity: { chatId: normalized.chatId, body: isRecord(body) ? body : {} },
      chatId: normalized.chatId,
      route: 'POST /api/v1/contacts',
    }, async () => {
      const existing = memoryStore.getDossier(normalized.chatId);
      const variantMatch = phoneVariantChatIds(normalized.phone ?? normalized.chatId)
        .filter((variantChatId) => variantChatId !== normalized.chatId)
        .map((variantChatId) => memoryStore.getDossier(variantChatId))
        .find((dossier) => dossier);
      const phoneFieldMatch = memoryStore
        .listAllDossiers()
        .find((d) => d.chatId !== normalized.chatId && d.phone && samePhoneIdentity(normalized.chatId, d.phone));
      if (!existing) {
        if (variantMatch) {
          return {
            status: 200,
            body: {
              data: v1ContactView(auth.key, variantMatch, crmStore.getContactTags(variantMatch.chatId).map((t) => t.name), crmStore.listAllContactCustomFieldValues().get(variantMatch.chatId) ?? {}),
              possibleDuplicate: true,
              existingChatId: variantMatch.chatId,
            },
          };
        }
        if (phoneFieldMatch) {
          return {
            status: 200,
            body: {
              data: v1ContactView(auth.key, phoneFieldMatch, crmStore.getContactTags(phoneFieldMatch.chatId).map((t) => t.name), crmStore.listAllContactCustomFieldValues().get(phoneFieldMatch.chatId) ?? {}),
              possibleDuplicate: true,
              ambiguous: true,
              existingChatId: phoneFieldMatch.chatId,
            },
          };
        }
      }
      const coexistingVariant = variantMatch ?? phoneFieldMatch;
      if (existing && coexistingVariant) {
        return {
          status: 409,
          body: {
            error: {
              code: 'contact_identity_conflict',
              message: 'A legacy contact uses this number. Review the existing records before updating.',
              existingChatIds: [normalized.chatId, coexistingVariant.chatId],
            },
          },
        };
      }
      const stageCandidate = parseStage(isRecord(body) ? body.stage : undefined);
      const dossier: ContactDossier = {
        chatId: normalized.chatId,
        name: typeof body?.name === 'string' && body.name.trim() ? body.name.trim() : existing?.name ?? normalized.phone ?? normalized.chatId,
        phone: normalized.phone ?? existing?.phone,
        stage: stageCandidate ?? existing?.stage ?? 'lead',
        facts: existing?.facts ?? [],
        commitments: existing?.commitments ?? [],
        preferredTone: existing?.preferredTone,
        notes: typeof body?.notes === 'string' ? body.notes : existing?.notes,
        updatedAt: Date.now(),
      };
      memoryStore.saveDossier(dossier);
      if (Array.isArray(body?.tags)) {
        for (const t of body.tags) {
          if (typeof t === 'string' && t.trim()) crmStore.addTagToContact(normalized.chatId, t);
        }
      }
      return {
        status: 201,
        body: {
          data: v1ContactView(auth.key, dossier, crmStore.getContactTags(normalized.chatId).map((t) => t.name), crmStore.listAllContactCustomFieldValues().get(normalized.chatId) ?? {}),
        },
      };
    });
    return respondIdempotent(c, scopeReplayedContactOutcome(auth.key, outcome), 'v1');
  });

  app.get('/api/v1/conversations', (c) => {
    const auth = authenticateV1(c, 'conversations:read');
    if (!auth.ok) return auth.res;
    return c.json({ data: memoryStore.listChats() });
  });

  app.get('/api/v1/conversations/:chatId/messages', (c) => {
    const auth = authenticateV1(c, 'messages:read');
    if (!auth.ok) return auth.res;
    const chatId = decodeURIComponent(c.req.param('chatId'));
    const rawLimit = Number(c.req.query('limit') ?? 50);
    const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(1, Math.trunc(rawLimit)), 200) : 50;
    return c.json({ data: memoryStore.getMessages(chatId, limit) });
  });

  app.get('/api/v1/conversations/:chatId/polls/:pollMessageId', (c) => {
    const auth = authenticateV1(c, 'messages:read');
    if (!auth.ok) return auth.res;
    const chatId = decodeURIComponent(c.req.param('chatId'));
    const results = memoryStore.getPollStore().getResults(chatId, c.req.param('pollMessageId'));
    if (!results) return c.json({ error: { code: 'not_found', message: 'Poll not found' } }, 404);
    return c.json({ data: results });
  });

  app.post('/api/v1/messages', async (c) => {
    const auth = authenticateV1(c, 'messages:send');
    if (!auth.ok) return auth.res;
    if (!deps.getDelivery) {
      return c.json({ error: { code: 'unavailable', message: 'Outbound messaging is unavailable' } }, 503);
    }
    const body = await c.req.json().catch(() => null);
    const to = typeof body?.to === 'string' ? body.to : typeof body?.chatId === 'string' ? body.chatId : '';
    const text = typeof body?.text === 'string' ? body.text.trim() : '';
    const normalized = normalizePhoneToChatId(to);
    const idempotencyKey = c.req.header('idempotency-key')?.trim() || crypto.randomUUID();
    // #497: a native poll is an alternative to text, never both at once.
    // Group JIDs pass through (polls are a group surface); direct chats
    // normalize like every other v1 send.
    if (body?.poll !== undefined) {
      const pollChatId = to.endsWith('@g.us') ? to : normalized?.chatId;
      if (!pollChatId || text) {
        return c.json({ error: { code: 'bad_request', message: 'Send either text or poll, with a valid to/chatId' } }, 400);
      }
      const validated = validatePollPayload(body.poll);
      if (!validated.ok) {
        return c.json({
          error: {
            code: 'bad_request', message: 'Invalid poll payload',
            details: validated.errors.map((e) => `${e.field}: ${e.message}`)
          }
        }, 400);
      }
      try {
        const result = await deps.getDelivery().sendPoll({
          chatId: pollChatId,
          text: validated.value.question,
          poll: validated.value,
          sourceKind: 'mcp',
          sourceId: `api_v1:${idempotencyKey}`,
          sourceRevision: 1,
          actionKind: 'poll',
          policyRevision: 1,
        });
        void crmStore.dispatchWebhookEvent('message.sent', { chatId: pollChatId, text: validated.value.question, status: result.intent.state });
        return c.json({ data: result }, 200);
      } catch (error) {
        if (error instanceof Error && error.name === 'PollUnavailableError') {
          return c.json({ error: { code: 'unavailable', message: error.message } }, 503);
        }
        throw error;
      }
    }
    // #418: an interactive prompt is an alternative to text, never both at once.
    if (body?.interactive !== undefined) {
      if (!normalized || text) {
        return c.json({ error: { code: 'bad_request', message: 'Send either text or interactive, with a valid to/chatId' } }, 400);
      }
      const validated = validateInteractivePayload(body.interactive);
      if (!validated.ok) {
        return c.json({
          error: {
            code: 'bad_request', message: 'Invalid interactive payload',
            details: validated.errors.map((e) => `${e.field}: ${e.message}`)
          }
        }, 400);
      }
      const result = await deps.getDelivery().sendInteractive({
        chatId: normalized.chatId,
        text: validated.value.body,
        interactive: validated.value,
        sourceKind: 'mcp',
        sourceId: `api_v1:${idempotencyKey}`,
        sourceRevision: 1,
        actionKind: 'interactive',
        policyRevision: 1,
      });
      // #504: `message.sent` is emitted once by SendIntentService at acceptance.
      return c.json({ data: result }, 200);
    }
    // #498: a location or contact card is an alternative to text, never combined.
    if (body?.location !== undefined || body?.contact !== undefined) {
      if (!normalized || text || (body.location !== undefined && body.contact !== undefined)) {
        return c.json({ error: { code: 'bad_request', message: 'Send either text, location, or contact, with a valid to/chatId' } }, 400);
      }
      if (body.location !== undefined) {
        const validated = validateLocationPayload(body.location);
        if (!validated.ok) {
          return c.json({
            error: {
              code: 'bad_request', message: 'Invalid location payload',
              details: validated.errors.map((e) => `${e.field}: ${e.message}`)
            }
          }, 400);
        }
        const result = await deps.getDelivery().sendLocation({
          chatId: normalized.chatId,
          text: renderLocationSummary(validated.value),
          location: validated.value,
          sourceKind: 'mcp',
          sourceId: `api_v1:${idempotencyKey}`,
          sourceRevision: 1,
          actionKind: 'location',
          policyRevision: 1,
        });
        void crmStore.dispatchWebhookEvent('message.sent', { chatId: normalized.chatId, text: renderLocationSummary(validated.value), status: result.intent.state });
        return c.json({ data: result }, 200);
      }
      const validated = validateContactCardPayload(body.contact);
      if (!validated.ok) {
        return c.json({
          error: {
            code: 'bad_request', message: 'Invalid contact card payload',
            details: validated.errors.map((e) => `${e.field}: ${e.message}`)
          }
        }, 400);
      }
      const result = await deps.getDelivery().sendContact({
        chatId: normalized.chatId,
        text: renderContactSummary(validated.value),
        contact: validated.value,
        sourceKind: 'mcp',
        sourceId: `api_v1:${idempotencyKey}`,
        sourceRevision: 1,
        actionKind: 'contact',
        policyRevision: 1,
      });
      void crmStore.dispatchWebhookEvent('message.sent', { chatId: normalized.chatId, text: renderContactSummary(validated.value), status: result.intent.state });
      return c.json({ data: result }, 200);
    }
    if (!normalized || !text) {
      return c.json({ error: { code: 'bad_request', message: 'Valid to/chatId and text are required' } }, 400);
    }
    const delivery = deps.getDelivery();
    const keyInfo = normalizeIdempotencyKey(c.req.header('idempotency-key'));
    const outcome = await runIdempotent(deps.idempotency, {
      scope: `v1:${auth.key.id}:POST /api/v1/messages`,
      key: keyInfo.key,
      invalidKey: keyInfo.invalid,
      identity: { chatId: normalized.chatId, text },
      chatId: normalized.chatId,
      route: 'POST /api/v1/messages',
    }, async () => {
      // The SendLedger stays the second line of defense: its source id is
      // scoped to the API key too, so the same client key under two API
      // keys can no longer collide into one intent.
      const sourceId = keyInfo.key
        ? `api_v1:${auth.key.id}:${keyInfo.key}`
        : `api_v1:${crypto.randomUUID()}`;
      try {
        const result = await delivery.sendText({
          chatId: normalized.chatId,
          text,
          sourceKind: 'mcp',
          sourceId,
          sourceRevision: 1,
          actionKind: 'text',
          policyRevision: 1,
        });
        // #504: `message.sent` is emitted once by SendIntentService at acceptance.
        const variantHeld = phoneVariantChatIds(normalized.phone ?? normalized.chatId)
          .slice(1)
          .find((variantChatId) => memoryStore.getDossier(variantChatId) || memoryStore.getChat(variantChatId));
        return {
          status: 200,
          body: variantHeld ? { data: result, possibleDuplicateExistingChatId: variantHeld } : { data: result },
        };
      } catch (error) {
        if (error instanceof Error && error.name === 'SendIntentConflictError') {
          return {
            status: 409,
            body: { error: { code: 'idempotency_conflict', message: 'Idempotency-Key was already used with a different request' } },
            store: false,
          };
        }
        throw error;
      }
    });
    return respondIdempotent(c, outcome, 'v1');
  });
}
