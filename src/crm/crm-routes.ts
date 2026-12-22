import { authorizeExecution } from '../security/execution-authorization';
import { MediaTooLargeError, readRequestBodyTextWithCap } from '../agent/media-bounds';
import type { Context, Hono } from 'hono';
import { normalizeIdempotencyKey, type IdempotencyReceiptStore } from '../domain/idempotency-receipts';
import type { MemoryStore } from '../domain/memory-store';
import { respondIdempotent, runIdempotent, type IdempotentOutcome } from '../server/idempotency';
import type { ContactDossier, ContactStage } from '../domain/types';
import type { SendIntentService } from '../domain/send-intent-service';
import type { SSEBroadcaster } from '../server/sse';
import { hasApiScope, looksLikeScopedApiKey, normalizeApiScopes } from './api-keys';
import { ApiKeyRateLimiter } from './api-rate-limit';
import { evaluateAutomations, interpolateTemplate } from './automation-engine';
import type { CrmStore } from './crm-store';
import { exportContactsToCsv, parseContactsCsv } from './csv';
import { applyPhoneBackfill } from './contact-backfill';
import { agentVisibleOrigin } from '../attribution/agent-origin';
import type { AttributionStore } from '../attribution/store';
import { applyContactMerge, ContactMergeError, findDuplicateGroups, planContactMerge } from './contact-merge';
import { canonicalizePhoneDigits, normalizePhoneToChatId, phoneSearchMatches, phoneVariantChatIds, samePhoneIdentity } from './phone';
import type { ApiScope, AutomationAction, AutomationTrigger, ScopedApiKeyRecord } from './types';
import { validateInteractivePayload } from '../domain/interactive-message';
import { validatePollPayload } from '../domain/poll-message';
import {
  renderContactSummary, renderLocationSummary, validateContactCardPayload, validateLocationPayload,
} from '../domain/location-contact-message';
import { checkWebhookUrlDeliverable, normalizeWebhookEvents } from './webhook-dispatcher';
import { catalogSampleData, isCatalogEvent, publicEventCatalog } from '../domain/event-catalog';
import {
  contactRetrievalDepsFromMemoryStore,
  createContactRetrieval,
  type ContactRetrievalDirectory,
} from './contact-retrieval';
import type { WhatsAppVerificationService } from '../domain/whatsapp-verification';

const MAX_CONTACT_IMPORT_BYTES = 4 * 1024 * 1024;

const VALID_STAGES: readonly ContactStage[] = [
  'lead',
  'qualified',
  'negotiation',
  'customer',
  'vip',
  'archived',
];

export function parseStage(value: unknown): ContactStage | undefined {
  return VALID_STAGES.find((s) => s === value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isValidTrigger(trigger: unknown): trigger is AutomationTrigger {
  if (!isRecord(trigger) || typeof trigger.type !== 'string') return false;
  switch (trigger.type) {
    case 'keyword_contains':
    case 'keyword_exact':
      return Array.isArray(trigger.keywords) && trigger.keywords.some((k) => typeof k === 'string' && k.trim().length > 0);
    case 'regex':
      return typeof trigger.pattern === 'string' && trigger.pattern.trim().length > 0 && trigger.pattern.length <= 128;
    case 'new_contact':
      return true;
    case 'stage_changed':
      return trigger.toStage === undefined || parseStage(trigger.toStage) !== undefined;
    case 'interactive_selection':
      return trigger.selectionIds === undefined ||
        (Array.isArray(trigger.selectionIds) && trigger.selectionIds.length <= 32 &&
          trigger.selectionIds.every((id) => typeof id === 'string' && id.trim().length > 0 && id.length <= 256));
    case 'poll_vote':
      return isValidOptionIndexes(trigger.optionIndexes) &&
        (trigger.minVotes === undefined ||
          (typeof trigger.minVotes === 'number' && Number.isSafeInteger(trigger.minVotes) &&
            trigger.minVotes >= 1 && trigger.minVotes <= 100_000));
    case 'poll_closed':
      return isValidOptionIndexes(trigger.optionIndexes);
    default:
      return false;
  }
}

function isValidOptionIndexes(value: unknown): boolean {
  return value === undefined ||
    (Array.isArray(value) && value.length <= 12 &&
      value.every((index) => typeof index === 'number' && Number.isSafeInteger(index) && index >= 0 && index <= 11));
}

/** #418: stored interactive actions carry the normalized payload, never the raw request shape. */
export function normalizeAutomationActions(actions: AutomationAction[]): AutomationAction[] {
  return actions.map((action) => {
    if (action.type === 'send_interactive') {
      const validated = validateInteractivePayload(action.interactive);
      return validated.ok ? { type: 'send_interactive', interactive: validated.value } : action;
    }
    if (action.type === 'send_poll') {
      const validated = validatePollPayload(action.poll);
      return validated.ok ? { type: 'send_poll', poll: validated.value } : action;
    }
    // #498: stored location/contact actions carry the normalized payload
    // (phones canonicalized) so execution never re-derives identity.
    if (action.type === 'send_location') {
      const validated = validateLocationPayload(action.location);
      return validated.ok ? { type: 'send_location', location: validated.value } : action;
    }
    if (action.type === 'send_contact') {
      const validated = validateContactCardPayload(action.contact);
      return validated.ok ? { type: 'send_contact', contact: validated.value } : action;
    }
    return action;
  });
}

export function isValidAction(action: unknown): action is AutomationAction {
  if (!isRecord(action) || typeof action.type !== 'string') return false;
  switch (action.type) {
    case 'send_text':
      return typeof action.text === 'string' && action.text.trim().length > 0;
    case 'send_quick_reply':
      return typeof action.quickReplyId === 'string' && action.quickReplyId.trim().length > 0;
    case 'send_interactive':
      return validateInteractivePayload(action.interactive).ok;
    case 'send_poll':
      return validatePollPayload(action.poll).ok;
    case 'send_location':
      return validateLocationPayload(action.location).ok;
    case 'send_contact':
      return validateContactCardPayload(action.contact).ok;
    case 'add_tag':
      return typeof action.tagName === 'string' && action.tagName.trim().length > 0;
    case 'set_stage':
      return parseStage(action.stage) !== undefined;
    case 'set_agent_mode':
      return action.mode === 'autopilot' || action.mode === 'copilot' || action.mode === 'human';
    case 'fire_webhook':
      return typeof action.event === 'string' && action.event.trim().length > 0;
    default:
      return false;
  }
}

import { LabelSourceUnavailableError, type LabelSource } from './label-reconcile';
import type { LabelSyncDirection, LabelSyncService } from './label-sync-service';
import { TagRenameError } from './crm-store';

/** #448 L2: identity + tags for `contacts:read`; the dossier only with `contacts:read:dossier`. */
function v1ContactView(key: ScopedApiKeyRecord, dossier: ContactDossier, tags: string[]): Record<string, unknown> {
  if (hasApiScope(key.scopes, 'contacts:read:dossier')) return { ...dossier, tags };
  return {
    chatId: dossier.chatId, name: dossier.name,
    ...(dossier.phone ? { phone: dossier.phone } : {}),
    ...(dossier.stage ? { stage: dossier.stage } : {}),
    updatedAt: dossier.updatedAt, tags,
  };
}

const V1_CONTACT_IDENTITY_FIELDS = ['chatId', 'name', 'phone', 'stage', 'updatedAt', 'tags'] as const;

/**
 * #448 L2: a replayed write returns the body stored when it first ran, which
 * may predate the dossier scope split. Narrow its `data` to the identity view
 * when the replaying key lacks `contacts:read:dossier`.
 */
export function scopeReplayedContactOutcome(key: ScopedApiKeyRecord, outcome: IdempotentOutcome): IdempotentOutcome {
  if (outcome.kind !== 'replayed' || hasApiScope(key.scopes, 'contacts:read:dossier')) return outcome;
  let parsed: unknown;
  try {
    parsed = JSON.parse(outcome.bodyText);
  } catch {
    return outcome;
  }
  if (!isRecord(parsed) || !isRecord(parsed.data)) return outcome;
  const data = parsed.data;
  const narrowed = Object.fromEntries(V1_CONTACT_IDENTITY_FIELDS.filter((field) => field in data).map((field) => [field, data[field]]));
  return { ...outcome, bodyText: JSON.stringify({ ...parsed, data: narrowed }) };
}

export interface CrmRoutesDeps {
  /** #448 L2: test seam for the per-key v1 token bucket. */
  v1RateLimiter?: ApiKeyRateLimiter;
  crmStore: CrmStore;
  memoryStore: MemoryStore;
  sse?: SSEBroadcaster;
  getDelivery?: () => SendIntentService;
  /** #454: receipt store every write below reserves through when a key is sent. */
  idempotency: IdempotencyReceiptStore;
  /** Owner-session segment of the dashboard receipt scope (session epoch or 'owner'). */
  ownerScope: (c: Context) => string;
  /** #502: where WhatsApp labels come from. Absent in a runtime with no label reader yet. */
  labelSource?: LabelSource;
  /** #458 slice 3: stage-transition producer for the flywheel. Best-effort. */
  onStageTransition?: (input: { chatId: string; fromStage?: string; toStage: string; source: string; at: number }) => void;
  /** #582: verified identity components for contact retrieval; meta-cloud runtimes only. */
  contactDirectory?: ContactRetrievalDirectory;
  brandId?: string;
  canonicalizeJid?: (jid: string) => Promise<string> | string;
  /** #493: onWhatsApp verification for import preflight + number-change invalidation. */
  verification?: WhatsAppVerificationService;
  /**
   * #502: the two-way label/tag sync. Absent on transports with no label
   * surface (Meta Cloud): the label routes then answer honestly unsupported
   * instead of pretending a sync ran.
   */
  labelSync?: LabelSyncService;
  /** #463: ad-attribution carry across identity merges, when the runtime captures it. */
  attribution?: { brandId: string; store: AttributionStore };
}

function mergeErrorResponse(c: Context, err: unknown) {
  if (err instanceof ContactMergeError) {
    const status = err.code === 'not_found' ? 404 : err.code === 'ambiguous' ? 409 : 400;
    return c.json({ error: err.message, code: err.code }, status);
  }
  return c.json({ error: err instanceof Error ? err.message : 'Contact merge failed' }, 400);
}

const credentialAlreadyIssued = {
  status: 409,
  body: { code: 'idempotency_credential_already_issued', error: 'The credential was issued once and cannot be replayed' },
};

/** Stores whose alert sinks already carry the SSE broadcast (#453). */
const alertSseWired = new WeakSet<CrmStore>();

export function registerCrmRoutes(app: Hono, deps: CrmRoutesDeps): void {
  const { crmStore, memoryStore } = deps;
  const retrieval = () => createContactRetrieval(contactRetrievalDepsFromMemoryStore(memoryStore, {
    directory: deps.contactDirectory,
    brandId: deps.brandId,
    canonicalizeJid: deps.canonicalizeJid,
  }));
  // #492: SSE parity for catalog emissions when this surface owns the stream.
  if (deps.sse && !crmStore.onCatalogEvent) {
    const sse = deps.sse;
    crmStore.onCatalogEvent = (envelope) => sse.broadcast(envelope.event, envelope);
  }

  // #453: webhook operator alerts reach the owner live over SSE, mirroring
  // transport_alert. Compose onto any sink the runtime already set (the
  // log sink) instead of replacing it — once per store, so a second
  // registration cannot double-broadcast. Payloads carry the alert and
  // the counts; endpoint URLs and secrets never ride the stream.
  if (deps.sse && !alertSseWired.has(crmStore)) {
    alertSseWired.add(crmStore);
    const sse = deps.sse;
    const priorAlert = crmStore.onWebhookAlert;
    crmStore.onWebhookAlert = (alert) => {
      priorAlert?.(alert);
      sse.broadcast('crm_webhook_alert', { alert, summary: crmStore.webhookAlertSummary() });
    };
    const priorResolved = crmStore.onWebhookAlertResolved;
    crmStore.onWebhookAlertResolved = (alert) => {
      priorResolved?.(alert);
      sse.broadcast('crm_webhook_alert_resolved', { alert, summary: crmStore.webhookAlertSummary() });
    };
    const priorAcknowledged = crmStore.onWebhookAlertAcknowledged;
    crmStore.onWebhookAlertAcknowledged = (alert) => {
      priorAcknowledged?.(alert);
      sse.broadcast('crm_webhook_alert', { alert, summary: crmStore.webhookAlertSummary() });
    };
  }

  // #502: reconcile WhatsApp labels into CRM tags. Owner-triggered rather than automatic,
  // because it writes tags; a dry run reports what it would do and writes nothing.
  // #502: two-way label/tag sync. Reconcile is owner-triggered here (the
  // service also runs it on connect and periodically); a dry run reports
  // what both directions would do and writes nothing. Conflicts ride along
  // in the response and the status endpoint so the owner sees every
  // divergence the policy refused to guess at.
  app.get('/api/crm/labels/status', (c) => {
    if (!deps.labelSync) {
      return c.json({
        supported: false,
        transport: 'meta-cloud',
        hydrated: false,
        labels: [],
        unlinkedTags: crmStore.listTags().length,
        recentConflicts: [],
        reason: 'Meta Cloud API exposes no WhatsApp label endpoints; CRM tags stay local to the CRM',
      });
    }
    return c.json(deps.labelSync.status());
  });

  app.post('/api/crm/labels/reconcile', async (c) => {
    if (!deps.labelSync) {
      return c.json({
        supported: false,
        error: 'WhatsApp labels are not supported by this transport; CRM tags stay local to the CRM',
      }, 503);
    }
    const raw: unknown = await c.req.json().catch(() => ({}));
    const dryRun = isRecord(raw) && raw.dryRun === true;
    const rawDirection = isRecord(raw) ? raw.direction : undefined;
    const direction: LabelSyncDirection | undefined =
      rawDirection === undefined ? 'two-way'
        : rawDirection === 'two-way' || rawDirection === 'pull' || rawDirection === 'push' ? rawDirection
          : undefined;
    if (!direction) return c.json({ error: 'direction must be two-way, pull, or push' }, 400);
    try {
      const result = await deps.labelSync.reconcile({ dryRun, direction });
      return c.json({ supported: true, ...result });
    } catch (error) {
      if (error instanceof LabelSourceUnavailableError) {
        return c.json({ supported: true, hydrated: false, error: error.message }, 503);
      }
      throw error;
    }
  });

  // --- CRM Overview ---
  app.get('/api/crm/overview', (c) => {
    const dossiers = memoryStore.listDossiers();
    return c.json({
      overview: { ...crmStore.getOverview(dossiers), conversations: memoryStore.getConversationMetrics() },
    });
  });

  // --- Contacts + Stages + Tags + CSV ---
  app.get('/api/crm/contacts', (c) => {
    const stageFilter = c.req.query('stage')?.trim();
    const tagFilter = c.req.query('tag')?.trim();
    const search = c.req.query('search')?.trim().toLowerCase();

    const dossiers = memoryStore.listDossiers();
    const tagsByChatId = crmStore.listAllContactTagNames();
    const tagMatchChatIds = tagFilter ? new Set(crmStore.listChatIdsByTag(tagFilter)) : null;

    const contacts = dossiers
      .filter((d) => {
        if (stageFilter && stageFilter !== 'all' && d.stage !== stageFilter) return false;
        if (tagMatchChatIds && !tagMatchChatIds.has(d.chatId)) return false;
        if (search) {
          const hay = `${d.name} ${d.phone ?? ''} ${d.chatId}`.toLowerCase();
          const phoneMatch = phoneSearchMatches(search, d.chatId) || (d.phone ? phoneSearchMatches(search, d.phone) : false);
          if (!hay.includes(search) && !phoneMatch) return false;
        }
        return true;
      })
      .map((d) => Object.assign({}, d, { tags: tagsByChatId.get(d.chatId) ?? [] }));

    // #463: the contact card shows where the conversation came from —
    // platform and campaign only, never a click id. Absent when the runtime
    // captures no attribution.
    if (deps.attribution) {
      const { brandId, store } = deps.attribution;
      for (const contact of contacts) {
        const origin = store.getOrigin(brandId, contact.chatId);
        if (origin) Object.assign(contact, { origin: agentVisibleOrigin(origin) });
      }
    }

    return c.json({ contacts });
  });

  // --- Contact-centric retrieval (#582); static routes precede :chatId ---
  app.get('/api/crm/contacts/resolve', async (c) => {
    const query = c.req.query('q') ?? '';
    const limitRaw = Number(c.req.query('limit'));
    const result = await retrieval().resolveContact(query, {
      limit: Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : undefined,
    });
    return c.json(result);
  });

  app.get('/api/crm/contacts/:chatId/chats', async (c) => {
    const chatId = decodeURIComponent(c.req.param('chatId'));
    const limitRaw = Number(c.req.query('limit'));
    const result = await retrieval().getContactChats(chatId, {
      limit: Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : undefined,
      cursor: c.req.query('cursor'),
    });
    if (!result.ok) {
      const status = result.code === 'contact_not_found' ? 404 : result.code === 'ambiguous_contact' ? 409 : 400;
      return c.json({ error: result.reason ?? result.code, code: result.code, candidates: result.candidates }, status);
    }
    return c.json(result);
  });

  app.get('/api/crm/contacts/:chatId/last-interaction', async (c) => {
    const chatId = decodeURIComponent(c.req.param('chatId'));
    const result = await retrieval().getLastInteraction(chatId);
    if (!result.ok) {
      const status = result.code === 'contact_not_found' ? 404 : result.code === 'ambiguous_contact' ? 409 : 400;
      return c.json({ error: result.reason ?? result.code, code: result.code, candidates: result.candidates }, status);
    }
    return c.json(result);
  });

  app.patch('/api/crm/contacts/:chatId/stage', async (c) => {
    const chatId = decodeURIComponent(c.req.param('chatId'));
    const body = await c.req.json().catch(() => null);
    const stage = parseStage(isRecord(body) ? body.stage : undefined);
    if (!stage) {
      return c.json({ error: 'Invalid stage' }, 400);
    }
    const existing = memoryStore.getDossier(chatId);
    const next: ContactDossier = existing
      ? { ...existing, stage, updatedAt: Date.now() }
      : {
          chatId,
          name: chatId.split('@')[0] || chatId,
          stage,
          facts: [],
          commitments: [],
          updatedAt: Date.now(),
        };
    memoryStore.saveDossier(next);
    deps.sse?.broadcast('dossier_updated', { chatId, stage });
    void crmStore.dispatchWebhookEvent('contact.stage_changed', { chatId, stage });
    if (existing?.stage !== stage) {
      try {
        deps.onStageTransition?.({
          chatId,
          ...(existing ? { fromStage: existing.stage } : {}),
          toStage: stage, source: 'owner', at: Date.now(),
        });
      } catch { /* flywheel recording never blocks the stage write */ }
    }
    return c.json({ contact: { ...next, tags: crmStore.getContactTags(chatId).map((t) => t.name) } });
  });

  app.get('/api/crm/contacts/export', (c) => {
    const dossiers = memoryStore.listDossiers();
    const tagsByChatId = crmStore.listAllContactTagNames();
    const csv = exportContactsToCsv(dossiers, tagsByChatId);
    c.header('Content-Type', 'text/csv; charset=utf-8');
    c.header('Content-Disposition', 'attachment; filename="whatsapp-contacts.csv"');
    return c.body(csv);
  });

  app.post('/api/crm/contacts/import', async (c) => {
    let body: unknown;
    try {
      body = JSON.parse(await readRequestBodyTextWithCap(c.req.raw, MAX_CONTACT_IMPORT_BYTES));
    } catch (err) {
      if (err instanceof MediaTooLargeError) return c.json({ error: 'Contact import is too large' }, 413);
      body = null;
    }
    const csv = isRecord(body) && typeof body.csv === 'string' ? body.csv : '';
    if (!csv.trim()) {
      return c.json({ error: 'csv text is required' }, 400);
    }
    const keyInfo = normalizeIdempotencyKey(c.req.header('idempotency-key'));
    const outcome = await runIdempotent(deps.idempotency, {
      scope: `dashboard:${deps.ownerScope(c)}:POST /api/crm/contacts/import`,
      key: keyInfo.key,
      invalidKey: keyInfo.invalid,
      identity: { csv },
      route: 'POST /api/crm/contacts/import',
    }, async () => {
      const { rows, skipped } = parseContactsCsv(csv);
      let imported = 0;
      const importedRows: Array<{ chatId: string; phone?: string }> = [];
      const possibleDuplicates: Array<{ chatId: string; phone?: string; existingChatId: string; reason: string }> = [];
      const seenResolvedChatIds = new Map<string, string>();
      // Existing dossiers by canonical digits (chat id first, then phone field),
      // so a contact stored under a non-phone JID still matches by its number.
      const existingByDigits = new Map<string, string>();
      for (const dossier of memoryStore.listAllDossiers()) {
        const chatDigits = canonicalizePhoneDigits(dossier.chatId);
        if (chatDigits && !existingByDigits.has(chatDigits)) existingByDigits.set(chatDigits, dossier.chatId);
      }
      for (const dossier of memoryStore.listAllDossiers()) {
        const phoneDigits = dossier.phone ? canonicalizePhoneDigits(dossier.phone) : null;
        if (phoneDigits && !existingByDigits.has(phoneDigits)) existingByDigits.set(phoneDigits, dossier.chatId);
      }
      const duplicates: Array<{ requestedChatId: string; existingChatIds: string[] }> = [];
      const addDuplicate = (chatId: string, existingChatId: string, reason: string, phone?: string) => {
        possibleDuplicates.push({ chatId, phone, existingChatId, reason });
        const existingEntry = duplicates.find((d) => d.requestedChatId === chatId);
        if (existingEntry) {
          if (!existingEntry.existingChatIds.includes(existingChatId)) {
            existingEntry.existingChatIds.push(existingChatId);
          }
        } else {
          duplicates.push({ requestedChatId: chatId, existingChatIds: [existingChatId] });
        }
      };
      for (const row of rows) {
        // Same canonical number twice in one file (any format): report, don't overwrite.
        const previouslyResolved = seenResolvedChatIds.get(row.chatId);
        if (previouslyResolved) {
          addDuplicate(row.chatId, previouslyResolved, 'in_file', row.phone);
          continue;
        }
        const existing = memoryStore.getDossier(row.chatId);
        // Check all stored variants (including canonical when row.chatId is noncanonical)
        // and also surface coexisting legacy variants even when the canonical dossier exists.
        const variantMatch = phoneVariantChatIds(row.phone ?? row.chatId)
          .find((variantChatId) => variantChatId !== row.chatId && Boolean(memoryStore.getDossier(variantChatId)));
        const rowDigits = canonicalizePhoneDigits(row.phone ?? row.chatId);
        const phoneFieldMatch = rowDigits ? existingByDigits.get(rowDigits) : undefined;
        const coexistingPhoneField = phoneFieldMatch && phoneFieldMatch !== row.chatId ? phoneFieldMatch : undefined;
        if (!existing) {
          if (variantMatch) {
            seenResolvedChatIds.set(row.chatId, variantMatch);
            addDuplicate(row.chatId, variantMatch, 'variant_chat_id', row.phone);
            continue;
          }
          if (coexistingPhoneField) {
            seenResolvedChatIds.set(row.chatId, coexistingPhoneField);
            addDuplicate(row.chatId, coexistingPhoneField, 'phone_field', row.phone);
            continue;
          }
        } else if (variantMatch) {
          addDuplicate(row.chatId, variantMatch, 'variant_chat_id', row.phone);
        } else if (coexistingPhoneField) {
          addDuplicate(row.chatId, coexistingPhoneField, 'phone_field', row.phone);
        }
        seenResolvedChatIds.set(row.chatId, row.chatId);
        // #493: a stored phone number replaced by this import invalidates
        // the old number's cached verdict (number-change signal).
        if (existing?.phone && row.phone) {
          const oldDigits = canonicalizePhoneDigits(existing.phone);
          const newDigits = canonicalizePhoneDigits(row.phone);
          if (oldDigits && newDigits && oldDigits !== newDigits) {
            deps.verification?.invalidate(existing.phone);
          }
        }
        memoryStore.saveDossier({
          chatId: row.chatId,
          name: row.name,
          phone: row.phone ?? existing?.phone,
          stage: row.stage,
          facts: existing?.facts ?? [],
          commitments: existing?.commitments ?? [],
          preferredTone: existing?.preferredTone,
          notes: row.notes ?? existing?.notes,
          updatedAt: Date.now(),
        });
        for (const tag of row.tags) {
          crmStore.addTagToContact(row.chatId, tag);
        }
        imported += 1;
        importedRows.push({ chatId: row.chatId, ...(row.phone ? { phone: row.phone } : {}) });
      }
      // #493: import preflight. Everyone imports (a number may register
      // later), but proven not-on-WhatsApp rows are reported and cached so
      // sends and broadcasts gate on the verdict immediately.
      let verificationSummary: {
        supported: boolean;
        checked: number;
        onWhatsapp: number;
        notOnWhatsapp: Array<{ chatId: string; phone?: string }>;
        unknown: number;
      } | undefined;
      if (deps.verification && importedRows.length > 0) {
        const decisions = await deps.verification.verifyMany(
          importedRows.map((row) => row.chatId),
          { source: 'onwhatsapp' },
        );
        const notOnWhatsapp: Array<{ chatId: string; phone?: string }> = [];
        let onWhatsapp = 0;
        let unknown = 0;
        for (const row of importedRows) {
          const decision = decisions.get(row.chatId);
          if (decision?.status === 'on_whatsapp') onWhatsapp++;
          else if (decision?.status === 'not_on_whatsapp') {
            notOnWhatsapp.push({ chatId: row.chatId, ...(row.phone ? { phone: row.phone } : {}) });
          } else unknown++;
        }
        verificationSummary = {
          supported: deps.verification.supported,
          checked: importedRows.length,
          onWhatsapp,
          notOnWhatsapp,
          unknown,
        };
      }
      deps.sse?.broadcast('dossier_updated', { imported });
      return {
        status: 200,
        body: {
          imported,
          skipped,
          possibleDuplicates,
          ...(duplicates.length > 0 ? { duplicates } : {}),
          ...(verificationSummary ? { verification: verificationSummary } : {}),
        },
      };
    });
    return respondIdempotent(c, outcome, 'dashboard');
  });

  // --- Contact dedupe: duplicates, merge, backfill (#414) ---

  app.get('/api/crm/contacts/duplicates', (c) => {
    return c.json({ groups: findDuplicateGroups(memoryStore) });
  });

  app.get('/api/crm/contacts/merges', (c) => {
    const rawLimit = Number(c.req.query('limit') ?? 100);
    const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(1, Math.trunc(rawLimit)), 500) : 100;
    return c.json({ merges: crmStore.listContactMerges(limit) });
  });

  app.post('/api/crm/contacts/merge/preview', async (c) => {
    const body = await c.req.json().catch(() => null);
    const sourceChatId = typeof body?.sourceChatId === 'string' ? body.sourceChatId : '';
    if (!sourceChatId) return c.json({ error: 'sourceChatId is required' }, 400);
    try {
      const plan = planContactMerge(memoryStore, crmStore, {
        sourceChatId,
        survivorChatId: typeof body?.survivorChatId === 'string' ? body.survivorChatId : undefined,
      }, undefined, { attribution: deps.attribution });
      return c.json({ ...plan, dryRun: true });
    } catch (err) {
      return mergeErrorResponse(c, err);
    }
  });

  app.post('/api/crm/contacts/merge', async (c) => {
    const body = await c.req.json().catch(() => null);
    const sourceChatId = typeof body?.sourceChatId === 'string' ? body.sourceChatId : '';
    if (!sourceChatId) return c.json({ error: 'sourceChatId is required' }, 400);
    if (body?.confirm !== true) {
      return c.json({ error: 'confirm: true is required to apply a merge; use /merge/preview for a dry run' }, 400);
    }
    try {
      const result = applyContactMerge(memoryStore, crmStore, {
        sourceChatId,
        survivorChatId: typeof body?.survivorChatId === 'string' ? body.survivorChatId : undefined,
        acknowledgeAmbiguous: body?.acknowledgeAmbiguous === true,
        idempotencyKey: typeof body?.idempotencyKey === 'string' ? body.idempotencyKey : undefined,
        actor: typeof body?.actor === 'string' ? body.actor : 'dashboard',
      }, undefined, { attribution: deps.attribution });
      // #493: a merge rebinds numbers to identities; cached verdicts for
      // both sides must re-verify against the surviving binding.
      deps.verification?.invalidate(result.sourceChatId);
      deps.verification?.invalidate(result.survivorChatId);
      deps.sse?.broadcast('dossier_updated', { chatId: result.survivorChatId, mergedFrom: result.sourceChatId });
      return c.json({
        merged: !result.alreadyMerged,
        alreadyMerged: result.alreadyMerged,
        survivorChatId: result.survivorChatId,
        sourceChatId: result.sourceChatId,
        contact: result.dossier ? { ...result.dossier, tags: result.tags } : null,
        audit: result.audit,
        ...(result.attribution ? { attribution: result.attribution } : {}),
      });
    } catch (err) {
      return mergeErrorResponse(c, err);
    }
  });

  app.post('/api/crm/contacts/backfill', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const dryRun = body?.dryRun !== false;
    if (!dryRun && body?.confirm !== true) {
      return c.json({ error: 'confirm: true is required to apply the backfill' }, 400);
    }
    const report = applyPhoneBackfill(memoryStore, crmStore, {
      dryRun,
      batchSize: typeof body?.batchSize === 'number' ? body.batchSize : undefined,
      cursor: typeof body?.cursor === 'string' ? body.cursor : undefined,
      actor: typeof body?.actor === 'string' ? body.actor : 'dashboard',
    });
    if (!dryRun && report.renamed > 0) deps.sse?.broadcast('dossier_updated', { backfillRenamed: report.renamed });
    return c.json(report);
  });

  // --- Tags ---
  app.get('/api/crm/tags', (c) => {
    return c.json({ tags: crmStore.listTags() });
  });

  app.post('/api/crm/tags', async (c) => {
    const body = await c.req.json().catch(() => null);
    const name = typeof body?.name === 'string' ? body.name.trim() : '';
    const color = typeof body?.color === 'string' ? body.color.trim() : '#10b981';
    if (!name) return c.json({ error: 'Tag name is required' }, 400);
    const keyInfo = normalizeIdempotencyKey(c.req.header('idempotency-key'));
    const outcome = await runIdempotent(deps.idempotency, {
      scope: `dashboard:${deps.ownerScope(c)}:POST /api/crm/tags`,
      key: keyInfo.key,
      invalidKey: keyInfo.invalid,
      identity: { name, color },
      route: 'POST /api/crm/tags',
    }, async () => ({ status: 201, body: { tag: crmStore.findOrCreateTag(name, color) } }));
    return respondIdempotent(c, outcome, 'dashboard');
  });

  // #502: rename a tag in place; the store's mutation hook propagates the
  // new name to the linked WhatsApp label (CRM wins on rename).
  app.patch('/api/crm/tags/:id', async (c) => {
    const body = await c.req.json().catch(() => null);
    const name = typeof body?.name === 'string' ? body.name : '';
    try {
      const result = crmStore.renameTag(c.req.param('id'), name);
      return c.json({ tag: result.tag, previousName: result.previousName });
    } catch (error) {
      if (error instanceof TagRenameError) {
        const status = error.code === 'not_found' ? 404 : error.code === 'conflict' ? 409 : 400;
        return c.json({ error: error.message, code: error.code }, status);
      }
      throw error;
    }
  });

  app.delete('/api/crm/tags/:id', (c) => {
    const deleted = crmStore.deleteTag(c.req.param('id'));
    if (!deleted) return c.json({ error: 'Tag not found' }, 404);
    return c.json({ deleted: true });
  });

  app.get('/api/crm/contacts/:chatId/tags', (c) => {
    const chatId = decodeURIComponent(c.req.param('chatId'));
    return c.json({ tags: crmStore.getContactTags(chatId) });
  });

  app.put('/api/crm/contacts/:chatId/tags', async (c) => {
    const chatId = decodeURIComponent(c.req.param('chatId'));
    const body = await c.req.json().catch(() => null);
    if (!Array.isArray(body?.tags) || !body.tags.every((t: unknown) => typeof t === 'string')) {
      return c.json({ error: 'tags must be an array of strings' }, 400);
    }
    const before = crmStore.getContactTags(chatId).map((t) => t.name);
    const tags = crmStore.setContactTags(chatId, body.tags);
    const after = tags.map((t) => t.name);
    void crmStore.dispatchWebhookEvent('contact.tagged', { chatId, tags: after });
    // #504: removals inside a set-replace are untagged events, so label
    // sync consumers can shrink the remote set.
    const removed = before.filter((name) => !after.includes(name));
    if (removed.length > 0) {
      void crmStore.dispatchWebhookEvent('contact.untagged', { chatId, tag: removed[0], tags: after });
    }
    return c.json({ tags });
  });

  app.post('/api/crm/contacts/:chatId/tags', async (c) => {
    const chatId = decodeURIComponent(c.req.param('chatId'));
    const body = await c.req.json().catch(() => null);
    const name = typeof body?.name === 'string' ? body.name.trim() : '';
    if (!name) return c.json({ error: 'Tag name is required' }, 400);
    const color = typeof body?.color === 'string' ? body.color : undefined;
    const keyInfo = normalizeIdempotencyKey(c.req.header('idempotency-key'));
    const outcome = await runIdempotent(deps.idempotency, {
      scope: `dashboard:${deps.ownerScope(c)}:POST /api/crm/contacts/:chatId/tags`,
      key: keyInfo.key,
      invalidKey: keyInfo.invalid,
      identity: { chatId, name, color },
      chatId,
      route: 'POST /api/crm/contacts/:chatId/tags',
    }, async () => {
      const tag = crmStore.addTagToContact(chatId, name, color);
      void crmStore.dispatchWebhookEvent('contact.tagged', { chatId, tag: tag.name });
      return { status: 201, body: { tag } };
    });
    return respondIdempotent(c, outcome, 'dashboard');
  });

  app.delete('/api/crm/contacts/:chatId/tags/:tagId', (c) => {
    const chatId = decodeURIComponent(c.req.param('chatId'));
    const tag = crmStore.getContactTags(chatId).find((t) => t.id === c.req.param('tagId'));
    const removed = crmStore.removeTagFromContact(chatId, c.req.param('tagId'));
    if (!removed) return c.json({ error: 'Contact tag not found' }, 404);
    // #504: tag removal reaches catalog subscribers (label sync shrinks).
    void crmStore.dispatchWebhookEvent('contact.untagged', {
      chatId, tag: tag?.name, tags: crmStore.getContactTags(chatId).map((t) => t.name),
    });
    return c.json({ removed: true });
  });

  // --- Quick Replies ---
  app.get('/api/crm/quick-replies', (c) => {
    return c.json({ quickReplies: crmStore.listQuickReplies() });
  });

  app.post('/api/crm/quick-replies', async (c) => {
    const body = await c.req.json().catch(() => null);
    const title = typeof body?.title === 'string' ? body.title.trim() : '';
    const contentText = typeof body?.contentText === 'string' ? body.contentText.trim() : '';
    if (!title || !contentText) {
      return c.json({ error: 'title and contentText are required' }, 400);
    }
    const input = {
      title,
      contentText,
      shortcut: typeof body?.shortcut === 'string' ? body.shortcut : undefined,
      category: typeof body?.category === 'string' ? body.category : undefined,
    };
    const keyInfo = normalizeIdempotencyKey(c.req.header('idempotency-key'));
    const outcome = await runIdempotent(deps.idempotency, {
      scope: `dashboard:${deps.ownerScope(c)}:POST /api/crm/quick-replies`,
      key: keyInfo.key,
      invalidKey: keyInfo.invalid,
      identity: input,
      route: 'POST /api/crm/quick-replies',
    }, async () => ({ status: 201, body: { quickReply: crmStore.createQuickReply(input) } }));
    return respondIdempotent(c, outcome, 'dashboard');
  });

  app.patch('/api/crm/quick-replies/:id', async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!isRecord(body)) return c.json({ error: 'Invalid JSON body' }, 400);
    try {
      const updated = crmStore.updateQuickReply(c.req.param('id'), {
        title: typeof body.title === 'string' ? body.title : undefined,
        contentText: typeof body.contentText === 'string' ? body.contentText : undefined,
        shortcut: typeof body.shortcut === 'string' || body.shortcut === null ? body.shortcut : undefined,
        category: typeof body.category === 'string' || body.category === null ? body.category : undefined,
      });
      if (!updated) return c.json({ error: 'Quick reply not found' }, 404);
      return c.json({ quickReply: updated });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : 'Invalid quick reply update' }, 400);
    }
  });

  app.delete('/api/crm/quick-replies/:id', (c) => {
    const deleted = crmStore.deleteQuickReply(c.req.param('id'));
    if (!deleted) return c.json({ error: 'Quick reply not found' }, 404);
    return c.json({ deleted: true });
  });

  app.post('/api/crm/quick-replies/:id/render', async (c) => {
    const qr = crmStore.getQuickReply(c.req.param('id'));
    if (!qr) return c.json({ error: 'Quick reply not found' }, 404);
    const body = await c.req.json().catch(() => ({}));
    const chatId = typeof body?.chatId === 'string' ? body.chatId : undefined;
    const keyInfo = normalizeIdempotencyKey(c.req.header('idempotency-key'));
    const outcome = await runIdempotent(deps.idempotency, {
      scope: `dashboard:${deps.ownerScope(c)}:POST /api/crm/quick-replies/:id/render`,
      key: keyInfo.key,
      invalidKey: keyInfo.invalid,
      identity: { quickReplyId: qr.id, chatId },
      chatId,
      route: 'POST /api/crm/quick-replies/:id/render',
    }, async () => {
      const dossier = chatId ? memoryStore.getDossier(chatId) : undefined;
      const rendered = interpolateTemplate(qr.contentText, dossier);
      crmStore.incrementQuickReplyUsage(qr.id);
      return { status: 200, body: { rendered, quickReply: qr } };
    });
    return respondIdempotent(c, outcome, 'dashboard');
  });

  // --- Automations ---
  app.get('/api/crm/automations', (c) => {
    return c.json({ automations: crmStore.listAutomations() });
  });

  app.post('/api/crm/automations', async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!isRecord(body) || typeof body.name !== 'string' || !body.name.trim()) {
      return c.json({ error: 'Automation name is required' }, 400);
    }
    if (!isValidTrigger(body.trigger)) {
      return c.json({ error: 'Invalid automation trigger' }, 400);
    }
    if (!Array.isArray(body.actions) || body.actions.length === 0 || !body.actions.every(isValidAction)) {
      return c.json({ error: 'Invalid automation actions' }, 400);
    }
    const input = {
      name: body.name,
      enabled: typeof body.enabled === 'boolean' ? body.enabled : true,
      priority: typeof body.priority === 'number' && Number.isFinite(body.priority) ? body.priority : 100,
      trigger: body.trigger,
      actions: normalizeAutomationActions(body.actions),
    };
    const keyInfo = normalizeIdempotencyKey(c.req.header('idempotency-key'));
    const outcome = await runIdempotent(deps.idempotency, {
      scope: `dashboard:${deps.ownerScope(c)}:POST /api/crm/automations`,
      key: keyInfo.key,
      invalidKey: keyInfo.invalid,
      identity: input,
      route: 'POST /api/crm/automations',
    }, async () => ({ status: 201, body: { automation: crmStore.createAutomation(input) } }));
    return respondIdempotent(c, outcome, 'dashboard');
  });

  app.patch('/api/crm/automations/:id', async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!isRecord(body)) return c.json({ error: 'Invalid JSON body' }, 400);
    if (body.trigger !== undefined && !isValidTrigger(body.trigger)) {
      return c.json({ error: 'Invalid automation trigger' }, 400);
    }
    if (body.actions !== undefined && (!Array.isArray(body.actions) || body.actions.length === 0 || !body.actions.every(isValidAction))) {
      return c.json({ error: 'Invalid automation actions' }, 400);
    }
    const updated = crmStore.updateAutomation(c.req.param('id'), {
      name: typeof body.name === 'string' ? body.name : undefined,
      enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined,
      priority: typeof body.priority === 'number' && Number.isFinite(body.priority) ? body.priority : undefined,
      trigger: body.trigger,
      actions: Array.isArray(body.actions) ? normalizeAutomationActions(body.actions) : body.actions,
    });
    if (!updated) return c.json({ error: 'Automation not found' }, 404);
    return c.json({ automation: updated });
  });

  app.delete('/api/crm/automations/:id', (c) => {
    const deleted = crmStore.deleteAutomation(c.req.param('id'));
    if (!deleted) return c.json({ error: 'Automation not found' }, 404);
    return c.json({ deleted: true });
  });

  app.post('/api/crm/automations/:id/test', async (c) => {
    const rule = crmStore.getAutomation(c.req.param('id'));
    if (!rule) return c.json({ error: 'Automation not found' }, 404);
    const body = await c.req.json().catch(() => ({}));
    const event = body?.event === 'new_contact' || body?.event === 'stage_changed' ? body.event : 'inbound_message';
    const matches = evaluateAutomations([{ ...rule, enabled: true }], {
      event,
      text: typeof body?.text === 'string' ? body.text : '',
      toStage: parseStage(body?.toStage),
      // #418: a test selectionId stands in for a matched tap on that choice.
      ...(typeof body?.selectionId === 'string' && body.selectionId.trim()
        ? {
            selection: {
              status: 'matched' as const, tapKind: 'button_reply' as const,
              selectedId: body.selectionId.trim(), selectedTitle: body.selectionId.trim()
            }
          }
        : {}),
    });
    return c.json({ matched: matches.length > 0, actions: matches[0]?.actions ?? [] });
  });

  // --- Scoped API Keys ---
  app.get('/api/crm/api-keys', (c) => {
    return c.json({ apiKeys: crmStore.listApiKeys() });
  });

  app.post('/api/crm/api-keys', async (c) => {
    const body = await c.req.json().catch(() => null);
    const name = typeof body?.name === 'string' ? body.name.trim() : '';
    if (!name) return c.json({ error: 'API key name is required' }, 400);
    const scopes = normalizeApiScopes(body?.scopes ?? []);
    if (!scopes) return c.json({ error: 'Invalid scopes list' }, 400);
    const keyInfo = normalizeIdempotencyKey(c.req.header('idempotency-key'));
    const outcome = await runIdempotent(deps.idempotency, {
      scope: `dashboard:${deps.ownerScope(c)}:POST /api/crm/api-keys`,
      key: keyInfo.key,
      invalidKey: keyInfo.invalid,
      identity: { name, scopes },
      route: 'POST /api/crm/api-keys',
    }, async () => {
      const created = crmStore.createApiKey(name, scopes);
      return { status: 201, body: { apiKey: created.record, plaintextKey: created.plaintextKey }, replay: credentialAlreadyIssued };
    });
    return respondIdempotent(c, outcome, 'dashboard');
  });

  app.delete('/api/crm/api-keys/:id', (c) => {
    const revoked = crmStore.revokeApiKey(c.req.param('id'));
    if (!revoked) return c.json({ error: 'API key not found or already revoked' }, 404);
    return c.json({ revoked: true });
  });

  // --- Outbound Webhooks ---
  app.get('/api/crm/webhooks', (c) => {
    // #492: the catalog rides along so pickers render names + descriptions
    // from the single source of truth instead of a hardcoded list.
    return c.json({ webhooks: crmStore.listWebhooks(), catalog: publicEventCatalog() });
  });

  app.patch('/api/crm/webhooks/:id/events', async (c) => {
    const body = await c.req.json().catch(() => null);
    const events = normalizeWebhookEvents(body?.events);
    if (!events) return c.json({ error: 'events must be a non-empty array of valid webhook event names' }, 400);
    const updated = crmStore.updateWebhookEvents(c.req.param('id'), events);
    if (!updated) return c.json({ error: 'Webhook not found' }, 404);
    return c.json({ webhook: updated });
  });

  app.post('/api/crm/webhooks', async (c) => {
    const body = await c.req.json().catch(() => null);
    const urlCheck = await checkWebhookUrlDeliverable(body?.url);
    if (!urlCheck.ok) return c.json({ error: urlCheck.message }, 400);
    const events = normalizeWebhookEvents(body?.events);
    if (!events) return c.json({ error: 'events must be a non-empty array of valid webhook event names' }, 400);
    const keyInfo = normalizeIdempotencyKey(c.req.header('idempotency-key'));
    const outcome = await runIdempotent(deps.idempotency, {
      scope: `dashboard:${deps.ownerScope(c)}:POST /api/crm/webhooks`,
      key: keyInfo.key,
      invalidKey: keyInfo.invalid,
      identity: { url: urlCheck.url, events },
      route: 'POST /api/crm/webhooks',
    }, async () => {
      const created = crmStore.createWebhook(urlCheck.url, events);
      return { status: 201, body: { webhook: created.endpoint, secret: created.secret }, replay: credentialAlreadyIssued };
    });
    return respondIdempotent(c, outcome, 'dashboard');
  });

  app.delete('/api/crm/webhooks/:id', (c) => {
    const deleted = crmStore.deleteWebhook(c.req.param('id'));
    if (!deleted) return c.json({ error: 'Webhook not found' }, 404);
    return c.json({ deleted: true });
  });

  app.get('/api/crm/webhooks/:id/deliveries', (c) => {
    return c.json({ deliveries: crmStore.listWebhookDeliveries(c.req.param('id')) });
  });

  app.get('/api/crm/webhooks/alerts', (c) => {
    return c.json({ alerts: crmStore.listWebhookAlerts(), summary: crmStore.webhookAlertSummary() });
  });

  // #453: acknowledging mutes an alert without resolving it; recovery
  // still resolves (and re-arms) it. Idempotent per alert.
  app.post('/api/crm/webhooks/alerts/:id/acknowledge', (c) => {
    const alert = crmStore.acknowledgeWebhookAlert(c.req.param('id'));
    if (!alert) return c.json({ error: 'Webhook alert not found or already resolved' }, 404);
    return c.json({ alert, summary: crmStore.webhookAlertSummary() });
  });

  app.post('/api/crm/webhooks/:id/deliveries/:deliveryId/redrive', (c) => {
    const delivery = crmStore.getWebhookDelivery(c.req.param('deliveryId'));
    if (!delivery || delivery.endpointId !== c.req.param('id')) {
      return c.json({ error: 'Webhook delivery not found' }, 404);
    }
    const redriven = crmStore.redriveWebhookDelivery(delivery.id);
    if (!redriven) {
      return c.json({ error: 'Delivery cannot be redriven (already delivered or no stored payload)' }, 409);
    }
    return c.json({ delivery: redriven });
  });

  app.post('/api/crm/webhooks/:id/resume', async (c) => {
    const resumed = await crmStore.resumeWebhookEndpoint(c.req.param('id'));
    if (!resumed) return c.json({ error: 'Webhook not found' }, 404);
    return c.json({ webhook: resumed.endpoint, probe: resumed.probe ?? null });
  });

  app.post('/api/crm/webhooks/:id/disable', async (c) => {
    const disabled = await crmStore.setWebhookEnabled(c.req.param('id'), false);
    if (!disabled) return c.json({ error: 'Webhook not found' }, 404);
    return c.json({ webhook: disabled.endpoint });
  });

  app.post('/api/crm/webhooks/:id/test', async (c) => {
    const endpointId = c.req.param('id');
    const exists = crmStore.listWebhooks().some((w) => w.id === endpointId);
    if (!exists) return c.json({ error: 'Webhook not found' }, 404);
    // #492: `{ event }` sends a catalog sample in the real envelope shape;
    // no body keeps the legacy `webhook.test` probe.
    const body = await c.req.json().catch(() => null);
    const requestedEvent: unknown = body?.event;
    if (requestedEvent !== undefined && !isCatalogEvent(requestedEvent)) {
      return c.json({ error: 'event must be a valid catalog event name' }, 400);
    }
    const keyInfo = normalizeIdempotencyKey(c.req.header('idempotency-key'));
    const outcome = await runIdempotent(deps.idempotency, {
      scope: `dashboard:${deps.ownerScope(c)}:POST /api/crm/webhooks/:id/test`,
      key: keyInfo.key,
      invalidKey: keyInfo.invalid,
      identity: { endpointId, event: requestedEvent ?? 'webhook.test' },
      route: 'POST /api/crm/webhooks/:id/test',
    }, async () => {
      const logs = requestedEvent === undefined
        ? await crmStore.dispatchWebhookEvent(
          'webhook.test',
          { message: 'Test delivery from whatsapp-agent CRM' },
          { endpointId },
        )
        : await crmStore.dispatchWebhookEvent(
          requestedEvent,
          { ...catalogSampleData(requestedEvent), sample: true },
          { endpointId },
        );
      return { status: 200, body: { delivery: logs[0] ?? null } };
    });
    return respondIdempotent(c, outcome, 'dashboard');
  });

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
    const contacts = (phoneDigits ? memoryStore.listAllDossiers() : memoryStore.listDossiers())
      .filter((d) => !tagIds || tagIds.has(d.chatId))
      .filter((d) => !phoneDigits || samePhoneIdentity(`${phoneDigits}@s.whatsapp.net`, d.chatId) || (d.phone ? samePhoneIdentity(`${phoneDigits}@s.whatsapp.net`, d.phone) : false))
      .map((d) => v1ContactView(auth.key, d, tagsMap.get(d.chatId) ?? []));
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
              data: v1ContactView(auth.key, variantMatch, crmStore.getContactTags(variantMatch.chatId).map((t) => t.name)),
              possibleDuplicate: true,
              existingChatId: variantMatch.chatId,
            },
          };
        }
        if (phoneFieldMatch) {
          return {
            status: 200,
            body: {
              data: v1ContactView(auth.key, phoneFieldMatch, crmStore.getContactTags(phoneFieldMatch.chatId).map((t) => t.name)),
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
          data: v1ContactView(auth.key, dossier, crmStore.getContactTags(normalized.chatId).map((t) => t.name)),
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
