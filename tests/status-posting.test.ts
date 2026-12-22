import { afterEach, describe, expect, it } from 'bun:test';
import { Hono } from 'hono';
import { StatusService } from '../src/agent/status-service';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { isRecord } from '../src/mcp/records';
import type { CatalogEmission } from '../src/domain/event-catalog';
import { MemoryStore } from '../src/domain/memory-store';
import { SendIntentService, type StatusSendRequest } from '../src/domain/send-intent-service';
import type { SendIntentInput } from '../src/domain/send-ledger';
import { STATUS_VISIBILITY_MS } from '../src/domain/status-store';
import { statusPostTools } from '../src/mcp/tools/status-posts';
import type { McpToolContext } from '../src/mcp/tool-registry';
import { registerStatusRoutes } from '../src/server/status-routes';
import { mapStatusReceipt, mapStatusUpdateReceipt } from '../src/transport/whatsapp-socket';
import { WAMessageStatus } from '@whiskeysockets/baileys';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

async function expectRejects(promise: Promise<unknown>, pattern: RegExp): Promise<void> {
  try {
    await promise;
  } catch (error) {
    expect(error instanceof Error ? error.message : String(error)).toMatch(pattern);
    return;
  }
  throw new Error(`Expected rejection matching ${pattern}`);
}

function must<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('Expected a defined value');
  return value;
}

function statusTool(name: string) {
  const found = statusPostTools.find((candidate) => candidate.name === name);
  if (!found) throw new Error(`Missing tool ${name}`);
  return found;
}

function postOf(value: unknown): { id: string; status: string } {
  if (!isRecord(value) || !isRecord(value.post) || typeof value.post.id !== 'string' || typeof value.post.status !== 'string') {
    throw new Error('Expected a status post result');
  }
  return { id: value.post.id, status: value.post.status };
}

const stores: MemoryStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

function seedConnectedChat(store: MemoryStore, chatId: string, name: string, atMs: number) {
  store.saveChat({
    id: chatId, name, phoneNumber: chatId.replace(/@.*/, ''), unreadCount: 0,
    lastMessage: 'Interested', lastTimestamp: atMs, isGroup: false, agentMode: 'autopilot',
  });
  store.addMessage({
    id: `msg-${chatId}-1`, chatId, sender: chatId, senderName: name,
    text: 'Interested', timestamp: atMs, isFromMe: false, type: 'text',
  });
}

interface World {
  memory: MemoryStore;
  service: StatusService;
  delivery: SendIntentService;
  sent: StatusSendRequest[];
  deleted: string[];
  emissions: CatalogEmission[];
  clock: { now: number };
  budgetRecords: Array<{ classification: string; accountId: string; postId: string }>;
}

function makeWorld(options: {
  budget?: { ok: true } | { ok: false; reason: string };
  claimEvidence?: () => { amounts: Array<{ value: number; currency: string }>; percents: number[] } | undefined;
  withDispatch?: boolean;
  deleteFails?: boolean;
} = {}): World {
  const memory = new MemoryStore({ dataDir: ':memory:', dbPath: ':memory:' });
  stores.push(memory);
  const clock = { now: Date.now() };
  const sent: StatusSendRequest[] = [];
  const deleted: string[] = [];
  const emissions: CatalogEmission[] = [];
  const budgetRecords: World['budgetRecords'] = [];
  const holder: { service?: StatusService } = {};
  const delivery = new SendIntentService({
    memoryStore: memory,
    sendText: async () => ({ messageId: 'unused' }),
    statusDispatch: options.withDispatch === false ? undefined : {
      resolveAudience: (postId) => holder.service?.resolveAudience(postId) ?? { ok: false, reason: 'status_service_unavailable' },
      prepareMedia: async () => ({ bytes: new Uint8Array([1, 2, 3]), mimetype: 'image/jpeg' }),
      send: async (request) => {
        sent.push(request);
        return { messageId: `status-msg-${sent.length}` };
      },
      ...(options.budget ? {
        checkBudget: () => options.budget ?? { ok: true },
        recordBudget: (request: { classification: string; accountId: string; postId: string }) => { budgetRecords.push(request); },
      } : {}),
      ...(options.claimEvidence ? { claimEvidence: options.claimEvidence } : {}),
    },
  });
  const service = new StatusService({
    store: memory.getStatusStore(),
    broadcastStore: memory.getBroadcastStore(),
    ledger: memory.getSendLedger(),
    delivery,
    deleteStatus: async (nativeMessageId) => {
      if (options.deleteFails) throw new Error('transport delete failed');
      deleted.push(nativeMessageId);
    },
    statusSupported: () => true,
    emitCatalog: (emission) => { emissions.push(emission); },
    policyRevision: () => 1,
    now: () => clock.now,
  });
  holder.service = service;
  return { memory, service, delivery, sent, deleted, emissions, clock, budgetRecords };
}

const statusInput = (overrides: Partial<SendIntentInput> = {}): SendIntentInput => ({
  sourceKind: 'ui', sourceId: 'post-1', sourceRevision: 1, actionKind: 'status',
  chatId: 'status@broadcast', text: 'Weekend offer', policyRevision: 1,
  status: { kind: 'text', backgroundColor: '#075e54', font: 1 },
  ...overrides,
});

describe('status ledger intents (#499)', () => {
  it('accepts a valid status intent and replays the same revision without resending', async () => {
    const world = makeWorld();
    seedConnectedChat(world.memory, '201001112233@s.whatsapp.net', 'Ahmed', world.clock.now - 1000);
    const post = world.memory.getStatusStore().create({
      kind: 'text', text: 'Weekend offer', audienceFilter: {}, scheduledAt: world.clock.now, createdBy: 'owner',
    }, world.clock.now);
    world.memory.getStatusStore().claim(post.id, 'w1', world.clock.now);
    const input = statusInput({ sourceId: post.id });
    const first = await world.delivery.sendStatus(input);
    expect(first.intent.state).toBe('accepted');
    expect(first.statusAudienceCount).toBe(1);
    expect(world.sent).toHaveLength(1);
    expect(world.sent[0]?.statusJidList).toEqual(['201001112233@s.whatsapp.net']);
    const replay = await world.delivery.sendStatus(input);
    expect(replay.intent.id).toBe(first.intent.id);
    expect(world.sent).toHaveLength(1);
  });

  it('rejects status intents addressed anywhere but status@broadcast', async () => {
    const world = makeWorld();
    await expectRejects(world.delivery.sendStatus(statusInput({ chatId: '201001112233@s.whatsapp.net' })), /Invalid status intent payload/);
  });

  it('rejects a status intent without a valid status payload', async () => {
    const world = makeWorld();
    await expectRejects(world.delivery.sendStatus(statusInput({ status: undefined })), /Invalid status intent payload/);
    await expectRejects(world.delivery.sendStatus(statusInput({ status: { kind: 'image', mediaUrl: 'http://cdn.example.com/x.jpg' } })), /Invalid status intent payload/);
    await expectRejects(world.delivery.sendStatus(statusInput({ text: '  ' })), /Invalid send intent identity/);
  });

  it('rejects a status payload smuggled onto a text intent', async () => {
    const world = makeWorld();
    await expectRejects(world.delivery.sendStatus(statusInput({ actionKind: 'text' })), /Status delivery requires/);
    const ledger = world.memory.getSendLedger();
    expect(() => ledger.createIntent(statusInput({ actionKind: 'text' }))).toThrow('Invalid status intent payload');
  });

  it('fails terminally and honestly when no status adapter is configured (Meta Cloud)', async () => {
    const world = makeWorld({ withDispatch: false });
    const result = await world.delivery.sendStatus(statusInput());
    expect(result.intent.state).toBe('failed');
    const events = world.memory.getSendLedger().getEvents(result.intent.id);
    expect(events.at(-1)?.reason).toBe('status_adapter_unavailable');
  });
});

describe('status store lifecycle (#499)', () => {
  it('validates posts before persistence', () => {
    const world = makeWorld();
    const store = world.memory.getStatusStore();
    const base = { audienceFilter: {}, scheduledAt: world.clock.now, createdBy: 'owner' as const };
    expect(() => store.create({ ...base, kind: 'text', text: '' })).toThrow('needs text');
    expect(() => store.create({ ...base, kind: 'text', text: 'x', backgroundColor: 'red' })).toThrow('hex color');
    expect(() => store.create({ ...base, kind: 'text', text: 'x', font: 9 })).toThrow('font');
    expect(() => store.create({ ...base, kind: 'image', text: '', mediaUrl: 'https://127.0.0.1/x.jpg' })).toThrow('https media URL');
    expect(() => store.create({ ...base, kind: 'video', text: '', mediaUrl: 'https://cdn.example.com/v.mp4', backgroundColor: '#000000' })).toThrow('text statuses only');
  });

  it('recovers a claim without dispatch-start back to the schedule', () => {
    const world = makeWorld();
    const store = world.memory.getStatusStore();
    const post = store.create({ kind: 'text', text: 'Hi', audienceFilter: {}, scheduledAt: world.clock.now, createdBy: 'owner' }, world.clock.now);
    const claimed = store.claim(post.id, 'w1', world.clock.now, 1000);
    expect(claimed?.status).toBe('posting');
    const recovered = store.recoverInterrupted(world.clock.now + 2000);
    expect(recovered.rescheduled.map((p) => p.id)).toEqual([post.id]);
    expect(recovered.uncertain).toHaveLength(0);
    expect(store.get(post.id)?.status).toBe('scheduled');
  });

  it('holds a dispatch-started claim without a message id as uncertain', () => {
    const world = makeWorld();
    const store = world.memory.getStatusStore();
    const post = store.create({ kind: 'text', text: 'Hi', audienceFilter: {}, scheduledAt: world.clock.now, createdBy: 'owner' }, world.clock.now);
    store.claim(post.id, 'w1', world.clock.now, 1000);
    store.markDispatchStarted(post.id, 'intent-1', world.clock.now);
    const recovered = store.recoverInterrupted(world.clock.now + 2000);
    expect(recovered.uncertain.map((p) => p.id)).toEqual([post.id]);
    expect(store.get(post.id)?.failureReason).toBe('dispatch_interrupted');
    const reposted = store.repostUncertain(post.id, world.clock.now + 3000, world.clock.now + 3000);
    expect(reposted?.status).toBe('scheduled');
    expect(reposted?.revision).toBe(2);
  });

  it('expires posted posts after the 24h window and folds receipts into stats', () => {
    const world = makeWorld();
    const store = world.memory.getStatusStore();
    const post = store.create({ kind: 'text', text: 'Hi', audienceFilter: {}, scheduledAt: world.clock.now, createdBy: 'owner' }, world.clock.now);
    store.claim(post.id, 'w1', world.clock.now);
    store.markDispatchStarted(post.id, 'intent-1', world.clock.now);
    const posted = store.markPosted(post.id, 'msg-1', 4, world.clock.now);
    expect(posted?.expiresAt).toBe(world.clock.now + STATUS_VISIBILITY_MS);
    store.recordReceipt('msg-1', '201001112233@s.whatsapp.net', 'delivered', world.clock.now + 1000);
    store.recordReceipt('msg-1', '201001112233@s.whatsapp.net', 'viewed', world.clock.now + 2000);
    store.recordReceipt('msg-1', '201004445566@s.whatsapp.net', 'viewed', world.clock.now + 3000);
    store.recordReceipt('unknown-msg', '201004445566@s.whatsapp.net', 'viewed', world.clock.now + 3000);
    const stats = store.stats(post.id);
    expect(stats).toEqual({ postId: post.id, audienceCount: 4, delivered: 2, viewed: 2, viewRate: 0.5 });
    const expired = store.expirePosted(world.clock.now + STATUS_VISIBILITY_MS);
    expect(expired.map((p) => p.id)).toEqual([post.id]);
    expect(store.get(post.id)?.status).toBe('expired');
  });
});

describe('status service dispatch (#499)', () => {
  it('posts to the eligible segment with opt-outs excluded even when the filter allows them', async () => {
    const world = makeWorld();
    seedConnectedChat(world.memory, '201001112233@s.whatsapp.net', 'Ahmed', world.clock.now - 1000);
    seedConnectedChat(world.memory, '201009998877@s.whatsapp.net', 'Sara', world.clock.now - 2000);
    world.memory.getBroadcastStore().markOptOut('201009998877@s.whatsapp.net', 'user_requested', world.clock.now);
    const post = await world.service.createPost({
      kind: 'text', text: 'New collection is live', audienceFilter: { excludeOptedOut: false },
      scheduledAt: world.clock.now, createdBy: 'owner',
    });
    expect(post.status).toBe('posted');
    expect(post.audienceCount).toBe(1);
    expect(world.sent[0]?.statusJidList).toEqual(['201001112233@s.whatsapp.net']);
    expect(world.emissions.map((e) => e.event)).toEqual(['status.scheduled', 'status.posted']);
  });

  it('fails closed on an empty segment without touching the transport', async () => {
    const world = makeWorld();
    seedConnectedChat(world.memory, '201001112233@s.whatsapp.net', 'Ahmed', world.clock.now - 1000);
    const post = await world.service.createPost({
      kind: 'text', text: 'VIP only', audienceFilter: { stages: ['nonexistent-stage'] },
      scheduledAt: world.clock.now, createdBy: 'owner',
    });
    expect(post.status).toBe('failed');
    expect(post.failureReason).toBe('empty_audience');
    expect(world.sent).toHaveLength(0);
    expect(world.emissions.map((e) => e.event)).toEqual(['status.scheduled', 'status.failed']);
  });

  it('re-resolves the audience at dispatch: a later opt-out is excluded', async () => {
    const world = makeWorld();
    seedConnectedChat(world.memory, '201001112233@s.whatsapp.net', 'Ahmed', world.clock.now - 1000);
    seedConnectedChat(world.memory, '201004445566@s.whatsapp.net', 'Mona', world.clock.now - 2000);
    const post = await world.service.createPost({
      kind: 'text', text: 'Tomorrow offer', audienceFilter: {},
      scheduledAt: world.clock.now + 60_000, createdBy: 'owner',
    });
    expect(post.status).toBe('scheduled');
    world.memory.getBroadcastStore().markOptOut('201004445566@s.whatsapp.net', 'user_requested', world.clock.now);
    world.clock.now += 61_000;
    await world.service.tick();
    const after = world.service.getPost(post.id);
    expect(after?.status).toBe('posted');
    expect(world.sent[0]?.statusJidList).toEqual(['201001112233@s.whatsapp.net']);
  });

  it('blocks unverified commercial claims and posts once evidence backs them', async () => {
    const blocked = makeWorld();
    seedConnectedChat(blocked.memory, '201001112233@s.whatsapp.net', 'Ahmed', blocked.clock.now - 1000);
    const held = await blocked.service.createPost({
      kind: 'text', text: 'خصم 50% اليوم', audienceFilter: {},
      scheduledAt: blocked.clock.now, createdBy: 'owner',
    });
    expect(held.status).toBe('failed');
    expect(held.failureReason).toBe('commercial_claim_unverified');
    expect(blocked.sent).toHaveLength(0);

    const backed = makeWorld({ claimEvidence: () => ({ amounts: [], percents: [50] }) });
    seedConnectedChat(backed.memory, '201001112233@s.whatsapp.net', 'Ahmed', backed.clock.now - 1000);
    const posted = await backed.service.createPost({
      kind: 'text', text: 'خصم 50% اليوم', audienceFilter: {},
      scheduledAt: backed.clock.now, createdBy: 'owner',
    });
    expect(posted.status).toBe('posted');
  });

  it('honors the outbound-budget seam: denial fails, allowance posts and records', async () => {
    const denied = makeWorld({ budget: { ok: false, reason: 'outbound_budget_exhausted' } });
    seedConnectedChat(denied.memory, '201001112233@s.whatsapp.net', 'Ahmed', denied.clock.now - 1000);
    const failed = await denied.service.createPost({
      kind: 'text', text: 'Offer', audienceFilter: {}, scheduledAt: denied.clock.now, createdBy: 'owner',
    });
    expect(failed.status).toBe('failed');
    expect(failed.failureReason).toBe('outbound_budget_exhausted');
    expect(denied.sent).toHaveLength(0);

    const allowed = makeWorld({ budget: { ok: true } });
    seedConnectedChat(allowed.memory, '201001112233@s.whatsapp.net', 'Ahmed', allowed.clock.now - 1000);
    const posted = await allowed.service.createPost({
      kind: 'text', text: 'Offer', audienceFilter: {}, scheduledAt: allowed.clock.now, createdBy: 'owner',
    });
    expect(posted.status).toBe('posted');
    expect(allowed.budgetRecords).toEqual([{ classification: 'initiated', accountId: 'baileys:default', postId: posted.id }]);
  });

  it('enforces the min-interval between posts', async () => {
    const world = makeWorld();
    seedConnectedChat(world.memory, '201001112233@s.whatsapp.net', 'Ahmed', world.clock.now - 1000);
    const first = await world.service.createPost({
      kind: 'text', text: 'First', audienceFilter: {}, scheduledAt: world.clock.now, createdBy: 'owner',
    });
    expect(first.status).toBe('posted');
    const second = await world.service.createPost({
      kind: 'text', text: 'Second', audienceFilter: {}, scheduledAt: world.clock.now, createdBy: 'owner',
    });
    expect(second.status).toBe('scheduled');
    world.clock.now += 61_000;
    await world.service.tick();
    expect(world.service.getPost(second.id)?.status).toBe('posted');
    expect(world.sent).toHaveLength(2);
  });

  it('holds the schedule boundary and the 24h expiry race', async () => {
    const world = makeWorld();
    seedConnectedChat(world.memory, '201001112233@s.whatsapp.net', 'Ahmed', world.clock.now - 1000);
    const at = world.clock.now + 10_000;
    const post = await world.service.createPost({
      kind: 'text', text: 'Timed', audienceFilter: {}, scheduledAt: at, createdBy: 'owner',
    });
    await world.service.tick();
    expect(world.service.getPost(post.id)?.status).toBe('scheduled');
    world.clock.now = at;
    await world.service.tick();
    const posted = world.service.getPost(post.id);
    expect(posted?.status).toBe('posted');
    expect(posted?.expiresAt).toBe(at + STATUS_VISIBILITY_MS);
    world.clock.now = at + STATUS_VISIBILITY_MS - 1;
    await world.service.tick();
    expect(world.service.getPost(post.id)?.status).toBe('posted');
    world.clock.now = at + STATUS_VISIBILITY_MS;
    await world.service.tick();
    expect(world.service.getPost(post.id)?.status).toBe('expired');
    expect(world.emissions.map((e) => e.event)).toContain('status.expired');
  });

  it('recovers a claimed-but-never-dispatched post and posts it exactly once', async () => {
    const world = makeWorld();
    seedConnectedChat(world.memory, '201001112233@s.whatsapp.net', 'Ahmed', world.clock.now - 1000);
    const store = world.memory.getStatusStore();
    const post = store.create({
      kind: 'text', text: 'Recovered', audienceFilter: {}, scheduledAt: world.clock.now, createdBy: 'owner',
    }, world.clock.now);
    store.claim(post.id, 'dead-worker', world.clock.now, 1000);
    world.clock.now += 2000;
    await world.service.tick();
    expect(world.service.getPost(post.id)?.status).toBe('posted');
    expect(world.sent).toHaveLength(1);
  });

  it('holds a network-started interrupted dispatch as uncertain, then reposts a fresh revision', async () => {
    const world = makeWorld();
    seedConnectedChat(world.memory, '201001112233@s.whatsapp.net', 'Ahmed', world.clock.now - 1000);
    const store = world.memory.getStatusStore();
    const ledger = world.memory.getSendLedger();
    const post = store.create({
      kind: 'text', text: 'Interrupted', audienceFilter: {}, scheduledAt: world.clock.now, createdBy: 'owner',
    }, world.clock.now);
    store.claim(post.id, 'dead-worker', world.clock.now, 1000);
    const intent = ledger.createIntent(statusInput({ sourceId: post.id, text: 'Interrupted' }), world.clock.now);
    store.markDispatchStarted(post.id, intent.id, world.clock.now);
    const claimed = ledger.claim(intent.id, 'dead-worker', world.clock.now, 1000);
    expect(claimed).toBeDefined();
    expect(ledger.tryMarkNetworkStarted(intent.id, must(claimed).attempt.id, world.clock.now)).toBe(true);
    world.clock.now += 5000;
    await world.service.tick();
    expect(world.service.getPost(post.id)?.status).toBe('uncertain');
    expect(world.sent).toHaveLength(0);
    const reposted = await world.service.repostUncertain(post.id);
    expect(reposted.status).toBe('posted');
    expect(reposted.revision).toBe(2);
    expect(world.sent).toHaveLength(1);
  });

  it('records receipt stats through the service intake', async () => {
    const world = makeWorld();
    seedConnectedChat(world.memory, '201001112233@s.whatsapp.net', 'Ahmed', world.clock.now - 1000);
    const post = await world.service.createPost({
      kind: 'text', text: 'Stats', audienceFilter: {}, scheduledAt: world.clock.now, createdBy: 'owner',
    });
    world.service.onStatusReceipt({ messageId: must(post.nativeMessageId), viewerJid: '201001112233@s.whatsapp.net', kind: 'viewed', at: world.clock.now + 5000 });
    expect(world.service.stats(post.id)).toEqual({ postId: post.id, audienceCount: 1, delivered: 1, viewed: 1, viewRate: 1 });
  });

  it('deletes a live post through the transport and stays posted when delete fails', async () => {
    const world = makeWorld();
    seedConnectedChat(world.memory, '201001112233@s.whatsapp.net', 'Ahmed', world.clock.now - 1000);
    const post = await world.service.createPost({
      kind: 'text', text: 'Delete me', audienceFilter: {}, scheduledAt: world.clock.now, createdBy: 'owner',
    });
    const deleted = await world.service.deletePost(post.id);
    expect(deleted.status).toBe('deleted');
    expect(world.deleted).toEqual([must(post.nativeMessageId)]);
    expect(world.emissions.map((e) => e.event)).toContain('status.deleted');

    const failing = makeWorld({ deleteFails: true });
    seedConnectedChat(failing.memory, '201001112233@s.whatsapp.net', 'Ahmed', failing.clock.now - 1000);
    const kept = await failing.service.createPost({
      kind: 'text', text: 'Keep me', audienceFilter: {}, scheduledAt: failing.clock.now, createdBy: 'owner',
    });
    await expectRejects(failing.service.deletePost(kept.id), /transport delete failed/);
    expect(failing.service.getPost(kept.id)?.status).toBe('posted');
  });

  it('cancels and reschedules scheduled posts with revision bumps', async () => {
    const world = makeWorld();
    const post = await world.service.createPost({
      kind: 'text', text: 'Later', audienceFilter: {}, scheduledAt: world.clock.now + 60_000, createdBy: 'owner',
    });
    const moved = await world.service.reschedulePost(post.id, world.clock.now + 120_000);
    expect(moved.scheduledAt).toBe(world.clock.now + 120_000);
    expect(moved.revision).toBe(2);
    const cancelled = world.service.cancelPost(post.id);
    expect(cancelled.status).toBe('cancelled');
    expect(() => world.service.cancelPost(post.id)).toThrow('cannot be cancelled');
  });
});

describe('status receipt mapping (#499)', () => {
  it('maps readTimestamp to viewed and receiptTimestamp to delivered', () => {
    const key = { remoteJid: 'status@broadcast', participant: '201001112233@s.whatsapp.net', id: 'm1' };
    expect(mapStatusReceipt(key, { readTimestamp: 1700000000, receiptTimestamp: 1699999900 }))
      .toEqual({ messageId: 'm1', viewerJid: '201001112233@s.whatsapp.net', kind: 'viewed', at: 1700000000000 });
    expect(mapStatusReceipt(key, { receiptTimestamp: 1700000000 }))
      .toEqual({ messageId: 'm1', viewerJid: '201001112233@s.whatsapp.net', kind: 'delivered', at: 1700000000000 });
    expect(mapStatusReceipt(key, {})).toBeUndefined();
    expect(mapStatusReceipt({ ...key, participant: undefined }, { readTimestamp: 1700000000 })).toBeUndefined();
    expect(mapStatusReceipt({ ...key, remoteJid: '201001112233@s.whatsapp.net' }, { readTimestamp: 1700000000 })).toBeUndefined();
  });

  it('maps messages.update statuses on status keys', () => {
    const key = { remoteJid: 'status@broadcast', participant: '201001112233@s.whatsapp.net', id: 'm1' };
    expect(mapStatusUpdateReceipt(key, WAMessageStatus.READ, 5000)?.kind).toBe('viewed');
    expect(mapStatusUpdateReceipt(key, WAMessageStatus.DELIVERY_ACK, 5000)?.kind).toBe('delivered');
    expect(mapStatusUpdateReceipt(key, WAMessageStatus.SERVER_ACK, 5000)).toBeUndefined();
  });
});

describe('status routes and MCP tools (#499)', () => {
  it('serves create/list/get/cancel with boundary validation', async () => {
    const world = makeWorld();
    seedConnectedChat(world.memory, '201001112233@s.whatsapp.net', 'Ahmed', world.clock.now - 1000);
    const app = new Hono();
    registerStatusRoutes(app, { service: world.service });

    const bad = await app.request('/api/status-posts', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'text' }),
    });
    expect(bad.status).toBe(400);

    const created = await app.request('/api/status-posts', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind: 'text', text: 'Route post', audienceFilter: {}, scheduledAt: world.clock.now + 60_000,
      }),
    });
    expect(created.status).toBe(201);
    const createdBody = postOf(await created.json());
    expect(createdBody.status).toBe('scheduled');

    const list = await app.request('/api/status-posts');
    expect(list.status).toBe(200);
    const missing = await app.request('/api/status-posts/nope');
    expect(missing.status).toBe(404);
    const cancelled = await app.request(`/api/status-posts/${createdBody.id}/cancel`, { method: 'POST' });
    expect(cancelled.status).toBe(200);
    const again = await app.request(`/api/status-posts/${createdBody.id}/cancel`, { method: 'POST' });
    expect(again.status).toBe(409);
  });

  it('exposes MCP parity tools over the same service', async () => {
    const world = makeWorld();
    seedConnectedChat(world.memory, '201001112233@s.whatsapp.net', 'Ahmed', world.clock.now - 1000);
    const ctx: McpToolContext = {
      memoryStore: world.memory,
      whatsappClient: { getState: () => ({ state: 'connected', updatedAt: world.clock.now }) },
      moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub({ generateContent: async () => ({ text: '{}' }) }), world.memory),
      getDelivery: () => world.delivery,
      statusService: world.service,
    };
    const created = postOf(await statusTool('whatsapp_status_create').handler({
      kind: 'text', text: 'MCP post', scheduledAt: world.clock.now + 60_000,
    }, ctx));
    expect(created.status).toBe('scheduled');
    const listed = await statusTool('whatsapp_status_list').handler({}, ctx);
    expect(isRecord(listed) && Array.isArray(listed.posts) && listed.posts.length).toBe(1);
    const preview = await statusTool('whatsapp_status_preview_audience').handler({ filter: {} }, ctx);
    expect(isRecord(preview) && preview.count).toBe(1);
    await expectRejects(statusTool('whatsapp_status_create').handler({ kind: 'document', text: 'x' }, ctx), /kind must be/);
    const cancelled = postOf(await statusTool('whatsapp_status_cancel').handler({ id: created.id }, ctx));
    expect(cancelled.status).toBe('cancelled');
  });
});
