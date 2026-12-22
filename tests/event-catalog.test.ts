import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import {
  EVENT_CATALOG,
  CATALOG_EVENT_NAMES,
  buildCatalogEnvelope,
  catalogSampleData,
  isCatalogEvent,
  mapBaileysPairingState,
  mapBaileysReceipt,
  mapLabelAssociationChanged,
  mapLabelCreated,
  mapLabelUpdated,
  mapMetaStatusEvent,
  mapMetaTemplateEvent,
  validateCatalogData,
} from '../src/domain/event-catalog';
import { WEBHOOK_EVENTS } from '../src/crm/types';
import { normalizeWebhookEvents } from '../src/crm/webhook-dispatcher';
import { CrmStore } from '../src/crm/crm-store';
import { SSEBroadcaster } from '../src/server/sse';
import { parseMetaWebhookEvents } from '../src/transport/meta-cloud-api';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

const T0 = 1_700_000_000_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function recordField(value: unknown, field: string): Record<string, unknown> {
  if (!isRecord(value) || !isRecord(value[field])) throw new Error(`expected record field ${field}`);
  return value[field];
}

function stringField(value: unknown, field: string): string {
  if (!isRecord(value) || typeof value[field] !== 'string') throw new Error(`expected string field ${field}`);
  return value[field];
}
const tick = () => new Promise<void>((resolve) => queueMicrotask(resolve));

describe('#492 transport event catalog', () => {
  test('catalog is the single source of truth for webhook events', () => {
    expect([...WEBHOOK_EVENTS]).toEqual([...CATALOG_EVENT_NAMES]);
    for (const legacy of [
      'message.received', 'message.sent', 'contact.created', 'contact.stage_changed',
      'contact.tagged', 'automation.triggered', 'conversation.status_changed',
      'conversation.assigned', 'conversation.reopened',
    ]) expect(isCatalogEvent(legacy)).toBe(true);
    for (const added of [
      'connection.state_changed', 'connection.qr_updated', 'message.receipt_updated',
      'message.status_changed', 'template.status_changed', 'presence.updated', 'call.received',
    ]) expect(isCatalogEvent(added)).toBe(true);
    // #495 landed edit/delete awareness with live Baileys emitters.
    expect(isCatalogEvent('message.edited')).toBe(true);
    expect(isCatalogEvent('message.deleted')).toBe(true);
  });

  test('every catalog event has version, description, sources, schema and a valid sample', () => {
    expect(EVENT_CATALOG.map((e) => e.name)).toEqual([...CATALOG_EVENT_NAMES]);
    for (const entry of EVENT_CATALOG) {
      expect(entry.version).toBe(1);
      expect(entry.description.length).toBeGreaterThan(10);
      expect(entry.sources.length).toBeGreaterThan(0);
      expect(entry.fields.length).toBeGreaterThan(0);
      expect(validateCatalogData(entry.name, catalogSampleData(entry.name)).ok).toBe(true);
    }
  });

  test('envelope is additive: legacy fields stay, version/occurredAt/source/data are added', () => {
    const envelope = buildCatalogEnvelope(
      'contact.tagged', { chatId: '123@s.whatsapp.net', tag: 'vip' },
      { source: 'crm', occurredAtMs: T0 },
    );
    expect(envelope.event).toBe('contact.tagged');
    expect(envelope.version).toBe(1);
    expect(envelope.occurredAt).toBe(new Date(T0).toISOString());
    expect(envelope.source).toBe('crm');
    expect(envelope.chatId).toBe('123@s.whatsapp.net');
    expect(envelope.tag).toBe('vip');
    expect(envelope.data).toEqual({ chatId: '123@s.whatsapp.net', tag: 'vip' });
  });

  test('envelope strips secret-shaped fields and never carries QR or pairing codes', () => {
    const envelope = buildCatalogEnvelope(
      'connection.qr_updated',
      { pairing: 'qr', qrDataUrl: ['data:image/png;base64', 'SECRET'].join(','), accessToken: ['to', 'k'].join(''), nested: { apiKey: ['k'].join(''), ok: 1 } },
      { source: 'baileys', occurredAtMs: T0 },
    );
    const serialized = JSON.stringify(envelope);
    expect(serialized).not.toContain('SECRET');
    expect(serialized).not.toContain('tok');
    expect(serialized).not.toContain('apiKey');
    expect(serialized).not.toContain('qrDataUrl');
  });

  test('unknown event names are rejected by endpoint validation', () => {
    expect(normalizeWebhookEvents(['connection.state_changed'])).toEqual(['connection.state_changed']);
    expect(normalizeWebhookEvents(['presence.updated', 'call.received'])).toEqual(['presence.updated', 'call.received']);
    expect(normalizeWebhookEvents(['bogus.event'])).toBeNull();
    expect(normalizeWebhookEvents(['message.received', 'nope'])).toBeNull();
    expect(normalizeWebhookEvents([])).toBeNull();
  });

  test('per-endpoint filtering: subscribed endpoint enqueues, unsubscribed does not; log carries version', async () => {
    const store = new CrmStore(new Database(':memory:'));
    const sub = store.createWebhook('https://example.com/sub', ['message.receipt_updated']).endpoint;
    store.createWebhook('https://example.com/other', ['contact.tagged']);
    const logs = store.enqueueWebhookEvent(
      'message.receipt_updated',
      { chatId: '1@s.whatsapp.net', messageId: 'm1', receipt: 'read' },
      { now: T0, source: 'baileys' },
    );
    expect(logs.length).toBe(1);
    expect(logs[0]?.endpointId).toBe(sub.id);
    expect(logs[0]?.payload?.version).toBe(1);
    expect(logs[0]?.payload?.source).toBe('baileys');
    expect(logs[0]?.payload?.receipt).toBe('read');
    const [stored] = store.listWebhookDeliveries(sub.id);
    expect(stored?.payload?.version).toBe(1);
    expect(stored?.payload?.occurredAt).toBe(new Date(T0).toISOString());
    await tick();
  });

  test('legacy event payloads keep their fields through the outbox (backward compat)', () => {
    const store = new CrmStore(new Database(':memory:'));
    store.createWebhook('https://example.com/hook', ['contact.tagged']);
    const [log] = store.enqueueWebhookEvent('contact.tagged', { chatId: '123', tag: 'vip' }, { now: T0 });
    expect(log?.payload?.chatId).toBe('123');
    expect(log?.payload?.tag).toBe('vip');
    expect(log?.payload?.data).toEqual({ chatId: '123', tag: 'vip' });
    expect(log?.payload?.version).toBe(1);
  });

  test('invalid catalog payloads fail closed at enqueue', () => {
    const store = new CrmStore(new Database(':memory:'));
    store.createWebhook('https://example.com/hook', ['message.receipt_updated']);
    const logs = store.enqueueWebhookEvent('message.receipt_updated', { chatId: '1' }, { now: T0 });
    expect(logs).toEqual([]);
  });

  test('SSE parity: catalog emission reaches SSE subscribers with the same envelope', async () => {
    const store = new CrmStore(new Database(':memory:'));
    store.createWebhook('https://example.com/hook', ['connection.state_changed']);
    const sse = new SSEBroadcaster();
    const seen: unknown[] = [];
    sse.subscribe((msg) => seen.push(msg));
    store.onCatalogEvent = (envelope) => sse.broadcast(envelope.event, envelope);
    store.enqueueWebhookEvent('connection.state_changed', { state: 'open', rawState: 'connected' }, { now: T0, source: 'baileys' });
    await tick();
    expect(seen.length).toBe(1);
    const msg = seen[0];
    expect(stringField(msg, 'event')).toBe('connection.state_changed');
    const msgData = recordField(msg, 'data');
    expect(msgData.version).toBe(1);
    expect(msgData.state).toBe('open');
    expect(msgData.source).toBe('baileys');
  });

  test('Baileys pairing states map to connection catalog events without leaking credentials', () => {
    expect(mapBaileysPairingState({ state: 'connected' })).toEqual([
      { event: 'connection.state_changed', data: { state: 'open', rawState: 'connected', egress: 'direct' } },
    ]);
    expect(mapBaileysPairingState({ state: 'connecting' })).toEqual([
      { event: 'connection.state_changed', data: { state: 'connecting', rawState: 'connecting', egress: 'direct' } },
    ]);
    const qr = mapBaileysPairingState({ state: 'qr_ready', qrDataUrl: 'data:secret' });
    expect(qr.map((e) => e.event)).toEqual(['connection.state_changed', 'connection.qr_updated']);
    expect(JSON.stringify(qr)).not.toContain('secret');
    const pairing = mapBaileysPairingState({ state: 'pairing_code_ready', pairingCode: '1234-5678' });
    expect(pairing[1]?.data).toEqual({ pairing: 'pairing_code', state: 'pairing_code_ready' });
    expect(JSON.stringify(pairing)).not.toContain('1234');
    expect(mapBaileysPairingState({ state: 'failed' })[0]?.data).toEqual(
      { state: 'close', rawState: 'failed', reason: 'failed', egress: 'direct' },
    );
    expect(mapBaileysPairingState({ state: 'disconnected' })[0]?.data).toEqual(
      { state: 'close', rawState: 'disconnected', reason: 'disconnected', egress: 'direct' },
    );
  });

  test('Baileys receipts map to receipt/status catalog events, played preserved', () => {
    expect(mapBaileysReceipt({ chatId: '1', messageId: 'm', receipt: 'delivered' })).toEqual({
      event: 'message.receipt_updated', data: { chatId: '1', messageId: 'm', receipt: 'delivered' },
    });
    expect(mapBaileysReceipt({ chatId: '1', messageId: 'm', receipt: 'played' })?.data.receipt).toBe('played');
    expect(mapBaileysReceipt({ chatId: '1', messageId: 'm', receipt: 'sent' })).toEqual({
      event: 'message.status_changed', data: { chatId: '1', messageId: 'm', status: 'sent' },
    });
  });

  test('Meta statuses and template webhooks map to catalog events from parsed fixtures', () => {
    const parsed = parseMetaWebhookEvents({
      object: 'whatsapp_business_account',
      entry: [{
        id: 'waba-1',
        changes: [
          { field: 'messages', value: { metadata: { phone_number_id: 'phone-1' }, statuses: [
            { id: 'wamid.1', recipient_id: '201001234567', status: 'delivered' },
            { id: 'wamid.2', recipient_id: '201001234567', status: 'failed', errors: [{ code: 131047, title: 'x' }] },
          ] } },
          { field: 'message_template_status_update', value: {
            message_template_name: 'order_update', message_template_language: 'en_US',
            event: 'APPROVED', message_template_id: 42,
          } },
          { field: 'message_template_quality_update', value: {
            message_template_name: 'order_update', message_template_language: 'en_US',
            new_quality_score: 'GREEN', previous_quality_score: 'YELLOW',
          } },
        ],
      }],
    }, { businessAccountId: 'waba-1', phoneNumberId: 'phone-1' });
    if (!parsed.ok) throw new Error('fixture must parse');
    const mapped = parsed.events.map((event) =>
      event.kind === 'receipt' || event.kind === 'delivery_failed'
        ? mapMetaStatusEvent(event)
        : event.kind === 'template_status_update' || event.kind === 'template_quality_update'
          ? mapMetaTemplateEvent(event)
          : null,
    ).filter(Boolean);
    expect(mapped.length).toBe(4);
    expect(mapped[0]).toEqual({
      event: 'message.status_changed',
      data: { chatId: '201001234567@s.whatsapp.net', messageId: 'wamid.1', status: 'delivered' },
    });
    const failed = mapped[1];
    const failedData = recordField(failed, 'data');
    expect(failedData.status).toBe('failed');
    const error = recordField(failedData, 'error');
    expect(error.code).toBe(131047);
    expect(typeof error.classification).toBe('string');
    expect(JSON.stringify(failed)).not.toContain('accessToken');
    expect(mapped[2]).toEqual({
      event: 'template.status_changed',
      data: {
        templateName: 'order_update', languageCode: 'en_US', change: 'status',
        providerStatus: 'APPROVED', providerTemplateId: '42',
      },
    });
    const qualityData = recordField(mapped[3], 'data');
    expect(qualityData.change).toBe('quality');
    expect(qualityData.qualityScore).toBe('GREEN');
    expect(qualityData.previousQualityScore).toBe('YELLOW');
  });

  test('interactive lifecycle events map prompt dispatch and tap outcomes', async () => {
    const { mapInteractivePromptSent, mapInteractiveSelection } = await import('../src/domain/event-catalog');
    expect(mapInteractivePromptSent({
      chatId: '1', promptIntentId: 'i1', promptMessageId: 'wamid.p', deliveryMode: 'native',
      promptKind: 'buttons', choiceCount: 2, state: 'accepted',
    })).toEqual({
      event: 'interactive.prompt_sent',
      data: { chatId: '1', promptIntentId: 'i1', promptMessageId: 'wamid.p', deliveryMode: 'native', promptKind: 'buttons', choiceCount: 2, state: 'accepted' },
    });
    expect(mapInteractiveSelection('1', 'wamid.tap', {
      status: 'matched', tapKind: 'button_reply', selectedId: 'green', selectedTitle: 'Green',
      promptMessageId: 'wamid.p', promptIntentId: 'i1',
    }).event).toBe('interactive.selection_matched');
    const rejected = mapInteractiveSelection('1', 'wamid.tap', {
      status: 'stale_prompt', tapKind: 'button_reply', selectedId: 'green', selectedTitle: 'Green',
      promptMessageId: 'wamid.p', promptIntentId: 'i1',
    });
    expect(rejected.event).toBe('interactive.selection_rejected');
    expect(rejected.data.status).toBe('stale_prompt');
    expect(isCatalogEvent('interactive.prompt_sent')).toBe(true);
    expect(isCatalogEvent('interactive.selection_matched')).toBe(true);
    expect(isCatalogEvent('interactive.selection_rejected')).toBe(true);
  });

  test('ledger surfaces tap outcomes: matched once, then stale; unoffered choice is unknown', async () => {
    const { SendLedger } = await import('../src/domain/send-ledger');
    const { mapInteractiveSelection } = await import('../src/domain/event-catalog');
    const db = new Database(':memory:');
    const ledger = new SendLedger(db);
    const recipient = { brandId: 'brand', jid: '201000001234@s.whatsapp.net', aliasId: 'alias', contactId: 'contact', rawContactId: 'raw', identityVersion: 1 };
    const payload = { kind: 'buttons' as const, body: 'Select a color', buttons: [{ id: 'green', title: 'Green' }] };
    const intent = ledger.createIntent({
      sourceKind: 'ui', sourceId: 'owner-request', sourceRevision: 1, actionKind: 'interactive',
      text: payload.body, chatId: recipient.jid, interactive: payload, transportAccountId: '123456789',
      recipientBinding: recipient, policyRevision: 1,
    }, T0);
    const claimed = ledger.claim(intent.id, 'worker', T0 + 100);
    if (!claimed || !ledger.tryMarkNetworkStarted(intent.id, claimed.attempt.id, T0 + 200)) throw new Error('claim failed');
    ledger.accepted(intent.id, claimed.attempt.id, 'wamid.prompt', T0 + 300);
    const outcomes: string[] = [];
    const onSelection = (selection: { status: string }) => outcomes.push(selection.status);
    const reply = {
      nativePromptId: 'wamid.prompt', transportAccountId: '123456789', recipient,
      receivedAt: T0 + 3000, providerTimestamp: T0 + 2900,
      tap: { tapKind: 'button_reply' as const, selectedId: 'yellow', selectedTitle: 'Yellow' },
    };
    expect(ledger.consumeInteractiveReply(reply, undefined, onSelection)).toBeUndefined();
    expect(outcomes).toEqual(['unknown_selection']);
    const matched = ledger.consumeInteractiveReply(
      { ...reply, tap: { tapKind: 'button_reply' as const, selectedId: 'green', selectedTitle: 'Echo' } },
      undefined, onSelection,
    );
    expect(matched?.status).toBe('matched');
    expect(outcomes).toEqual(['unknown_selection', 'matched']);
    expect(ledger.consumeInteractiveReply(reply, undefined, onSelection)).toBeUndefined();
    expect(outcomes).toEqual(['unknown_selection', 'matched', 'stale_prompt']);
    // Binding mismatches never surface an outcome.
    expect(ledger.consumeInteractiveReply({ ...reply, transportAccountId: '44444' }, undefined, onSelection)).toBeUndefined();
    expect(outcomes.length).toBe(3);
    const emission = mapInteractiveSelection(recipient.jid, 'wamid.tap', {
      status: 'unknown_selection', tapKind: 'button_reply', selectedId: 'yellow', selectedTitle: 'Yellow',
      promptMessageId: 'wamid.prompt', promptIntentId: intent.id,
    });
    expect(validateCatalogData('interactive.selection_rejected', emission.data).ok).toBe(true);
  });

  test('prompt acceptance emits interactive.prompt_sent through the outbox (native and numbered)', async () => {
    const { MemoryStore } = await import('../src/domain/memory-store');
    const { SendIntentService } = await import('../src/domain/send-intent-service');
    const store = new MemoryStore({ dataDir: ':memory:', dbPath: ':memory:' });
    try {
      const crm = store.getCrmStore();
      const { endpoint } = crm.createWebhook('https://example.com/hook', ['interactive.prompt_sent']);
      const seen: string[] = [];
      crm.onCatalogEvent = (envelope) => seen.push(envelope.event);
      const service = new SendIntentService({
        memoryStore: store,
        sendText: async () => ({ messageId: 'wamid.numbered' }),
      });
      const result = await service.sendInteractive({
        sourceKind: 'mcp', sourceId: 'prompt-1', sourceRevision: 1, actionKind: 'interactive',
        chatId: '201001234567@s.whatsapp.net', text: 'Pick one',
        interactive: { kind: 'buttons', body: 'Pick one', buttons: [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }] },
        policyRevision: 1,
      });
      expect(result.interactiveDelivery).toBe('text_fallback');
      expect(result.intent.state).toBe('accepted');
      expect(result.intent.interactiveFallback).toEqual({ kind: 'buttons', choiceCount: 2 });
      const deliveries = crm.listWebhookDeliveries(endpoint.id);
      expect(deliveries.length).toBe(1);
      expect(deliveries[0]?.event).toBe('interactive.prompt_sent');
      expect(deliveries[0]?.payload?.deliveryMode).toBe('numbered');
      expect(deliveries[0]?.payload?.source).toBe('baileys');
      expect(deliveries[0]?.payload?.promptMessageId).toBe('wamid.numbered');
      await tick();
      // #504: acceptance also emits the uniform `message.sent` dispatch
      // event; the endpoint above stays filtered to prompt_sent only.
      expect(seen).toEqual(['interactive.prompt_sent', 'message.sent']);
    } finally {
      store.close();
    }
  });

  test('presence and call definitions validate sibling-lane payloads', () => {
    expect(validateCatalogData('presence.updated', { chatId: '1', presence: 'composing' }).ok).toBe(true);
    expect(validateCatalogData('presence.updated', { chatId: '1', presence: 'bogus' }).ok).toBe(false);
    expect(validateCatalogData('call.received', { chatId: '1', callId: 'c1', isVideo: false }).ok).toBe(true);
    expect(validateCatalogData('call.received', { chatId: '1' }).ok).toBe(false);
  });

  test('#304 executive contract events carry metadata only, never contract text', async () => {
    const { mapContractUpdated, mapTaskEscalated } = await import('../src/domain/event-catalog');
    const updated = mapContractUpdated({
      chatId: '201111104875@s.whatsapp.net', taskKey: 'command:ceo:1', revision: 2, previousRevision: 1,
      changedFields: ['dueAt', 'criticality'], criticality: 'high', authority: 'needs_ceo_approval',
    });
    expect(updated.event).toBe('executive.contract_updated');
    expect(validateCatalogData('executive.contract_updated', updated.data).ok).toBe(true);
    expect(Object.keys(updated.data).toSorted()).toEqual(
      ['authority', 'changedFields', 'chatId', 'criticality', 'previousRevision', 'revision', 'taskKey'],
    );

    const escalated = mapTaskEscalated({
      chatId: '201111104875@s.whatsapp.net', taskKey: 'command:ceo:1', cause: 'contract_overdue',
      nudgeCount: 0, criticality: 'high', revision: 2,
    });
    expect(escalated.event).toBe('executive.task_escalated');
    expect(validateCatalogData('executive.task_escalated', escalated.data).ok).toBe(true);
    expect(validateCatalogData('executive.task_escalated', { chatId: '1', taskKey: 't', cause: 'bogus' }).ok).toBe(false);
    expect(validateCatalogData('executive.contract_updated', { chatId: '1', taskKey: 't' }).ok).toBe(false);

    const contractLess = mapTaskEscalated({
      chatId: '201111104875@s.whatsapp.net', taskKey: 'legacy-1', cause: 'nudges_exhausted',
      nudgeCount: 4, criticality: null, revision: null,
    });
    expect(contractLess.data.criticality).toBe('none');
    expect(validateCatalogData('executive.task_escalated', contractLess.data).ok).toBe(true);
  });

  test('#502: label events validate and map from sync changes', () => {
    expect(isCatalogEvent('label.created')).toBe(true);
    expect(isCatalogEvent('label.updated')).toBe(true);
    expect(isCatalogEvent('label.association_changed')).toBe(true);
    expect(validateCatalogData('label.created', { labelId: '7', name: 'VIP' }).ok).toBe(true);
    expect(validateCatalogData('label.created', { name: 'VIP' }).ok).toBe(false);
    expect(validateCatalogData('label.updated', { labelId: '7', change: 'renamed', name: 'Gold' }).ok).toBe(true);
    expect(validateCatalogData('label.updated', { labelId: '7', change: 'exploded' }).ok).toBe(false);
    expect(validateCatalogData('label.association_changed', { chatId: '1', labelId: '7', change: 'added' }).ok).toBe(true);
    expect(validateCatalogData('label.association_changed', { labelId: '7', change: 'added' }).ok).toBe(false);

    expect(mapLabelCreated({ labelId: '7', name: 'VIP', tagId: 't1' })).toEqual({
      event: 'label.created',
      data: { labelId: '7', name: 'VIP', tagId: 't1' },
    });
    expect(mapLabelUpdated({ labelId: '7', name: 'Gold', previousName: 'VIP', change: 'renamed' })).toEqual({
      event: 'label.updated',
      data: { labelId: '7', name: 'Gold', previousName: 'VIP', change: 'renamed' },
    });
    expect(mapLabelAssociationChanged({ chatId: '1@s.whatsapp.net', labelId: '7', change: 'removed' })).toEqual({
      event: 'label.association_changed',
      data: { chatId: '1@s.whatsapp.net', labelId: '7', change: 'removed' },
    });
    for (const emission of [
      mapLabelCreated({ labelId: '7', name: 'VIP' }),
      mapLabelUpdated({ labelId: '7', change: 'deleted' }),
      mapLabelAssociationChanged({ chatId: '1', labelId: '7', change: 'added' }),
    ]) {
      expect(validateCatalogData(emission.event, emission.data).ok).toBe(true);
    }
  });

  test('API rejects unknown event names, serves the catalog, and tests with a catalog sample', async () => {
    const { MemoryStore } = await import('../src/domain/memory-store');
    const { ModeratorAgent } = await import('../src/ai/moderator-agent');
    const { createApiServer } = await import('../src/server/api');
    const store = new MemoryStore({ dataDir: ':memory:', dbPath: ':memory:' });
    const app = createApiServer({
      memoryStore: store,
      moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub({ generateContent: async () => { throw new Error('no model in test'); } }), store),
      sse: new SSEBroadcaster(),
    });
    const bad = await app.request('/api/crm/webhooks', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com/hook', events: ['bogus.event'] }),
    });
    expect(bad.status).toBe(400);
    const created = await app.request('/api/crm/webhooks', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com/hook', events: ['connection.state_changed'] }),
    });
    expect(created.status).toBe(201);
    const createdBody: unknown = await created.json();
    const webhookId = stringField(recordField(createdBody, 'webhook'), 'id');
    const list = await app.request('/api/crm/webhooks');
    const listBody: unknown = await list.json();
    if (!isRecord(listBody) || !Array.isArray(listBody.catalog)) throw new Error('expected catalog array');
    const catalogNames = listBody.catalog.map((e: unknown) => stringField(e, 'name'));
    expect(catalogNames).toContain('template.status_changed');
    expect(listBody.catalog.every((e: unknown) => stringField(e, 'description').length > 10)).toBe(true);
    const badTest = await app.request(`/api/crm/webhooks/${webhookId}/test`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: 'bogus.event' }),
    });
    expect(badTest.status).toBe(400);
    const badPatch = await app.request(`/api/crm/webhooks/${webhookId}/events`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ events: ['nope'] }),
    });
    expect(badPatch.status).toBe(400);
    const patched = await app.request(`/api/crm/webhooks/${webhookId}/events`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ events: ['message.status_changed'] }),
    });
    expect(patched.status).toBe(200);
    store.close();
  });

  test('MCP webhook tools describe and enforce the catalog', async () => {
    const { crmExtendedTools } = await import('../src/mcp/tools/crm-extended');
    const create = crmExtendedTools.find((t) => t.name === 'whatsapp_create_webhook');
    const eventsSchema = recordField(recordField(create?.inputSchema, 'properties'), 'events');
    const enumValues = recordField(eventsSchema, 'items').enum;
    if (!Array.isArray(enumValues)) throw new Error('expected events enum');
    expect(enumValues).toContain('connection.qr_updated');
    expect(enumValues).toContain('call.received');
    expect(crmExtendedTools.some((t) => t.name === 'whatsapp_test_webhook')).toBe(true);
    expect(crmExtendedTools.some((t) => t.name === 'whatsapp_update_webhook_events')).toBe(true);
  });

  test('endpoint event updates accept exactly catalog names', () => {
    const store = new CrmStore(new Database(':memory:'));
    const { endpoint } = store.createWebhook('https://example.com/hook', ['contact.tagged']);
    const updated = store.updateWebhookEvents(endpoint.id, ['connection.state_changed', 'template.status_changed']);
    expect(updated?.events).toEqual(['connection.state_changed', 'template.status_changed']);
    expect(store.updateWebhookEvents('missing', ['contact.tagged'])).toBeNull();
  });
});
