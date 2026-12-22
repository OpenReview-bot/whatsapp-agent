import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, it } from 'bun:test';
import { MemoryStore } from '../src/domain/memory-store';
import { GeminiClient } from '../src/ai/gemini-client';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { isRecord } from '../src/domain/sqlite-values';
import { settingsTools } from '../src/mcp/tools/settings';
import type { McpToolContext } from '../src/mcp/tool-registry';
import { createApiServer } from '../src/server/api';
import { SSEBroadcaster } from '../src/server/sse';
import { SendIntentService } from '../src/domain/send-intent-service';
import { WhatsAppSocketClient } from '../src/transport/whatsapp-socket';
import type { MetaPhoneHealth } from '../src/transport/meta-error';
import {
  DEFAULT_OUTBOUND_POLICY, META_TIER_WARN_FRACTION, OutboundBudgetStore, OutboundGate, metaAccountKey, metaTierUsage,
} from '../src/domain/outbound-budget';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

/** #719: on Meta Cloud the number health mirrors Meta's messaging tier beside the local ledger. */

const T0 = 1_700_000_000_000;
const HOUR = 3_600_000;
const META = metaAccountKey('1234567890');

function gateWith() {
  const store = new OutboundBudgetStore(new Database(':memory:'));
  const gate = new OutboundGate({ store, policy: () => ({ ...DEFAULT_OUTBOUND_POLICY, enabled: true }), hasPriorInbound: () => true });
  return { store, gate };
}

const dispatch = (gate: OutboundGate, chat: string, key: string, at: number, sendClass: 'initiated' | 'reply' = 'initiated') =>
  gate.recordDispatch({ accountKey: META, intentKey: key, chatId: `${chat}@s.whatsapp.net`, sendClass, now: at });

const outboundOf = (value: unknown): Record<string, unknown> => {
  if (!isRecord(value) || !isRecord(value.outbound)) throw new Error('Expected outbound health');
  return value.outbound;
};
const tierOf = (value: unknown): Record<string, unknown> => {
  const outbound = outboundOf(value);
  if (!isRecord(outbound.metaTier)) throw new Error('Expected a Meta tier view');
  return outbound.metaTier;
};

describe('Meta tier usage', () => {
  it('counts distinct chats started in the last 24 hours, not messages or replies', () => {
    const { gate } = gateWith();
    dispatch(gate, '201000000001', 'a', T0);
    dispatch(gate, '201000000001', 'b', T0 + 1);
    dispatch(gate, '201000000002', 'c', T0 + 2);
    dispatch(gate, '201000000003', 'd', T0 + 3, 'reply');
    dispatch(gate, '201000000004', 'old', T0 - 25 * HOUR);
    const health = gate.health(META, T0 + HOUR, { state: 'reported', limit: { kind: 'tier', perDay: 250 } });
    expect(health.metaTier).toEqual({ state: 'reported', limitPerDay: 250, unlimited: false, initiatedChatsDay: 2, remainingDay: 248, nearLimit: false });
  });

  it('warns near the tier and never reports a tier it did not read', () => {
    expect(metaTierUsage({ state: 'reported', limit: { kind: 'tier', perDay: 10 } }, 10 * META_TIER_WARN_FRACTION).nearLimit).toBe(true);
    expect(metaTierUsage({ state: 'reported', limit: { kind: 'unlimited' } }, 9_999)).toMatchObject({ unlimited: true, remainingDay: null, nearLimit: false });
    expect(metaTierUsage({ state: 'unavailable', limit: { kind: 'tier', perDay: 1000 } }, 1)).toMatchObject({ state: 'unavailable', limitPerDay: null });
    expect(metaTierUsage(undefined, 1)).toMatchObject({ state: 'unavailable', limitPerDay: null, remainingDay: null });
  });

  it('adds no tier view to the Baileys number', () => {
    const { gate } = gateWith();
    expect(gate.health('baileys:default', T0, { state: 'reported', limit: { kind: 'tier', perDay: 250 } }).metaTier).toBeUndefined();
  });
});

const stores: MemoryStore[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); });

const phoneHealth = (over: Partial<MetaPhoneHealth> = {}): MetaPhoneHealth => ({
  qualityRating: 'GREEN', messagingLimit: { kind: 'tier', perDay: 1000 }, messagingLimitState: 'reported', ...over,
});

describe('Meta tier on the number-health surfaces', () => {
  it('serves the Meta number and its tier from /api/outbound/health in meta-cloud mode', async () => {
    const memory = new MemoryStore({ dataDir: ':memory:' });
    stores.push(memory);
    memory.getOutboundBudgetStore().recordDispatch({ accountKey: META, intentKey: 'x', chatId: '201000000009@s.whatsapp.net', sendClass: 'initiated', now: Date.now() });
    const server = createApiServer({
      memoryStore: memory,
      moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memory),
      sse: new SSEBroadcaster(),
      transportMode: 'meta-cloud',
      metaPhoneNumberId: '1234567890',
      metaPhoneHealth: async () => phoneHealth(),
    });
    // The first read starts the phone health lookup; until it lands the tier is unavailable.
    const first = tierOf(await (await server.request('/api/outbound/health')).json());
    expect(first.state).toBe('unavailable');
    await new Promise((resolve) => setTimeout(resolve, 20));
    const response = await server.request('/api/outbound/health');
    const body: unknown = await response.json();
    expect(outboundOf(body).accountKey).toBe(META);
    expect(tierOf(body)).toMatchObject({ state: 'reported', limitPerDay: 1000, initiatedChatsDay: 1, remainingDay: 999 });
  });

  it('keeps the Baileys view when the runtime is on Baileys', async () => {
    const memory = new MemoryStore({ dataDir: ':memory:' });
    stores.push(memory);
    const server = createApiServer({
      memoryStore: memory,
      whatsappClient: new WhatsAppSocketClient(),
      moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memory),
      sse: new SSEBroadcaster(),
    });
    const outbound = outboundOf(await (await server.request('/api/outbound/health')).json());
    expect(outbound.accountKey).toBe('baileys:default');
    expect(outbound.metaTier).toBeUndefined();
  });

  it('reports the same Meta view through the MCP health tool', async () => {
    const memory = new MemoryStore({ dataDir: ':memory:' });
    stores.push(memory);
    const ctx: McpToolContext = {
      memoryStore: memory,
      moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memory),
      whatsappClient: new WhatsAppSocketClient(),
      getDelivery: () => new SendIntentService({ memoryStore: memory, sendText: async () => ({ messageId: 'unused' }) }),
      outboundAccount: () => ({ accountKey: META, metaTier: { state: 'not_reported', limit: null } }),
    };
    const tool = settingsTools.find((candidate) => candidate.name === 'whatsapp_get_outbound_health');
    if (!tool) throw new Error('Expected the outbound health tool');
    expect(tierOf(await tool.handler({}, ctx))).toMatchObject({ state: 'not_reported', limitPerDay: null, initiatedChatsDay: 0 });
  });
});
