import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it } from 'bun:test';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import {
  buildBaileysLiveLocationMessage,
  liveSendDecision,
  validateLiveShareStart,
  validateLiveShareUpdate,
  type LiveLocationUpdate,
} from '../src/domain/location-contact-message';
import { LiveShareService } from '../src/domain/live-share-service';
import { MemoryStore } from '../src/domain/memory-store';
import { SendIntentService } from '../src/domain/send-intent-service';
import type { SendIntentInput } from '../src/domain/send-ledger';
import { ChatwootBridge } from '../src/integrations/chatwoot/chatwoot-bridge';
import { createWhatsAppMcpServer } from '../src/mcp/server';
import { createApiServer } from '../src/server/api';
import { SSEBroadcaster } from '../src/server/sse';
import { WhatsAppSocketClient } from '../src/transport/whatsapp-socket';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

/**
 * #504 remainder (owner live-location send): the owner starts a live
 * share from the cockpit; sequenced Baileys liveLocationMessage updates
 * carry it at a bounded rate (≥25 m after ≥60 s, 5-minute heartbeat —
 * the same bounds the inbound mirror uses), out-of-order client updates
 * drop as stale, expiry/inactivity settle the session honestly, and
 * Chatwoot mirrors the owner's share as outgoing messages. Every wire
 * send is a send-ledger intent, so budget, fencing, and dedupe apply.
 */

const T0 = 1_700_000_000_000;
const CHAT = '201001234567@s.whatsapp.net';
const stores: MemoryStore[] = [];
const makeStore = () => {
  const memory = new MemoryStore({ dataDir: ':memory:' });
  stores.push(memory);
  return memory;
};
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

const START = { latitude: 30.0444, longitude: 31.2357, durationSeconds: 3600 };

describe('#504 live-send domain', () => {
  it('builds the Baileys liveLocationMessage proto shape', () => {
    const msg = buildBaileysLiveLocationMessage({
      latitude: 30.0444, longitude: 31.2357, caption: 'On my way',
      accuracyInMeters: 12, speedInMps: 3.5, sequenceNumber: 4, timeOffsetSeconds: 240,
    });
    expect(msg).toEqual({
      liveLocationMessage: {
        degreesLatitude: 30.0444, degreesLongitude: 31.2357, caption: 'On my way',
        accuracyInMeters: 12, speedInMps: 3.5, sequenceNumber: 4, timeOffset: 240,
      },
    });
    const bare = buildBaileysLiveLocationMessage({ latitude: 1, longitude: 2, sequenceNumber: 0 });
    expect(bare.liveLocationMessage).toEqual({ degreesLatitude: 1, degreesLongitude: 2, sequenceNumber: 0 });
  });

  it('validates share starts and client updates fail-closed', () => {
    expect(validateLiveShareStart(START).ok).toBe(true);
    expect(validateLiveShareStart({ ...START, durationSeconds: 30 }).ok).toBe(false);
    expect(validateLiveShareStart({ ...START, durationSeconds: 90_000 }).ok).toBe(false);
    expect(validateLiveShareStart({ ...START, latitude: 91 }).ok).toBe(false);
    expect(validateLiveShareStart({ ...START, bogus: 1 }).ok).toBe(false);
    expect(validateLiveShareUpdate({ latitude: 30, longitude: 31, clientSequence: 3 }).ok).toBe(true);
    expect(validateLiveShareUpdate({ latitude: 30, longitude: 31 }).ok).toBe(false);
    expect(validateLiveShareUpdate({ latitude: 30, longitude: 31, clientSequence: -1 }).ok).toBe(false);
    expect(validateLiveShareUpdate({ latitude: 30, longitude: 31, clientSequence: 1.5 }).ok).toBe(false);
  });

  it('bounds wire sends: moved-enough after a minute, or heartbeat', () => {
    const base = { lastSentAt: T0, lastSentLatitude: 30.0444, lastSentLongitude: 31.2357 };
    // 10 m away after 30 s: coalesce.
    expect(liveSendDecision({ ...base, now: T0 + 30_000, latitude: 30.04449, longitude: 31.2357 })).toBe('coalesce');
    // ~100 m away after 61 s: send.
    expect(liveSendDecision({ ...base, now: T0 + 61_000, latitude: 30.0453, longitude: 31.2357 })).toBe('send');
    // Same spot after 5 minutes: heartbeat send.
    expect(liveSendDecision({ ...base, now: T0 + 300_000, latitude: 30.0444, longitude: 31.2357 })).toBe('send');
    // Moved far but only 10 s passed: coalesce (rate bound wins).
    expect(liveSendDecision({ ...base, now: T0 + 10_000, latitude: 30.05, longitude: 31.24 })).toBe('coalesce');
  });
});

function makeDelivery(memory: MemoryStore, opts: { failNext?: boolean } = {}) {
  const sent: LiveLocationUpdate[] = [];
  let calls = 0;
  const delivery = new SendIntentService({
    memoryStore: memory,
    sendText: async () => ({ messageId: 'unused' }),
    sendLiveLocation: async (_chatId, update) => {
      calls++;
      if (opts.failNext && calls === 2) throw new Error('socket dropped mid-send');
      sent.push(update);
      return { messageId: `live-native-${calls}` };
    },
  });
  return { delivery, sent };
}

const liveInput = (live: LiveLocationUpdate, seq: number): SendIntentInput => ({
  sourceKind: 'ui', sourceId: `live:sess-1:${seq}`, sourceRevision: 1, actionKind: 'live-location',
  chatId: CHAT, text: '[Live location shared]', live, policyRevision: 1,
});

describe('#504 live sends through the ledger', () => {
  it('persists the start as a live anchor and folds updates into it', async () => {
    const memory = makeStore();
    const { delivery, sent } = makeDelivery(memory);
    const start = await delivery.sendLiveLocation(liveInput(
      { latitude: 30.0444, longitude: 31.2357, sequenceNumber: 0, durationSeconds: 3600 }, 0));
    expect(start.intent.state).toBe('accepted');
    expect(start.message?.type).toBe('live-location');
    expect(start.message?.liveLocation?.sequenceNumber).toBe(0);
    const anchor = memory.getMessage(CHAT, 'live-native-1');
    expect(anchor?.liveLocation?.durationSeconds).toBe(3600);

    const update = await delivery.sendLiveLocation(liveInput(
      { latitude: 30.045, longitude: 31.236, sequenceNumber: 1, timeOffsetSeconds: 120 }, 1));
    expect(update.intent.state).toBe('accepted');
    const folded = memory.getMessage(CHAT, 'live-native-1');
    expect(folded?.liveLocation?.sequenceNumber).toBe(1);
    expect(folded?.liveLocation?.latitude).toBe(30.045);
    // No second bubble: the update folded into the anchor.
    expect(memory.getMessages(CHAT, 10).filter((m) => m.type === 'live-location')).toHaveLength(1);

    const end = await delivery.sendLiveLocation(liveInput(
      { latitude: 30.045, longitude: 31.236, sequenceNumber: 2, final: true }, 2));
    expect(end.intent.state).toBe('accepted');
    expect(memory.getMessage(CHAT, 'live-native-1')?.liveLocation?.endedAt).toBeDefined();
    expect(sent.map((u) => u.sequenceNumber)).toEqual([0, 1, 2]);
  });

  it('never moves the anchor backward on an out-of-order wire update', async () => {
    const memory = makeStore();
    const { delivery } = makeDelivery(memory);
    await delivery.sendLiveLocation(liveInput({ latitude: 30, longitude: 31, sequenceNumber: 0 }, 0));
    await delivery.sendLiveLocation(liveInput({ latitude: 30.01, longitude: 31.01, sequenceNumber: 5 }, 5));
    await delivery.sendLiveLocation(liveInput({ latitude: 29, longitude: 30, sequenceNumber: 3 }, 3));
    const anchor = memory.getMessage(CHAT, 'live-native-1');
    expect(anchor?.liveLocation?.sequenceNumber).toBe(5);
    expect(anchor?.liveLocation?.latitude).toBe(30.01);
  });

  it('folds socket echoes of owner sends against the me anchor instead of new bubbles', async () => {
    const memory = makeStore();
    const { delivery } = makeDelivery(memory);
    await delivery.sendLiveLocation(liveInput({ latitude: 30, longitude: 31, sequenceNumber: 0 }, 0));
    const anchor = memory.getMessage(CHAT, 'live-native-1');
    const startedAt = anchor?.liveLocation?.startedAt ?? T0;
    // The socket echo carries the account JID as sender, not 'me'.
    const echo = memory.applyLiveLocationUpdate({
      id: 'live-native-1', chatId: CHAT, sender: '201001234567:5@s.whatsapp.net',
      text: '[Live location shared]', timestamp: startedAt, isFromMe: true, type: 'live-location',
      liveLocation: { latitude: 30, longitude: 31, sequenceNumber: 0, startedAt, updatedAt: startedAt },
    });
    expect(echo.outcome).toBe('stale');
    const updateEcho = memory.applyLiveLocationUpdate({
      id: 'live-native-9', chatId: CHAT, sender: '201001234567:5@s.whatsapp.net',
      text: '[Live location shared]', timestamp: startedAt + 1000, isFromMe: true, type: 'live-location',
      liveLocation: { latitude: 30.01, longitude: 31.01, sequenceNumber: 3, startedAt, updatedAt: startedAt + 1000 },
    });
    expect(updateEcho.outcome).toBe('update');
    expect(memory.getMessages(CHAT, 10).filter((m) => m.type === 'live-location')).toHaveLength(1);
  });

  it('rejects invalid live payloads and team sources before any send', async () => {
    const memory = makeStore();
    const { delivery, sent } = makeDelivery(memory);
    expect(delivery.sendLiveLocation(liveInput({ latitude: 91, longitude: 0, sequenceNumber: 0 }, 0))).rejects.toThrow();
    expect(delivery.sendLiveLocation({ ...liveInput({ latitude: 30, longitude: 31, sequenceNumber: 0 }, 0), sourceKind: 'team' })).rejects.toThrow();
    expect(sent).toHaveLength(0);
  });
});

function makeService(memory: MemoryStore, delivery: SendIntentService, clock: { now: number }) {
  let ids = 0;
  return new LiveShareService({
    store: memory,
    delivery,
    now: () => clock.now,
    newId: () => `sess-${++ids}`,
  });
}

describe('#504 owner live-share sessions', () => {
  it('runs start → bounded updates → stop with sequence discipline', async () => {
    const memory = makeStore();
    const { delivery, sent } = makeDelivery(memory);
    const clock = { now: T0 };
    const service = makeService(memory, delivery, clock);

    const started = await service.start(CHAT, START, { sourceKind: 'ui', sourceId: 'start-1' });
    expect(started.session.state).toBe('active');
    expect(started.session.anchorMessageId).toBe('live-native-1');
    expect(sent.map((u) => u.sequenceNumber)).toEqual([0]);

    // Small move inside the rate bound: coalesced, nothing on the wire.
    clock.now = T0 + 20_000;
    const coalesced = await service.update(CHAT, { latitude: 30.04449, longitude: 31.2357, clientSequence: 1 });
    expect(coalesced.outcome).toBe('coalesced');
    expect(sent).toHaveLength(1);

    // Out-of-order client update (replayed sequence): stale, no send.
    const stale = await service.update(CHAT, { latitude: 30.05, longitude: 31.24, clientSequence: 1 });
    expect(stale.outcome).toBe('stale');
    expect(sent).toHaveLength(1);

    // Moved ~100 m after 70 s: sent with the next wire sequence.
    clock.now = T0 + 70_000;
    const moved = await service.update(CHAT, { latitude: 30.0453, longitude: 31.2357, clientSequence: 2 });
    expect(moved.outcome).toBe('sent');
    expect(sent.map((u) => u.sequenceNumber)).toEqual([0, 1]);
    expect(sent[1]?.timeOffsetSeconds).toBe(70);

    // Stop sends the final update and settles the session + anchor.
    clock.now = T0 + 80_000;
    const stopped = await service.stop(CHAT);
    expect(stopped.outcome).toBe('ended');
    expect(stopped.session?.state).toBe('ended');
    expect(stopped.session?.endReason).toBe('owner');
    expect(sent.at(-1)?.final).toBe(true);
    expect(memory.getMessage(CHAT, 'live-native-1')?.liveLocation?.endedAt).toBeDefined();
    expect(service.getActive(CHAT)).toBeUndefined();
  });

  it('settles expired and inactive sessions in the sweep', async () => {
    const memory = makeStore();
    const { delivery, sent } = makeDelivery(memory);
    const clock = { now: T0 };
    const service = makeService(memory, delivery, clock);
    await service.start(CHAT, { ...START, durationSeconds: 900 }, { sourceKind: 'ui', sourceId: 'start-exp' });

    // Update after the window: the session settles as expired instead.
    clock.now = T0 + 901_000;
    const late = await service.update(CHAT, { latitude: 30.05, longitude: 31.24, clientSequence: 1 });
    expect(late.outcome).toBe('expired');
    expect(service.getActive(CHAT)).toBeUndefined();
    expect(sent.at(-1)?.final).toBe(true);

    // A fresh share that goes silent settles as inactive in the sweep.
    clock.now = T0 + 1_000_000;
    await service.start(CHAT, START, { sourceKind: 'ui', sourceId: 'start-inactive' });
    clock.now = T0 + 1_000_000 + 16 * 60_000;
    const ended = await service.sweep(clock.now);
    expect(ended).toBe(1);
    const session = memory.getLiveShareSession('sess-2');
    expect(session?.endReason).toBe('inactive');
  });

  it('supersedes an active session when a new share starts', async () => {
    const memory = makeStore();
    const { delivery } = makeDelivery(memory);
    const clock = { now: T0 };
    const service = makeService(memory, delivery, clock);
    await service.start(CHAT, START, { sourceKind: 'ui', sourceId: 'start-a' });
    clock.now = T0 + 60_000;
    const second = await service.start(CHAT, START, { sourceKind: 'ui', sourceId: 'start-b' });
    expect(second.session.id).toBe('sess-2');
    expect(memory.getLiveShareSession('sess-1')?.endReason).toBe('superseded');
    expect(service.getActive(CHAT)?.id).toBe('sess-2');
  });

  it('keeps the session active and reuses the sequence after an ambiguous send failure', async () => {
    const memory = makeStore();
    const { delivery, sent } = makeDelivery(memory, { failNext: true });
    const clock = { now: T0 };
    const service = makeService(memory, delivery, clock);
    await service.start(CHAT, START, { sourceKind: 'ui', sourceId: 'start-fail' });
    clock.now = T0 + 70_000;
    const failed = await service.update(CHAT, { latitude: 30.0453, longitude: 31.2357, clientSequence: 1 });
    expect(failed.outcome).toBe('uncertain');
    expect(service.getActive(CHAT)?.state).toBe('active');
    clock.now = T0 + 140_000;
    const retried = await service.update(CHAT, { latitude: 30.0454, longitude: 31.2357, clientSequence: 2 });
    expect(retried.outcome).toBe('sent');
    // The uncertain send may have landed, so its sequence is consumed:
    // the retry carries the next one and gaps are tolerated by folds.
    expect(sent.map((u) => u.sequenceNumber)).toEqual([0, 2]);
  });
});

// --- Chatwoot owner mirroring ------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function makeBridge() {
  const memory = makeStore();
  const messages: { content: string; messageType: string }[] = [];
  let nextMessage = 4000;
  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const bodyText = typeof init?.body === 'string' ? init.body : '';
    let body: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(bodyText);
      if (isRecord(parsed)) body = parsed;
    } catch { body = {}; }
    const path = url.pathname;
    if (method === 'GET' && path.endsWith('/contacts/search')) {
      return new Response(JSON.stringify({ payload: [{ id: 7, identifier: CHAT, phone_number: '+201001234567' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (method === 'GET' && /\/contacts\/\d+\/conversations$/.test(path)) {
      return new Response(JSON.stringify({ payload: [{ id: 100, source_id: CHAT, status: 'open' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (method === 'POST' && /\/conversations\/\d+\/messages$/.test(path)) {
      messages.push({
        content: typeof body.content === 'string' ? body.content : '',
        messageType: typeof body.message_type === 'string' ? body.message_type : '',
      });
      return new Response(JSON.stringify({ id: nextMessage++, sender: { id: 99, type: 'user' } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (method === 'POST' && /\/conversations\/\d+\/toggle_status$/.test(path)) {
      return new Response(JSON.stringify({ payload: { success: true } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ error: 'not found' }), { status: 404, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  const store = memory.getChatwootStore();
  store.saveSettings({
    enabled: true, baseUrl: 'https://chatwoot.example.com', accountId: 1, inboxId: 2,
    defaultAgentId: 42, agentMap: { owner: 42 }, groupMirror: true,
  }, T0);
  store.upsertMapping(CHAT, { contactId: 7, conversationId: 100, inboxId: 2 }, T0);
  const bridge = new ChatwootBridge({
    store,
    apiToken: ['cw', 'token', 'test'].join('-'),
    webhookSecret: ['cw', 'hook', 'secret'].join('-'),
    fetchImpl,
    lookupImpl: async () => ['93.184.216.34'],
    contactName: () => 'Test Customer',
    getDelivery: () => undefined,
    setChatMode: () => {},
    expireHeldDrafts: () => [],
  });
  return { bridge, messages, store };
}

describe('#504 Chatwoot owner live mirroring', () => {
  it('mirrors owner start/update/end as outgoing bounded messages', async () => {
    const { bridge, messages, store } = makeBridge();
    bridge.stageOwnerLiveLocationUpdate({
      chatId: CHAT, waMessageId: 'live-native-1',
      live: { latitude: 30.0444, longitude: 31.2357, sequenceNumber: 0, durationSeconds: 3600, caption: 'Heading out' },
      updatedAt: T0,
    }, T0);
    bridge.stageOwnerLiveLocationUpdate({
      chatId: CHAT, waMessageId: 'live-native-2',
      live: { latitude: 30.0453, longitude: 31.2357, sequenceNumber: 1 },
      updatedAt: T0 + 70_000,
    }, T0 + 70_000);
    bridge.stageOwnerLiveLocationUpdate({
      chatId: CHAT, waMessageId: 'live-native-3',
      live: { latitude: 30.0453, longitude: 31.2357, sequenceNumber: 2, final: true },
      updatedAt: T0 + 80_000,
    }, T0 + 80_000);
    await bridge.drain({ now: T0 + 90_000, random: () => 0.5 });
    expect(messages.map((m) => m.messageType)).toEqual(['outgoing', 'outgoing', 'outgoing']);
    expect(messages[0]?.content).toContain('Live location shared');
    expect(messages[0]?.content).toContain('30.0444, 31.2357');
    expect(messages[1]?.content).toContain('Live location update');
    expect(messages[2]?.content).toContain('Live location ended');
    const session = store.getLiveSession(CHAT, 'owner');
    expect(session?.direction).toBe('outgoing');
    expect(session?.endedAt).toBeDefined();
  });

  it('settles an owner mirror session whose window elapsed via the sweep', async () => {
    const { bridge, messages } = makeBridge();
    bridge.stageOwnerLiveLocationUpdate({
      chatId: CHAT, waMessageId: 'live-native-1',
      live: { latitude: 30.0444, longitude: 31.2357, sequenceNumber: 0, durationSeconds: 900 },
      updatedAt: T0,
    }, T0);
    await bridge.drain({ now: T0 + 901_000, random: () => 0.5 });
    expect(messages.at(-1)?.messageType).toBe('outgoing');
    expect(messages.at(-1)?.content).toContain('sharing window elapsed');
  });

  it('does not double-mirror through the generic message.sent path', async () => {
    const { bridge, messages } = makeBridge();
    bridge.enqueueCatalogEvent({
      event: 'message.sent', version: 1, occurredAt: new Date(T0).toISOString(), source: 'baileys', chatId: CHAT,
      data: { chatId: CHAT, messageId: 'live-native-1', text: '[Live location shared]', actionKind: 'live-location', sourceId: 'live:sess-1:0' },
    }, T0);
    await bridge.drain({ now: T0 + 1000, random: () => 0.5 });
    expect(messages).toHaveLength(0);
  });
});

// --- Transport ---------------------------------------------------------------

describe('#504 Baileys live send transport', () => {
  it('relays the liveLocationMessage proto through the socket', async () => {
    const client = new WhatsAppSocketClient();
    const relayed: { jid: string; message: unknown }[] = [];
    const fakeSock = {
      relayMessage: async (jid: string, message: unknown) => {
        relayed.push({ jid, message });
        return 'live-relay-1';
      },
    };
    // Inject the fake socket the way the bounded-cache tests do.
    Reflect.set(client, 'sock', fakeSock);
    const result = await client.sendLiveLocation(CHAT, {
      latitude: 30.0444, longitude: 31.2357, sequenceNumber: 0, durationSeconds: 3600,
    });
    expect(result.messageId).toBe('live-relay-1');
    expect(relayed).toHaveLength(1);
    expect(relayed[0]?.jid).toBe(CHAT);
    expect(relayed[0]?.message).toEqual({
      liveLocationMessage: { degreesLatitude: 30.0444, degreesLongitude: 31.2357, sequenceNumber: 0 },
    });
  });
});

// --- API + MCP surfaces --------------------------------------------------------

function setupApi() {
  const memory = makeStore();
  const { delivery } = makeDelivery(memory);
  const clock = { now: T0 };
  const liveShares = makeService(memory, delivery, clock);
  const app = createApiServer({
    memoryStore: memory,
    dashboardToken: 'test-owner-token',
    transportMode: 'baileys',
    whatsappClient: new WhatsAppSocketClient(),
    moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub({ generateContent: async () => ({ text: '{}' }) }), memory),
    sse: new SSEBroadcaster(),
    sendIntents: delivery,
    liveShares,
  });
  return { app, memory, clock };
}

const OWNER = { 'Content-Type': 'application/json', Authorization: 'Bearer test-owner-token' };

describe('#504 owner live-share API', () => {
  it('starts, updates, reports, and stops a share through the owner routes', async () => {
    const { app, clock } = setupApi();
    const base = `/api/chats/${encodeURIComponent(CHAT)}/live-location`;
    const started = await app.request(`${base}/start`, {
      method: 'POST',
      headers: { ...OWNER, 'Idempotency-Key': 'live-start-1' },
      body: JSON.stringify({ latitude: 30.0444, longitude: 31.2357, durationSeconds: 3600 }),
    });
    expect(started.status).toBe(200);
    const startBody: unknown = await started.json();
    expect(isRecord(startBody) && isRecord(startBody.session) ? startBody.session.state : undefined).toBe('active');

    clock.now = T0 + 70_000;
    const updated = await app.request(`${base}/update`, {
      method: 'POST', headers: OWNER,
      body: JSON.stringify({ latitude: 30.0453, longitude: 31.2357, clientSequence: 1 }),
    });
    expect(updated.status).toBe(200);
    const updateBody: unknown = await updated.json();
    expect(isRecord(updateBody) ? updateBody.outcome : undefined).toBe('sent');

    const status = await app.request(base, { headers: OWNER });
    expect(status.status).toBe(200);
    const statusBody: unknown = await status.json();
    expect(isRecord(statusBody) && isRecord(statusBody.session) ? statusBody.session.lastSequence : undefined).toBe(1);

    const stopped = await app.request(`${base}/stop`, {
      method: 'POST', headers: OWNER, body: JSON.stringify({}),
    });
    expect(stopped.status).toBe(200);
    const stopBody: unknown = await stopped.json();
    expect(isRecord(stopBody) ? stopBody.outcome : undefined).toBe('ended');
  });

  it('rejects invalid starts and updates without a session', async () => {
    const { app } = setupApi();
    const base = `/api/chats/${encodeURIComponent(CHAT)}/live-location`;
    const bad = await app.request(`${base}/start`, {
      method: 'POST',
      headers: { ...OWNER, 'Idempotency-Key': 'live-start-bad' },
      body: JSON.stringify({ latitude: 200, longitude: 0, durationSeconds: 3600 }),
    });
    expect(bad.status).toBe(400);
    const noSession = await app.request(`${base}/update`, {
      method: 'POST', headers: OWNER,
      body: JSON.stringify({ latitude: 30, longitude: 31, clientSequence: 1 }),
    });
    expect(noSession.status).toBe(409);
    const unauth = await app.request(`${base}/start`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'x' },
      body: JSON.stringify({ latitude: 30, longitude: 31, durationSeconds: 3600 }),
    });
    // The auth gate answers 401 before the owner check runs.
    expect(unauth.status).toBe(401);
  });
});

describe('#504 MCP live-share tools', () => {
  it('lists and executes the live-location tools', async () => {
    const memory = makeStore();
    const mockClient = new WhatsAppSocketClient();
    mockClient.sendMessage = async () => ({ messageId: 'baileys-text' });
    mockClient.sendLiveLocation = async () => ({ messageId: 'baileys-live' });
    const server = createWhatsAppMcpServer({
      memoryStore: memory,
      whatsappClient: mockClient,
      moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub({ generateContent: async () => ({ text: '{}' }) }), memory),
    });
    const client = new Client({ name: 'mcp-test-504-live', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const tools = await client.listTools();
    const names = tools.tools.map((t) => t.name);
    expect(names).toContain('whatsapp_live_location_start');
    expect(names).toContain('whatsapp_live_location_update');
    expect(names).toContain('whatsapp_live_location_stop');
    const started = CallToolResultSchema.parse(await client.callTool({
      name: 'whatsapp_live_location_start',
      arguments: { chatId: CHAT, latitude: 30.0444, longitude: 31.2357, durationSeconds: 3600 },
    }));
    const text = started.content[0];
    expect(text?.type).toBe('text');
    if (text?.type === 'text') expect(JSON.parse(text.text).state).toBe('active');
    const stopped = CallToolResultSchema.parse(await client.callTool({
      name: 'whatsapp_live_location_stop', arguments: { chatId: CHAT },
    }));
    const stopText = stopped.content[0];
    expect(stopText?.type).toBe('text');
    if (stopText?.type === 'text') expect(JSON.parse(stopText.text).state).toBe('ended');
  });
});
