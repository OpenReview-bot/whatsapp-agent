import { rejects } from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { describe, expect, test } from 'bun:test';
import {
  buildMetaFlowMessage,
  flowSendBlockReason,
  isMetaFlowsEnabled,
  META_FLOW_LIMITS,
  normalizeMetaFlowStatus,
  parseMetaFlowReply,
  parseProviderFlow,
  validateFlowSendPayload,
  validateFlowStructure,
} from '../src/domain/meta-flow';
import { type MetaFlowStore, syncMetaFlows } from '../src/domain/meta-flow-store';
import { ingestMetaFlowSubmission } from '../src/domain/meta-flow-ingest';
import { MemoryStore } from '../src/domain/memory-store';
import { ContactIdentityDirectory } from '../src/identity/contact-directory';
import { SalesPipelineStore } from '../src/sales/pipeline-store';
import { SendIntentService } from '../src/domain/send-intent-service';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { SSEBroadcaster } from '../src/server/sse';
import { createApiServer } from '../src/server/api';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';
import {
  MetaCloudApi,
  MetaCloudNotSentError,
  parseMetaWebhookEvents,
  type MetaCloudApiConfig,
  type MetaCloudWebhookEvent,
} from '../src/transport/meta-cloud-api';
import { supportsFeature, transportCapabilities } from '../src/transport/capabilities';

const phoneNumberId = '12345098765';
const wabaId = 'waba-900';
const recipient = '201112223333';
const chatId = `${recipient}@s.whatsapp.net`;
const brandId = 'brand-900';
const fixedNow = 1_785_000_000_000;
const ownerToken = ['owner', 'tok', '900', 'test'].join('-');
const metaConfig: MetaCloudApiConfig = {
  graphVersion: 'v24.0',
  phoneNumberId,
  businessAccountId: wabaId,
  accessToken: ['test', 'cloud', 'access'].join('-'),
  appSecret: ['test', 'webhook', 'secret'].join('-'),
  webhookVerifyToken: ['test', 'verify', 'code'].join('-'),
};

const VALID_FLOW = {
  flowId: 'flow_booking_1',
  name: 'Booking Intake',
  status: 'PUBLISHED',
  categories: ['APPOINTMENT_BOOKING'],
  entryScreen: 'DETAILS',
  screens: [
    { id: 'DETAILS', title: 'Details', fields: ['full_name', 'service_name', 'preferred_date'] },
    { id: 'CONFIRM', title: 'Confirm', fields: ['notes'] },
  ],
  validationErrors: [],
};

function makeFetch(handler: (url: string, init: RequestInit) => Response | Promise<Response>): {
  fetcher: typeof fetch;
  calls: Array<{ url: string; init: RequestInit }>;
} {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fn = async (url: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const resolved = url instanceof Request ? url.url : String(url);
    calls.push({ url: resolved, init: init ?? {} });
    return handler(resolved, init ?? {});
  };
  const fetcher = Object.assign(fn, {
    preconnect: () => { throw new Error('Unexpected preconnect'); },
  });
  return { fetcher, calls };
}

function makeTestHarness(options: {
  transportMode: 'meta-cloud' | 'baileys';
  flowsEnabled: boolean;
  metaClient?: MetaCloudApi;
  fetchCalls?: Array<{ url: string; init: RequestInit }>;
}) {
  const memoryStore = new MemoryStore({ dbPath: ':memory:' });
  const directory = new ContactIdentityDirectory({ verifyEvidence: () => true });
  directory.observeAlias({ brandId, jid: chatId });
  directory.bindRecipient({ brandId, jid: chatId });
  const salesPipeline = new SalesPipelineStore({ dbPath: ':memory:' });
  const sendCalls: Array<{ to: string; flowId: string }> = [];
  const sendIntents = new SendIntentService({
    memoryStore,
    brandId,
    recipientDirectory: directory,
    sendText: async () => ({ messageId: 'wamid.TEXT1' }),
    flowTransport: options.transportMode === 'meta-cloud' ? {
      accountId: phoneNumberId,
      send: async (to, payload) => {
        sendCalls.push({ to, flowId: payload.flowId });
        if (options.metaClient) {
          return options.metaClient.sendFlow({ to, payload, lastInboundAtMs: fixedNow - 5_000 });
        }
        return { messageId: `wamid.FLOW${sendCalls.length}` };
      },
    } : undefined,
  });
  const sse = new SSEBroadcaster();
  const stubLlm = llmProviderFromGeminiStub(async () => ({ text: '{}' }));
  const moderatorAgent = new ModeratorAgent(stubLlm, memoryStore);
  const app = createApiServer({
    memoryStore,
    moderatorAgent,
    sse,
    dashboardToken: ownerToken,
    transportMode: options.transportMode,
    metaPhoneNumberId: options.transportMode === 'meta-cloud' ? phoneNumberId : undefined,
    metaClient: options.metaClient,
    flowsEnabled: () => options.flowsEnabled,
    sendIntents,
    brandId,
    contactDirectory: directory,
    salesPipeline,
    capabilityMatrix: [],
  });
  return { app, memoryStore, directory, salesPipeline, sendIntents, sendCalls, close: () => { memoryStore.close(); directory.close(); } };
}

function ownerHeaders(idempotencyKey?: string): HeadersInit {
  return {
    Authorization: `Bearer ${ownerToken}`,
    'Content-Type': 'application/json',
    ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
  };
}

describe('WhatsApp Flows (#900)', () => {
  describe('feature flag (default off + kill switch)', () => {
    test('defaults to disabled unless META_FLOWS_ENABLED is explicitly 1', () => {
      expect(isMetaFlowsEnabled({})).toBe(false);
      expect(isMetaFlowsEnabled({ META_FLOWS_ENABLED: '' })).toBe(false);
      expect(isMetaFlowsEnabled({ META_FLOWS_ENABLED: '0' })).toBe(false);
      expect(isMetaFlowsEnabled({ META_FLOWS_ENABLED: 'false' })).toBe(false);
      expect(isMetaFlowsEnabled({ META_FLOWS_ENABLED: 'true' })).toBe(false);
      expect(isMetaFlowsEnabled({ META_FLOWS_ENABLED: '1' })).toBe(true);
    });
  });

  describe('structure validation & lifecycle', () => {
    test('normalizes Meta flow lifecycle statuses and defaults unknown safely', () => {
      expect(normalizeMetaFlowStatus('PUBLISHED')).toBe('published');
      expect(normalizeMetaFlowStatus('draft')).toBe('draft');
      expect(normalizeMetaFlowStatus('DEPRECATED')).toBe('deprecated');
      expect(normalizeMetaFlowStatus('BLOCKED')).toBe('blocked');
      expect(normalizeMetaFlowStatus('THROTTLED')).toBe('throttled');
      expect(normalizeMetaFlowStatus('SOMETHING_NEW')).toBe('unknown');
      expect(normalizeMetaFlowStatus(null)).toBe('unknown');
    });

    test('accepts a valid flow structure and rejects malformed ones before send', () => {
      expect(validateFlowStructure(VALID_FLOW).ok).toBe(true);
      expect(validateFlowStructure({ ...VALID_FLOW, flowId: 'bad id\n!' }).ok).toBe(false);
      expect(validateFlowStructure({ ...VALID_FLOW, name: '   ' }).ok).toBe(false);
      expect(validateFlowStructure({ ...VALID_FLOW, screens: [] }).ok).toBe(false);
      expect(validateFlowStructure({
        ...VALID_FLOW,
        screens: [{ id: 'A' }, { id: 'A' }],
      }).ok).toBe(false);
      expect(validateFlowStructure({
        ...VALID_FLOW,
        entryScreen: 'MISSING',
      }).ok).toBe(false);
      expect(validateFlowStructure({
        ...VALID_FLOW,
        validationErrors: [{ error: 'INVALID_COMPONENT' }],
      }).ok).toBe(false);
    });

    test('validates flow send payloads and builds exact Meta Graph API JSON', () => {
      const invalid = validateFlowSendPayload({
        flowId: 'flow_1',
        body: '',
        cta: 'x'.repeat(META_FLOW_LIMITS.ctaMax + 1),
      });
      expect(invalid.ok).toBe(false);

      const valid = validateFlowSendPayload({
        flowId: 'flow_booking_1',
        body: 'Complete your booking details',
        cta: 'Open form',
        header: 'Booking',
        footer: 'Takes 30s',
        screen: 'DETAILS',
        flowToken: 'tok_abc_123',
      });
      expect(valid.ok).toBe(true);
      if (!valid.ok) return;

      const wire = buildMetaFlowMessage(recipient, valid.value);
      expect(wire).toEqual({
        messaging_product: 'whatsapp',
        to: recipient,
        type: 'interactive',
        interactive: {
          type: 'flow',
          header: { type: 'text', text: 'Booking' },
          body: { text: 'Complete your booking details' },
          footer: { text: 'Takes 30s' },
          action: {
            name: 'flow',
            parameters: {
              flow_message_version: '3',
              flow_token: 'tok_abc_123',
              flow_id: 'flow_booking_1',
              flow_cta: 'Open form',
              flow_action: 'navigate',
              mode: 'published',
              flow_action_payload: { screen: 'DETAILS' },
            },
          },
        },
      });
    });

    test('syncs paginated flows via cursor only, marks missing only on complete sync, preserves rows on failure', async () => {
      const memoryStore = new MemoryStore({ dbPath: ':memory:' });
      const store: MetaFlowStore = memoryStore.getMetaFlowStore();
      try {
        const page1 = {
          data: [
            { id: 'flow_1', name: 'Lead Qual', status: 'PUBLISHED', categories: ['LEAD_GENERATION'], validation_errors: [] },
            { id: 'flow_bad', name: 'Broken Flow', status: 'PUBLISHED', validation_errors: [{ error: 'MISSING_ROUTING' }] },
          ],
          paging: {
            cursors: { after: 'cursor_2' },
            next: 'https://evil.example/steal-token',
          },
        };
        const page2 = {
          data: [
            { id: 'flow_draft', name: 'Draft Survey', status: 'DRAFT', categories: ['SURVEY'], validation_errors: [] },
          ],
        };
        const { fetcher, calls } = makeFetch((url) => {
          if (url.includes('after=cursor_2')) return Response.json(page2);
          return Response.json(page1);
        });
        const client = new MetaCloudApi({ config: metaConfig, fetch: fetcher, now: () => fixedNow });
        const result = await syncMetaFlows({ client, store, now: () => fixedNow });
        expect(result.synced).toBe(3);
        expect(result.complete).toBe(true);
        expect(calls.every((call) => call.url.startsWith('https://graph.facebook.com/'))).toBe(true);
        expect(calls.some((call) => call.url.includes('evil.example'))).toBe(false);

        const published = store.getFlow('flow_1');
        expect(published?.status).toBe('published');
        expect(published?.structureValid).toBe(true);
        expect(flowSendBlockReason(published, store.getSyncState(), 'flow_1')).toBeNull();

        const invalid = store.getFlow('flow_bad');
        expect(invalid?.structureValid).toBe(false);
        expect(flowSendBlockReason(invalid, store.getSyncState(), 'flow_bad')).toContain('invalid');

        const draft = store.getFlow('flow_draft');
        expect(flowSendBlockReason(draft, store.getSyncState(), 'flow_draft')).toContain('draft');

        expect(flowSendBlockReason(undefined, store.getSyncState(), 'missing_flow')).toContain('not found');

        const failing = new MetaCloudApi({
          config: metaConfig,
          fetch: makeFetch(() => new Response('boom', { status: 500 })).fetcher,
          now: () => fixedNow + 1000,
        });
        await rejects(() => syncMetaFlows({ client: failing, store, now: () => fixedNow + 1000 }));
        expect(store.listFlows().length).toBe(3);
        expect(store.getSyncState()?.lastError).toBeDefined();

        // Complete sync with only flow_1 marks the others missingSince.
        const shrink = new MetaCloudApi({
          config: metaConfig,
          fetch: makeFetch(() => Response.json({
            data: [{ id: 'flow_1', name: 'Lead Qual', status: 'PUBLISHED', validation_errors: [] }],
          })).fetcher,
          now: () => fixedNow + 2000,
        });
        await syncMetaFlows({ client: shrink, store, now: () => fixedNow + 2000 });
        expect(store.getFlow('flow_draft')?.missingSince).toBe(fixedNow + 2000);
        expect(flowSendBlockReason(store.getFlow('flow_draft'), store.getSyncState(), 'flow_draft')).toContain('no longer');
      } finally {
        memoryStore.close();
      }
    });

    test('parseProviderFlow rejects malformed entries loudly', () => {
      expect(() => parseProviderFlow({ name: 'No Id', status: 'PUBLISHED' })).toThrow();
      expect(() => parseProviderFlow({ id: 'ok', name: 'Bad Status' })).toThrow();
    });
  });

  describe('capability gate & Baileys honest unavailable state', () => {
    test('declares flows supported only on Meta Cloud', () => {
      expect(supportsFeature(transportCapabilities('baileys'), 'flows')).toBe(false);
      expect(supportsFeature(transportCapabilities('meta-cloud'), 'flows')).toBe(true);
    });

    test('Baileys returns honest unavailable state on list, sync, send and capabilities', async () => {
      const h = makeTestHarness({ transportMode: 'baileys', flowsEnabled: true });
      try {
        const listRes = await h.app.request('/api/flows', { headers: ownerHeaders() });
        expect(listRes.status).toBe(200);
        const listBody: unknown = await listRes.json();
        expect(listBody).toMatchObject({ available: false });
        expect(String(Reflect.get(Object(listBody), 'unavailableReason'))).toContain('Meta Cloud');

        const syncRes = await h.app.request('/api/flows/sync', { method: 'POST', headers: ownerHeaders() });
        expect(syncRes.status).toBe(503);

        const sendRes = await h.app.request(`/api/chats/${encodeURIComponent(chatId)}/flow`, {
          method: 'POST',
          headers: ownerHeaders('idem-baileys-1'),
          body: JSON.stringify({ payload: { flowId: 'flow_1', body: 'Open', cta: 'Open' } }),
        });
        expect(sendRes.status).toBe(503);

        const capRes = await h.app.request('/api/runtime/capabilities', { headers: ownerHeaders() });
        const capBody: unknown = await capRes.json();
        const caps: unknown = Reflect.get(Object(capBody), 'capabilities');
        const flowCap = Array.isArray(caps)
          ? caps.find((row: unknown) => Reflect.get(Object(row), 'capability') === 'owner:flow-send')
          : undefined;
        expect(Reflect.get(Object(flowCap), 'enabled')).toBe(false);
        expect(String(Reflect.get(Object(flowCap), 'reason'))).toContain('Meta Cloud');
      } finally {
        h.close();
      }
    });

    test('flag-off kill switch disables sync and send even on Meta Cloud', async () => {
      const { fetcher, calls } = makeFetch(() => Response.json({ messaging_product: 'whatsapp', messages: [{ id: 'wamid.NO' }] }));
      const metaClient = new MetaCloudApi({ config: metaConfig, fetch: fetcher, now: () => fixedNow });
      const h = makeTestHarness({ transportMode: 'meta-cloud', flowsEnabled: false, metaClient });
      try {
        const listRes = await h.app.request('/api/flows', { headers: ownerHeaders() });
        const listBody: unknown = await listRes.json();
        expect(listBody).toMatchObject({ enabled: false, available: false });

        const syncRes = await h.app.request('/api/flows/sync', { method: 'POST', headers: ownerHeaders() });
        expect(syncRes.status).toBe(503);
        const sendRes = await h.app.request(`/api/chats/${encodeURIComponent(chatId)}/flow`, {
          method: 'POST',
          headers: ownerHeaders('idem-flag-off'),
          body: JSON.stringify({ payload: { flowId: 'flow_1', body: 'Open', cta: 'Open' } }),
        });
        expect(sendRes.status).toBe(503);
        expect(calls.length).toBe(0);
      } finally {
        h.close();
      }
    });
  });

  describe('SendLedger routing & dedup', () => {
    test('rejects invalid/draft flows before any send and dedups valid sends through SendLedger', async () => {
      const { fetcher, calls } = makeFetch(() => Response.json({
        messaging_product: 'whatsapp',
        messages: [{ id: 'wamid.FLOWSENT1' }],
      }));
      const metaClient = new MetaCloudApi({ config: metaConfig, fetch: fetcher, now: () => fixedNow });
      const h = makeTestHarness({ transportMode: 'meta-cloud', flowsEnabled: true, metaClient });
      try {
        // Seed inbound message so Meta 24h window check passes.
        h.memoryStore.saveInboundMessageWithJob({
          id: 'wamid.IN1', chatId, sender: chatId, text: 'hi', timestamp: fixedNow - 5_000, isFromMe: false, type: 'text',
        }, { createJob: false });
        const store = h.memoryStore.getMetaFlowStore();
        store.applySync([
          {
            flowId: 'flow_pub', name: 'Published Intake', status: 'published', providerStatus: 'PUBLISHED',
            categories: ['LEAD_GENERATION'], validationErrors: [], structureValid: true, structureErrors: [],
            targetRecord: 'dossier', lastSyncedAt: fixedNow,
          },
          {
            flowId: 'flow_bad', name: 'Invalid Flow', status: 'published', providerStatus: 'PUBLISHED',
            categories: [], validationErrors: ['BROKEN'], structureValid: false,
            structureErrors: [{ field: 'validationErrors', message: 'Meta reported validation errors' }],
            lastSyncedAt: fixedNow,
          },
        ], fixedNow, true);

        // Unauthorized rejected.
        const unauth = await h.app.request(`/api/chats/${encodeURIComponent(chatId)}/flow`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'k-unauth' },
          body: JSON.stringify({ payload: { flowId: 'flow_pub', body: 'Fill form', cta: 'Start' } }),
        });
        expect(unauth.status).toBe(401);

        // Invalid structure rejected before any send intent or HTTP call.
        const badRes = await h.app.request(`/api/chats/${encodeURIComponent(chatId)}/flow`, {
          method: 'POST',
          headers: ownerHeaders('k-bad'),
          body: JSON.stringify({ payload: { flowId: 'flow_bad', body: 'Fill form', cta: 'Start' } }),
        });
        expect(badRes.status).toBe(409);
        expect(h.sendCalls.length).toBe(0);
        expect(calls.length).toBe(0);

        // Valid published flow sends once through SendLedger; replay dedups.
        const payload = { flowId: 'flow_pub', body: 'Fill form', cta: 'Start' };
        const res1 = await h.app.request(`/api/chats/${encodeURIComponent(chatId)}/flow`, {
          method: 'POST', headers: ownerHeaders('k-pub-1'), body: JSON.stringify({ payload }),
        });
        expect(res1.status).toBe(200);
        const body1: unknown = await res1.json();
        expect(Reflect.get(Object(body1), 'success')).toBe(true);
        const intentId = String(Reflect.get(Object(body1), 'intentId'));
        const intent = h.memoryStore.getSendLedger().getIntent(intentId);
        expect(intent?.actionKind).toBe('flow');
        expect(intent?.transportAccountId).toBe(phoneNumberId);
        expect(intent?.recipientBinding?.jid).toBe(chatId);

        const res2 = await h.app.request(`/api/chats/${encodeURIComponent(chatId)}/flow`, {
          method: 'POST', headers: ownerHeaders('k-pub-1'), body: JSON.stringify({ payload }),
        });
        expect(res2.status).toBe(200);
        expect(h.sendCalls.length).toBe(1);
        expect(calls.length).toBe(1);
      } finally {
        h.close();
      }
    });

    test('MetaCloudApi.sendFlow enforces 24h service window before calling fetch', async () => {
      const { fetcher, calls } = makeFetch(() => Response.json({ messaging_product: 'whatsapp', messages: [{ id: 'wamid.NO' }] }));
      const client = new MetaCloudApi({ config: metaConfig, fetch: fetcher, now: () => fixedNow });
      await rejects(() => client.sendFlow({
        to: recipient,
        payload: { flowId: 'flow_1', body: 'Open', cta: 'Open', mode: 'published', flowAction: 'navigate' },
        lastInboundAtMs: fixedNow - 25 * 60 * 60 * 1000,
      }), MetaCloudNotSentError);
      expect(calls.length).toBe(0);
    });
  });

  describe('nfm_reply parsing & deterministic bounded ingestion', () => {
    test('parses valid nfm_reply and rejects malformed/oversized response_json', () => {
      const validMsg = {
        type: 'interactive',
        interactive: {
          type: 'nfm_reply',
          nfm_reply: {
            name: 'flow',
            response_json: JSON.stringify({
              flow_token: 'tok_123',
              full_name: 'Nadia Hassan',
              guests: 4,
              confirm: true,
              nested: { ignore: 'me' },
            }),
          },
        },
      };
      const parsed = parseMetaFlowReply(validMsg);
      expect(parsed).not.toBeNull();
      expect(parsed?.flowToken).toBe('tok_123');
      expect(parsed?.fields.full_name).toBe('Nadia Hassan');
      expect(parsed?.fields.guests).toBe(4);
      expect(parsed?.fields.confirm).toBe(true);
      expect(parsed?.fields.nested).toBeUndefined();
      expect(parsed?.droppedFields).toBe(1);

      const oversized = {
        type: 'interactive',
        interactive: {
          type: 'nfm_reply',
          nfm_reply: {
            name: 'flow',
            response_json: JSON.stringify({ big: 'a'.repeat(META_FLOW_LIMITS.rawResponseMaxBytes + 100) }),
          },
        },
      };
      expect(parseMetaFlowReply(oversized)).toBeNull();
      expect(parseMetaFlowReply({ type: 'interactive', interactive: { type: 'nfm_reply', nfm_reply: { response_json: '{bad' } } })).toBeNull();
      expect(parseMetaFlowReply({ type: 'interactive', interactive: { type: 'nfm_reply', nfm_reply: { response_json: '["array"]' } } })).toBeNull();

      // Webhook parser emits flow_reply for valid nfm_reply, unsupported_content for malformed.
      const webhookPayload = {
        object: 'whatsapp_business_account',
        entry: [{
          id: wabaId,
          changes: [{
            field: 'messages',
            value: {
              metadata: { phone_number_id: phoneNumberId },
              messages: [
                { id: 'wamid.NFM1', from: recipient, timestamp: String(Math.floor(fixedNow / 1000)), ...validMsg },
                { id: 'wamid.NFMBAD', from: recipient, timestamp: String(Math.floor(fixedNow / 1000)),
                  type: 'interactive', interactive: { type: 'nfm_reply', nfm_reply: { response_json: 'not-json' } } },
              ],
            },
          }],
        }],
      };
      const result = parseMetaWebhookEvents(webhookPayload, { businessAccountId: wabaId, phoneNumberId });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const kinds = result.events.map((e: MetaCloudWebhookEvent) => e.kind);
      expect(kinds).toEqual(['flow_reply', 'unsupported_content']);
    });

    test('bounds field count and string lengths deterministically', () => {
      const many: Record<string, string> = {};
      for (let i = 0; i < META_FLOW_LIMITS.maxFields + 10; i++) {
        many[`field_${i}`] = `v${i}`;
      }
      many.long_text = 'x'.repeat(META_FLOW_LIMITS.fieldValueMax + 200);
      const parsed = parseMetaFlowReply({
        type: 'interactive',
        interactive: { type: 'nfm_reply', nfm_reply: { response_json: JSON.stringify(many) } },
      });
      expect(parsed).not.toBeNull();
      expect(Object.keys(parsed?.fields ?? {}).length).toBeLessThanOrEqual(META_FLOW_LIMITS.maxFields);
      expect((parsed?.droppedFields ?? 0)).toBeGreaterThanOrEqual(10);
      for (const value of Object.values(parsed?.fields ?? {})) {
        if (typeof value === 'string') expect(value.length).toBeLessThanOrEqual(META_FLOW_LIMITS.fieldValueMax);
      }
    });

    test('lands into dossier, lead, and booking deterministically; dedups; zero raw form values in logs', async () => {
      const memoryStore = new MemoryStore({ dbPath: ':memory:' });
      const salesPipeline = new SalesPipelineStore({ dbPath: ':memory:' });
      const store = memoryStore.getMetaFlowStore();
      const canary = 'SECRET_CANARY_FORM_VALUE_900';
      const logs: string[] = [];
      const origInfo = console.info;
      const origLog = console.log;
      console.info = (...args: unknown[]) => { logs.push(args.map(String).join(' ')); };
      console.log = (...args: unknown[]) => { logs.push(args.map(String).join(' ')); };
      try {
        store.applySync([
          {
            flowId: 'flow_dossier', name: 'Dossier Form', status: 'published', providerStatus: 'PUBLISHED',
            categories: [], validationErrors: [], structureValid: true, structureErrors: [],
            targetRecord: 'dossier', lastSyncedAt: fixedNow,
          },
          {
            flowId: 'flow_lead', name: 'Lead Form', status: 'published', providerStatus: 'PUBLISHED',
            categories: ['LEAD_GENERATION'], validationErrors: [], structureValid: true, structureErrors: [],
            targetRecord: 'lead', fieldMap: { company: 'Company', budget: 'Budget' }, lastSyncedAt: fixedNow,
          },
          {
            flowId: 'flow_booking', name: 'Booking Form', status: 'published', providerStatus: 'PUBLISHED',
            categories: ['APPOINTMENT_BOOKING'], validationErrors: [], structureValid: true, structureErrors: [],
            targetRecord: 'booking', lastSyncedAt: fixedNow,
          },
        ], fixedNow, true);

        const dossierOutcome = ingestMetaFlowSubmission({
          enabled: true,
          flowStore: store,
          memoryStore,
          salesPipeline,
          brandId,
          chatId,
          nativeMessageId: 'wamid.SUB1',
          flowId: 'flow_dossier',
          receivedAt: fixedNow,
          submission: {
            flowToken: 'tok_secret_1',
            fields: { full_name: 'Nadia Hassan', note: canary, _target: 'lead' },
            droppedFields: 0,
          },
        });
        expect(dossierOutcome.status).toBe('landed');
        expect(dossierOutcome.targetRecord).toBe('dossier');
        const dossier = memoryStore.getDossier(chatId);
        expect(dossier?.facts.some((f) => f.includes('full_name'))).toBe(true);
        // Duplicate messageId does not double-write.
        const dup = ingestMetaFlowSubmission({
          enabled: true, flowStore: store, memoryStore, salesPipeline, brandId, chatId,
          nativeMessageId: 'wamid.SUB1', flowId: 'flow_dossier', receivedAt: fixedNow + 1,
          submission: { fields: { full_name: 'Other' }, droppedFields: 0 },
        });
        expect(dup.status).toBe('duplicate');

        // Lead lands in CRM tag + sales pipeline + dossier.
        const leadOutcome = ingestMetaFlowSubmission({
          enabled: true, flowStore: store, memoryStore, salesPipeline, brandId, chatId,
          nativeMessageId: 'wamid.SUB2', flowId: 'flow_lead', receivedAt: fixedNow + 2,
          submission: { fields: { company: 'Acme Corp', budget: '5000' }, droppedFields: 0 },
        });
        expect(leadOutcome.status).toBe('landed');
        expect(leadOutcome.targetRecord).toBe('lead');
        expect(salesPipeline.getDeal(brandId, chatId)).not.toBeNull();
        expect(memoryStore.getCrmStore().getContactTags(chatId).some((t) => t.name === 'flow-lead')).toBe(true);

        // Booking lands deterministically with tag + dossier fact.
        const bookingOutcome = ingestMetaFlowSubmission({
          enabled: true, flowStore: store, memoryStore, salesPipeline, brandId, chatId,
          nativeMessageId: 'wamid.SUB3', flowId: 'flow_booking', receivedAt: fixedNow + 3,
          submission: { fields: { service: 'Consultation', preferred_date: '2026-12-30' }, droppedFields: 0 },
        });
        expect(bookingOutcome.status).toBe('landed');
        expect(bookingOutcome.targetRecord).toBe('booking');
        expect(memoryStore.getCrmStore().getContactTags(chatId).some((t) => t.name === 'flow-booking')).toBe(true);

        // Kill switch blocks ingestion without mutating dossier/tags.
        const disabledChat = '201119998888@s.whatsapp.net';
        const disabledOutcome = ingestMetaFlowSubmission({
          enabled: false, flowStore: store, memoryStore, salesPipeline, brandId, chatId: disabledChat,
          nativeMessageId: 'wamid.SUB4', flowId: 'flow_dossier', receivedAt: fixedNow + 4,
          submission: { fields: { full_name: 'Blocked User' }, droppedFields: 0 },
        });
        expect(disabledOutcome.status).toBe('disabled');
        expect(memoryStore.getDossier(disabledChat)).toBeUndefined();

        // Canary raw form value MUST NEVER appear in logs or submission audit rows.
        expect(logs.join('\n')).not.toContain(canary);
        expect(JSON.stringify(store.listSubmissions(50))).not.toContain(canary);
        expect(JSON.stringify(store.listSubmissions(50))).not.toContain('tok_secret_1');

        // Verify signed webhook delivery of nfm_reply via MetaCloudApi.handleWebhookPost.
        const signedBody = JSON.stringify({
          object: 'whatsapp_business_account',
          entry: [{
            id: wabaId,
            changes: [{
              field: 'messages',
              value: {
                metadata: { phone_number_id: phoneNumberId },
                messages: [{
                  id: 'wamid.SIGNEDNFM1', from: recipient, timestamp: String(Math.floor(fixedNow / 1000)),
                  type: 'interactive',
                  interactive: { type: 'nfm_reply', nfm_reply: { name: 'flow', response_json: JSON.stringify({ full_name: 'Signed User' }) } },
                }],
              },
            }],
          }],
        });
        const sig = 'sha256=' + createHmac('sha256', metaConfig.appSecret).update(signedBody).digest('hex');
        const received: MetaCloudWebhookEvent[] = [];
        const webhookApi = new MetaCloudApi({ config: metaConfig, now: () => fixedNow, onEvent: (ev) => { received.push(ev); } });
        const webhookResp = await webhookApi.handleWebhookPost(new Request('https://example.test/webhooks/meta', {
          method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature-256': sig }, body: signedBody,
        }));
        expect(webhookResp.status).toBe(200);
        expect(received.map((e) => e.kind)).toEqual(['flow_reply']);
      } finally {
        console.info = origInfo;
        console.log = origLog;
        memoryStore.close();
      }
    });
  });
});
