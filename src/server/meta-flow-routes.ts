import { createHash } from 'node:crypto';
import type { Context, Hono } from 'hono';
import { normalizeIdempotencyKey } from '../domain/idempotency-receipts';
import {
  flowSendBlockReason,
  isMetaFlowsEnabled,
  isMetaFlowStale,
  isMetaFlowTargetRecord,
  validateFieldMap,
  validateFlowSendPayload,
  type MetaFlowSummary,
} from '../domain/meta-flow';
import { syncMetaFlows } from '../domain/meta-flow-store';
import type { SendIntentService } from '../domain/send-intent-service';
import { isRecord } from '../domain/sqlite-values';
import { describeErrorDetail, logEvent } from '../observability/safe-log';
import type { MetaCloudApi } from '../transport/meta-cloud-api';
import type { ApiDependencies } from './api-dependencies';
import type { DashboardAuth } from './dashboard-auth';
import { respondIdempotent, runIdempotent } from './idempotency';

/**
 * #900: owner routes for WhatsApp Flows — list/sync published flows, bind a
 * deterministic target record (dossier/booking/lead), and send through the
 * SendLedger behind both the Meta Cloud capability gate and the default-off
 * META_FLOWS_ENABLED kill switch.
 */

export interface MetaFlowRouteContext {
  isVerifiedDashboardOwner: DashboardAuth;
  idempotency: ReturnType<ApiDependencies['memoryStore']['getIdempotencyReceipts']>;
  ownerScope: (c: Context) => string;
  flowDelivery: () => SendIntentService | undefined;
  flowsEnabled: () => boolean;
  metaClient?: Pick<MetaCloudApi, 'listFlows'>;
  supersedeHeldDraftsAfterHumanSend: (chatId: string, state: string, createdAt: number) => void;
}

export function resolveFlowsAvailability(options: {
  transportMode?: 'baileys' | 'meta-cloud';
  enabled: boolean;
  hasDelivery: boolean;
}): { available: boolean; unavailableReason?: string } {
  if (options.transportMode !== 'meta-cloud') {
    return {
      available: false,
      unavailableReason: 'WhatsApp Flows require Meta Cloud API; Baileys does not support native Flows',
    };
  }
  if (!options.enabled) {
    return {
      available: false,
      unavailableReason: 'WhatsApp Flows are disabled (set META_FLOWS_ENABLED=1 to enable)',
    };
  }
  if (!options.hasDelivery) {
    return {
      available: false,
      unavailableReason: 'Meta Cloud flow delivery is not configured in this runtime',
    };
  }
  return { available: true };
}

function summarizeFlows(store: ReturnType<ApiDependencies['memoryStore']['getMetaFlowStore']>, now: number): MetaFlowSummary[] {
  const syncState = store.getSyncState();
  const summaries: MetaFlowSummary[] = [];
  for (const record of store.listFlows()) {
    const blockReason = flowSendBlockReason(record, syncState, record.flowId);
    summaries.push(Object.assign({}, record, {
      sendable: blockReason === null,
      stale: isMetaFlowStale(record, now),
      blockReason,
    }));
  }
  return summaries;
}

export function registerMetaFlowRoutes(app: Hono, deps: Pick<ApiDependencies, 'memoryStore' | 'transportMode'>, context: MetaFlowRouteContext): void {
  const { isVerifiedDashboardOwner, idempotency, ownerScope, flowDelivery, flowsEnabled, metaClient, supersedeHeldDraftsAfterHumanSend } = context;

  app.get('/api/flows', (c) => {
    if (!isVerifiedDashboardOwner(c)) return c.json({ error: 'Owner authentication required' }, 403);
    const enabled = flowsEnabled();
    const availability = resolveFlowsAvailability({
      transportMode: deps.transportMode,
      enabled,
      hasDelivery: flowDelivery() !== undefined,
    });
    const store = deps.memoryStore.getMetaFlowStore();
    c.header('Cache-Control', 'private, no-store');
    return c.json({
      enabled,
      available: availability.available,
      ...(availability.unavailableReason ? { unavailableReason: availability.unavailableReason } : {}),
      flows: summarizeFlows(store, Date.now()),
      syncState: store.getSyncState() ?? null,
    });
  });

  app.post('/api/flows/sync', async (c) => {
    if (!isVerifiedDashboardOwner(c)) return c.json({ error: 'Owner authentication required' }, 403);
    if (deps.transportMode !== 'meta-cloud') {
      return c.json({ error: 'WhatsApp Flows require Meta Cloud API; Baileys does not support native Flows', code: 'flows_unavailable' }, 503);
    }
    if (!flowsEnabled()) {
      return c.json({ error: 'WhatsApp Flows are disabled (set META_FLOWS_ENABLED=1 to enable)', code: 'flows_disabled' }, 503);
    }
    if (!metaClient) {
      return c.json({ error: 'Meta Cloud flow sync client is unavailable', code: 'flows_unavailable' }, 503);
    }
    const store = deps.memoryStore.getMetaFlowStore();
    try {
      const result = await syncMetaFlows({ client: metaClient, store });
      logEvent('info', 'meta_flows_synced', { synced: result.synced, complete: result.complete, pages: result.pages });
      return c.json({ ...result, flows: summarizeFlows(store, Date.now()), syncState: store.getSyncState() ?? null });
    } catch (error) {
      logEvent('warn', 'meta_flows_sync_failed', { error: describeErrorDetail(error) });
      return c.json({ error: 'Unable to sync Meta flows' }, 502);
    }
  });

  app.patch('/api/flows/:flowId/mapping', async (c) => {
    if (!isVerifiedDashboardOwner(c)) return c.json({ error: 'Owner authentication required' }, 403);
    const body: unknown = await c.req.json().catch(() => null);
    if (!isRecord(body)) return c.json({ error: 'Invalid mapping payload' }, 400);
    const targetRaw = body.targetRecord;
    if (targetRaw !== null && targetRaw !== undefined && !isMetaFlowTargetRecord(targetRaw)) {
      return c.json({ error: 'targetRecord must be "dossier", "booking", "lead", or null' }, 400);
    }
    const fieldMap = validateFieldMap(body.fieldMap);
    if (!fieldMap) return c.json({ error: 'Invalid fieldMap' }, 400);
    const store = deps.memoryStore.getMetaFlowStore();
    const updated = store.setMapping(c.req.param('flowId'), targetRaw ?? null, fieldMap);
    if (!updated) return c.json({ error: 'Flow not found' }, 404);
    return c.json({ flow: summarizeFlows(store, Date.now()).find((f) => f.flowId === updated.flowId) ?? updated });
  });

  app.get('/api/flows/submissions', (c) => {
    if (!isVerifiedDashboardOwner(c)) return c.json({ error: 'Owner authentication required' }, 403);
    const rawLimit = Number(c.req.query('limit') ?? 50);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(200, Math.floor(rawLimit)) : 50;
    c.header('Cache-Control', 'private, no-store');
    return c.json({ submissions: deps.memoryStore.getMetaFlowStore().listSubmissions(limit) });
  });

  app.post('/api/chats/:chatId/flow', async (c) => {
    if (!isVerifiedDashboardOwner(c)) return c.json({ error: 'Owner authentication required' }, 403);
    if (deps.transportMode !== 'meta-cloud') {
      return c.json({ error: 'WhatsApp Flows require Meta Cloud API; Baileys does not support native Flows', code: 'flows_unavailable' }, 503);
    }
    if (!flowsEnabled()) {
      return c.json({ error: 'WhatsApp Flows are disabled (set META_FLOWS_ENABLED=1 to enable)', code: 'flows_disabled' }, 503);
    }
    const service = flowDelivery();
    if (!service) return c.json({ error: 'Meta Cloud flow delivery unavailable', code: 'flows_unavailable' }, 503);
    const chatId = c.req.param('chatId');
    if (!/^\d{5,20}@s\.whatsapp\.net$/.test(chatId)) return c.json({ error: 'A direct phone chat is required' }, 400);
    const body: unknown = await c.req.json().catch(() => null);
    if (!isRecord(body) || Object.keys(body).some((key) => key !== 'payload')) {
      return c.json({ error: 'Only a flow payload is accepted' }, 400);
    }
    const validated = validateFlowSendPayload(body.payload);
    if (!validated.ok) return c.json({ error: 'Invalid flow payload', fields: validated.errors }, 400);
    const store = deps.memoryStore.getMetaFlowStore();
    const blockReason = flowSendBlockReason(store.getFlow(validated.value.flowId), store.getSyncState(), validated.value.flowId);
    if (blockReason) return c.json({ error: blockReason, code: 'flow_not_sendable' }, 409);
    const keyInfo = normalizeIdempotencyKey(c.req.header('Idempotency-Key'));
    if (!keyInfo.key || keyInfo.invalid) return c.json({ error: 'A valid Idempotency-Key is required' }, 400);
    const scope = `dashboard:${ownerScope(c)}:POST /api/chats/:chatId/flow`;
    const sourceId = 'flow:' + createHash('sha256').update(JSON.stringify([scope, keyInfo.key])).digest('hex');
    const outcome = await runIdempotent(idempotency, {
      scope, key: keyInfo.key, invalidKey: keyInfo.invalid, identity: { chatId, payload: validated.value },
      chatId, route: 'POST /api/chats/:chatId/flow',
    }, async () => {
      try {
        const { intent, message } = await service.sendOwnerFlow({ chatId, sourceId, payload: validated.value });
        const success = ['accepted', 'delivered', 'read'].includes(intent.state);
        supersedeHeldDraftsAfterHumanSend(chatId, intent.state, intent.createdAt);
        return {
          status: success ? 200 : intent.state === 'failed' ? 409 : 202,
          body: { success, state: intent.state, intentId: intent.id, message, needsReconciliation: intent.state === 'uncertain' },
        };
      } catch (error) {
        if (error instanceof Error && error.name === 'SendIntentConflictError') {
          return { status: 409, body: { error: 'Idempotency conflict', code: 'idempotency_conflict' }, store: false };
        }
        if (error instanceof Error && error.name === 'RecipientBindingChangedError') {
          return { status: 409, body: { error: 'Current recipient identity is unavailable' }, store: false };
        }
        return { status: 500, body: { error: 'Unable to send flow' } };
      }
    });
    return respondIdempotent(c, outcome, 'dashboard');
  });
}

export { isMetaFlowsEnabled };
