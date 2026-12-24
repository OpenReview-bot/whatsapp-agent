import { MediaTooLargeError, readRequestBodyTextWithCap } from '../agent/media-bounds';
import type { Hono } from 'hono';
import { normalizeIdempotencyKey } from '../domain/idempotency-receipts';
import { respondIdempotent, runIdempotent } from '../server/idempotency';
import type { ContactDossier } from '../domain/types';
import { exportContactsToCsv, parseContactsCsv } from './csv';
import { applyPhoneBackfill } from './contact-backfill';
import { agentVisibleOrigin } from '../attribution/agent-origin';
import { applyContactMerge, findDuplicateGroups, planContactMerge } from './contact-merge';
import {
  canonicalizePhoneDigits,
  phoneSearchMatches,
  phoneVariantChatIds,
} from './phone';
import type { createContactRetrieval } from './contact-retrieval';
import {
  type CrmRoutesDeps,
  MAX_CONTACT_IMPORT_BYTES,
  isRecord,
  mergeErrorResponse,
  parseStage,
} from './crm-route-support';


/** Contact list, detail, import and export, merge and backfill routes of the CRM surface. */
export function registerCrmContactRoutes(
  app: Hono, deps: CrmRoutesDeps, retrieval: () => ReturnType<typeof createContactRetrieval>,
): void {
  const { crmStore, memoryStore } = deps;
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
}
