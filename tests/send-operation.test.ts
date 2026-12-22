import { afterEach, describe, expect, test } from 'bun:test';
import { GeminiClient } from '../src/ai/gemini-client';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { MemoryStore } from '../src/domain/memory-store';
import { SendIntentService } from '../src/domain/send-intent-service';
import type { SendIntentInput } from '../src/domain/send-ledger';
import { sendOperationView } from '../src/domain/send-operation';
import { workspaceAndOpsTools } from '../src/mcp/tools/workspace-and-ops';
import type { McpToolContext } from '../src/mcp/tool-registry';
import { TOOL_TIERS } from '../src/mcp/trifecta-guard';
import { createApiServer } from '../src/server/api';
import { SSEBroadcaster } from '../src/server/sse';
import { WhatsAppSocketClient } from '../src/transport/whatsapp-socket';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

// #209 / AC-14: durable, payload-free operation handles with queued-only cancel.

const stores: MemoryStore[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); });

const input = (overrides: Partial<SendIntentInput> = {}): SendIntentInput => ({
  sourceKind: 'ui',
  sourceId: `mutation-${crypto.randomUUID()}`,
  sourceRevision: 1,
  actionKind: 'text',
  chatId: '201111111111@s.whatsapp.net',
  text: 'Private message body',
  policyRevision: 1,
  ...overrides,
});

function setup() {
  const memoryStore = new MemoryStore({ dataDir: ':memory:' });
  stores.push(memoryStore);
  const sse = new SSEBroadcaster();
  const published: Array<{ event: string; data: unknown }> = [];
  const delivery = new SendIntentService({
    memoryStore,
    sendText: async () => ({ messageId: 'native-1' }),
    publish: (event, data) => published.push({ event, data }),
  });
  const server = createApiServer({
    memoryStore,
    whatsappClient: new WhatsAppSocketClient(),
    moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memoryStore),
    sse,
    sendIntents: delivery,
  });
  return { memoryStore, delivery, server, published, ledger: memoryStore.getSendLedger() };
}

function tool(name: string) {
  const found = workspaceAndOpsTools.find((definition) => definition.name === name);
  if (!found) throw new Error(`missing tool ${name}`);
  return found;
}

describe('#209 operation view', () => {
  test('carries state and history but never the message payload', () => {
    const { ledger } = setup();
    const intent = ledger.createIntent(input());
    const view = sendOperationView(ledger, intent.id);
    expect(view).toMatchObject({ id: intent.id, kind: 'send_intent', state: 'queued', terminal: false, cancellable: true, actionKind: 'text' });
    expect(JSON.stringify(view)).not.toContain('Private message body');
  });

  test('team intents and unknown ids are not exposed', () => {
    const { ledger } = setup();
    const queued = ledger.createIntent(input());
    const asTeam = {
      getIntent: (id: string) => { const row = ledger.getIntent(id); return row ? { ...row, sourceKind: 'team' as const } : undefined; },
      getAttempts: (id: string) => ledger.getAttempts(id),
      getEvents: (id: string) => ledger.getEvents(id),
    };
    expect(sendOperationView(asTeam, queued.id)).toBeUndefined();
    expect(sendOperationView(ledger, 'nope')).toBeUndefined();
  });
});

describe('#209 queued-only cancel', () => {
  test('a queued operation cancels, records why, and notifies the cockpit', () => {
    const { ledger, delivery, published } = setup();
    const intent = ledger.createIntent(input());
    expect(delivery.cancelQueued(intent.id).cancelled).toBe(true);
    const view = sendOperationView(ledger, intent.id);
    expect(view).toMatchObject({ state: 'superseded', terminal: true, cancellable: false });
    expect(view?.events.at(-1)).toMatchObject({ fromState: 'queued', toState: 'superseded', reason: 'cancelled_by_owner' });
    expect(published.at(-1)).toMatchObject({ event: 'send_intent', data: { id: intent.id, state: 'superseded' } });
  });

  test('a sent operation cannot be cancelled', async () => {
    const { ledger, delivery } = setup();
    const result = await delivery.sendText(input());
    expect(['accepted', 'delivered', 'read']).toContain(result.intent.state);
    const cancel = delivery.cancelQueued(result.intent.id);
    expect(cancel.cancelled).toBe(false);
    expect(ledger.getIntent(result.intent.id)?.state).toBe(result.intent.state);
  });

  test('a claimed (attempting) operation cannot be cancelled', () => {
    const { ledger, delivery } = setup();
    const intent = ledger.createIntent(input());
    expect(ledger.claim(intent.id, 'worker-1')).toBeDefined();
    expect(delivery.cancelQueued(intent.id)).toMatchObject({ cancelled: false, intent: { state: 'attempting' } });
  });
});

describe('#209 REST and MCP parity', () => {
  test('GET by id, cancel requires confirm, second cancel is refused with the current view', async () => {
    const { ledger, server } = setup();
    const intent = ledger.createIntent(input());
    const got = await server.request(`/api/send-intents/${intent.id}`);
    expect(got.status).toBe(200);
    expect(await got.json()).toMatchObject({ operation: { id: intent.id, state: 'queued', cancellable: true } });
    expect((await server.request('/api/send-intents/missing')).status).toBe(404);

    const post = (body: unknown) => server.request(`/api/send-intents/${intent.id}/cancel`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    expect((await post({})).status).toBe(400);
    const cancelled = await post({ confirm: true });
    expect(cancelled.status).toBe(200);
    expect(await cancelled.json()).toMatchObject({ success: true, operation: { state: 'superseded' } });
    const again = await post({ confirm: true });
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ code: 'not_cancellable', operation: { state: 'superseded' } });
  });

  test('MCP tools read and cancel the same operation, with tiers registered', async () => {
    const { ledger, delivery, memoryStore } = setup();
    const intent = ledger.createIntent(input());
    const ctx: McpToolContext = {
      memoryStore,
      moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memoryStore),
      whatsappClient: new WhatsAppSocketClient(),
      getDelivery: () => delivery,
    };
    expect(await tool('whatsapp_get_operation').handler({ operationId: intent.id }, ctx)).toMatchObject({ operation: { state: 'queued' } });
    let refused: unknown;
    try {
      await tool('whatsapp_cancel_operation').handler({ operationId: intent.id, confirm: false }, ctx);
    } catch (error) {
      refused = error;
    }
    expect(refused instanceof Error ? refused.message : '').toContain('confirm');
    expect(await tool('whatsapp_cancel_operation').handler({ operationId: intent.id, confirm: true }, ctx))
      .toMatchObject({ cancelled: true, operation: { state: 'superseded' } });
    expect(TOOL_TIERS.whatsapp_get_operation?.tier).toBe('read');
    expect(TOOL_TIERS.whatsapp_cancel_operation?.tier).toBe('mutate');
  });
});
