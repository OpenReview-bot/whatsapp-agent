import { describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import {
  normalizeJoinRequestEvent,
  normalizeJoinRequestList,
  type GroupJoinRequestMethod,
  type GroupMetadataSnapshot,
} from '../src/transport/group-admin';
import { GroupStore } from '../src/domain/group-store';
import {
  GroupAdminError,
  GroupAdminService,
  type GroupTransportPort,
} from '../src/agent/group-admin-service';
import {
  isCatalogEvent,
  mapGroupJoinRequestDecided,
  mapGroupJoinRequestReceived,
  validateCatalogData,
  type CatalogEmission,
} from '../src/domain/event-catalog';
import { transportCapabilities } from '../src/transport/capabilities';
import { groupTools } from '../src/mcp/tools/groups';
import type { McpToolContext } from '../src/mcp/tool-registry';
import { MemoryStore } from '../src/domain/memory-store';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { GeminiClient } from '../src/ai/gemini-client';
import { createApiServer } from '../src/server/api';
import { SSEBroadcaster } from '../src/server/sse';
import { WhatsAppSocketClient } from '../src/transport/whatsapp-socket';
import { SendIntentService } from '../src/domain/send-intent-service';
import { isRecord } from '../src/domain/sqlite-values';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

// #501 slice 3: the group join-request approve/reject queue — the named
// remainder after slices 1+2. Baileys exposes pending requests through
// groupRequestParticipantsList/Update plus a 'group.join-request' event
// (created/revoked/rejected, wired only for the non-admin-add stub today),
// so the poll is authoritative and the event is a fast path. These tests
// pin: poll reconciliation with generation fencing, event ingestion,
// admin-only fail-closed decisions, opt-out refusal on approve, claim
// fencing against double decisions, transport-failure honesty (unknown
// outcomes stay pending), audit completeness, and count-only catalog
// events that never carry requester JIDs.

const GROUP = '120363000000000001@g.us';
const SELF = '201000000000@s.whatsapp.net';
const MEMBER = '201000000002@s.whatsapp.net';
const REQUESTER = '201000000010@s.whatsapp.net';
const REQUESTER2 = '201000000011@s.whatsapp.net';
const REQUESTER_LID = '88481234567891@lid';
const T0 = 1_700_000_000_000;
const CODE_A = 'AbCdEfGhIjKlMnOpQrStUv';

function snapshot(partial: Partial<GroupMetadataSnapshot> = {}): GroupMetadataSnapshot {
  return {
    groupId: GROUP,
    subject: 'Shop team',
    ownerJid: SELF,
    announce: false,
    restrict: true,
    memberAddMode: false,
    joinApprovalMode: true,
    participantCount: 2,
    participants: [
      { jid: SELF, role: 'superadmin' },
      { jid: MEMBER, role: 'member' },
    ],
    selfRole: 'superadmin',
    inviteCode: CODE_A,
    fetchedAt: T0,
    ...partial,
  };
}

class FakeTransport implements GroupTransportPort {
  metadata: GroupMetadataSnapshot;
  pending: Array<{ jid: string; requestedAt?: number; method?: GroupJoinRequestMethod }> = [];
  listCalls = 0;
  failList = false;
  failDecide = false;
  decideStatuses = new Map<string, string>();
  decideCalls: Array<{ participants: string[]; action: string }> = [];

  constructor(metadata: GroupMetadataSnapshot) {
    this.metadata = metadata;
  }

  selfJids(): string[] { return [SELF]; }

  async getGroupMetadata(): Promise<GroupMetadataSnapshot> {
    return { ...this.metadata, fetchedAt: T0 + 1000 };
  }
  async getGroupInviteCode(): Promise<string | undefined> { return CODE_A; }
  async revokeGroupInvite(): Promise<string | undefined> { return CODE_A; }
  async createGroup(): Promise<GroupMetadataSnapshot> { return snapshot(); }
  async updateGroupParticipants(): Promise<Array<{ jid: string; status: string }>> { return []; }
  async updateGroupSubject(): Promise<void> {}
  async updateGroupDescription(): Promise<void> {}
  async updateGroupPicture(): Promise<void> {}
  async setGroupAnnouncement(): Promise<void> {}
  async setGroupLocked(): Promise<void> {}
  async setGroupMemberAddMode(): Promise<void> {}
  async setGroupJoinApprovalMode(): Promise<void> {}
  async setGroupEphemeral(): Promise<void> {}
  async leaveGroup(): Promise<void> {}

  async listGroupJoinRequests() {
    this.listCalls++;
    if (this.failList) throw new Error('socket closed');
    return this.pending.map((entry) => ({ requestedAt: T0, ...entry }));
  }

  async updateGroupJoinRequests(_groupId: string, participants: string[], action: 'approve' | 'reject') {
    if (this.failDecide) throw new Error('socket closed');
    this.decideCalls.push({ participants: [...participants], action });
    const results = participants.map((jid) => ({ jid, status: this.decideStatuses.get(jid) ?? '200' }));
    // WhatsApp drops decided requests from the pending list.
    const decided = new Set(results.filter((entry) => entry.status === '200').map((entry) => entry.jid));
    this.pending = this.pending.filter((entry) => !decided.has(entry.jid));
    return results;
  }
}

function harness(options: { selfRole?: GroupMetadataSnapshot['selfRole']; optedOut?: Set<string> } = {}) {
  const db = new Database(':memory:');
  const store = new GroupStore(db);
  const transport = new FakeTransport(snapshot(
    options.selfRole ? { selfRole: options.selfRole } : {},
  ));
  const emissions: CatalogEmission[] = [];
  let now = T0 + 2000;
  const service = new GroupAdminService({
    transport,
    store,
    sendInviteText: async () => { throw new Error('unused'); },
    isOptedOut: (chatId) => options.optedOut?.has(chatId) ?? false,
    policyRevision: () => 1,
    emitCatalog: (emission) => emissions.push(emission),
    now: () => now,
  });
  return { db, store, transport, service, emissions, tick: (ms: number) => { now += ms; } };
}

async function expectGroupError(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(GroupAdminError);
    expect(error instanceof GroupAdminError ? error.code : '').toBe(code);
    return;
  }
  throw new Error(`Expected GroupAdminError ${code}`);
}

async function jsonRecord(response: Response): Promise<Record<string, unknown>> {
  const body: unknown = await response.json();
  if (!isRecord(body)) throw new Error('Expected JSON object body');
  return body;
}

describe('join-request normalization', () => {
  it('normalizes Baileys membership_approval_request attrs', () => {
    const normalized = normalizeJoinRequestList([
      { jid: REQUESTER, request_time: '1700000000', request_method: 'invite_link' },
      { jid: '201000000011:3@s.whatsapp.net' },
      { jid: 'not-a-jid' },
      { noJid: 'x' },
      'junk',
    ], T0);
    expect(normalized).toEqual([
      { jid: REQUESTER, requestedAt: 1_700_000_000_000, method: 'invite_link' },
      { jid: REQUESTER2, requestedAt: T0 },
    ]);
  });

  it('deduplicates repeated requesters in one poll', () => {
    const normalized = normalizeJoinRequestList([{ jid: REQUESTER }, { jid: REQUESTER }], T0);
    expect(normalized).toHaveLength(1);
  });

  it('normalizes the group.join-request event and rejects malformed ones', () => {
    expect(normalizeJoinRequestEvent({
      id: GROUP, author: MEMBER, participant: REQUESTER_LID, participantPn: REQUESTER,
      action: 'created', method: 'non_admin_add',
    })).toEqual({
      groupId: GROUP, participantJid: REQUESTER, participantLid: REQUESTER_LID,
      action: 'created', method: 'non_admin_add',
    });
    expect(normalizeJoinRequestEvent({ id: GROUP, participant: REQUESTER, action: 'approved' })).toBeUndefined();
    expect(normalizeJoinRequestEvent({ id: 'x@g.us', participant: REQUESTER, action: 'created' })).toBeUndefined();
    expect(normalizeJoinRequestEvent(null)).toBeUndefined();
  });
});

describe('join-request queue ingestion', () => {
  it('poll stores pending requests and emits a count-only received event', async () => {
    const { service, transport, emissions } = harness();
    transport.pending = [{ jid: REQUESTER, requestedAt: T0, method: 'invite_link' }];
    const result = await service.listJoinRequests(GROUP, { refresh: true });
    expect(result.requests).toHaveLength(1);
    expect(result.requests[0]).toMatchObject({ jid: REQUESTER, status: 'pending', generation: 1, source: 'poll' });
    expect(result.pendingCount).toBe(1);
    const received = emissions.filter((entry) => entry.event === 'group.join_request_received');
    expect(received).toHaveLength(1);
    expect(received[0]?.data).toMatchObject({ chatId: GROUP, newCount: 1, pendingCount: 1 });
    expect(JSON.stringify(received[0]?.data)).not.toContain(REQUESTER);
  });

  it('poll reconciles: vanished pending requests resolve externally, reappearing ones fence a new generation', async () => {
    const { service, transport, store } = harness();
    transport.pending = [{ jid: REQUESTER }, { jid: REQUESTER2 }];
    await service.listJoinRequests(GROUP, { refresh: true });
    transport.pending = [{ jid: REQUESTER2 }];
    const second = await service.listJoinRequests(GROUP, { refresh: true });
    expect(second.pendingCount).toBe(1);
    const all = store.listJoinRequests(GROUP, { includeResolved: true });
    expect(all.find((entry) => entry.jid === REQUESTER)?.status).toBe('resolved_external');
    transport.pending = [{ jid: REQUESTER }, { jid: REQUESTER2 }];
    const third = await service.listJoinRequests(GROUP, { refresh: true });
    const reappeared = third.requests.find((entry) => entry.jid === REQUESTER);
    expect(reappeared?.status).toBe('pending');
    expect(reappeared?.generation).toBe(2);
  });

  it('serves the stored queue without a poll when refresh is not asked', async () => {
    const { service, transport } = harness();
    transport.pending = [{ jid: REQUESTER }];
    await service.listJoinRequests(GROUP, { refresh: true });
    const cached = await service.listJoinRequests(GROUP);
    expect(cached.refreshed).toBe(false);
    expect(cached.requests).toHaveLength(1);
    expect(transport.listCalls).toBe(1);
  });

  it('a failed poll fails closed for refresh but serves the stored queue stale', async () => {
    const { service, transport } = harness();
    transport.pending = [{ jid: REQUESTER }];
    await service.listJoinRequests(GROUP, { refresh: true });
    transport.failList = true;
    const stale = await service.listJoinRequests(GROUP, { refresh: true });
    expect(stale.refreshed).toBe(false);
    expect(stale.requests).toHaveLength(1);
  });

  it('non-admin self cannot read or decide the queue', async () => {
    const { service, transport } = harness({ selfRole: 'member' });
    transport.pending = [{ jid: REQUESTER }];
    await expectGroupError(service.listJoinRequests(GROUP, { refresh: true }), 'not_admin');
    await expectGroupError(service.decideJoinRequests(GROUP, 'approve', [REQUESTER], { source: 'ui' }), 'not_admin');
    expect(transport.decideCalls).toHaveLength(0);
  });

  it('event ingestion upserts created and resolves revoked/rejected', async () => {
    const { service, store, emissions } = harness();
    await service.ingestJoinRequestEvent({
      groupId: GROUP, participantJid: REQUESTER, action: 'created', method: 'non_admin_add',
    });
    expect(store.listJoinRequests(GROUP)).toHaveLength(1);
    await service.ingestJoinRequestEvent({
      groupId: GROUP, participantJid: REQUESTER, action: 'revoked',
    });
    expect(store.listJoinRequests(GROUP)).toHaveLength(0);
    const all = store.listJoinRequests(GROUP, { includeResolved: true });
    expect(all[0]?.status).toBe('revoked');
    expect(emissions.some((entry) => entry.event === 'group.join_request_received')).toBe(true);
  });
});

describe('join-request decisions', () => {
  it('approve decides through the transport, stores the outcome, audits, and emits counts only', async () => {
    const { service, transport, store, emissions } = harness();
    transport.pending = [{ jid: REQUESTER }, { jid: REQUESTER2 }];
    await service.listJoinRequests(GROUP, { refresh: true });
    const result = await service.decideJoinRequests(GROUP, 'approve', [REQUESTER], { source: 'ui' });
    expect(result.results).toEqual([{ jid: REQUESTER, outcome: 'ok', status: '200' }]);
    expect(result.pendingCount).toBe(1);
    const decided = store.listJoinRequests(GROUP, { includeResolved: true })
      .find((entry) => entry.jid === REQUESTER);
    expect(decided?.status).toBe('approved');
    expect(decided?.decidedAt).toBeGreaterThan(0);
    const audit = store.listAdminAudit(GROUP);
    expect(audit.some((entry) => entry.action === 'join_approve' && entry.outcome.startsWith('done'))).toBe(true);
    const event = emissions.find((entry) => entry.event === 'group.join_request_approved');
    expect(event?.data).toMatchObject({ requested: 1, succeeded: 1, failed: 0 });
    expect(JSON.stringify(event?.data)).not.toContain(REQUESTER);
  });

  it('reject is symmetric and never messages the requester', async () => {
    const { service, transport, store } = harness();
    transport.pending = [{ jid: REQUESTER }];
    await service.listJoinRequests(GROUP, { refresh: true });
    const result = await service.decideJoinRequests(GROUP, 'reject', [REQUESTER], { source: 'mcp' });
    expect(result.results[0]?.outcome).toBe('ok');
    expect(store.listJoinRequests(GROUP, { includeResolved: true })[0]?.status).toBe('rejected');
  });

  it('refuses opted-out approvals before the transport; reject stays allowed', async () => {
    const { service, transport } = harness({ optedOut: new Set([REQUESTER]) });
    transport.pending = [{ jid: REQUESTER }];
    await service.listJoinRequests(GROUP, { refresh: true });
    const approve = await service.decideJoinRequests(GROUP, 'approve', [REQUESTER], { source: 'ui' });
    expect(approve.results).toEqual([{ jid: REQUESTER, outcome: 'refused', reason: 'recipient_opted_out' }]);
    expect(transport.decideCalls).toHaveLength(0);
    const reject = await service.decideJoinRequests(GROUP, 'reject', [REQUESTER], { source: 'ui' });
    expect(reject.results[0]?.outcome).toBe('ok');
  });

  it('refuses requesters who are not pending, already participants, self, or malformed', async () => {
    const { service, transport } = harness();
    transport.pending = [{ jid: REQUESTER }];
    await service.listJoinRequests(GROUP, { refresh: true });
    const result = await service.decideJoinRequests(
      GROUP, 'approve', [REQUESTER2, MEMBER, SELF, 'junk'], { source: 'ui' },
    );
    const byJid = new Map(result.results.map((entry) => [entry.jid, entry]));
    expect(byJid.get(REQUESTER2)?.reason).toBe('not_pending');
    expect(byJid.get(MEMBER)?.reason).toBe('already_participant');
    expect(byJid.get(SELF)?.reason).toBe('self_protection');
    expect(transport.decideCalls).toHaveLength(0);
  });

  it('a transport failure leaves requests pending for retry, never decided', async () => {
    const { service, transport, store } = harness();
    transport.pending = [{ jid: REQUESTER }];
    await service.listJoinRequests(GROUP, { refresh: true });
    transport.failDecide = true;
    await expectGroupError(service.decideJoinRequests(GROUP, 'approve', [REQUESTER], { source: 'ui' }), 'transport_failed');
    expect(store.listJoinRequests(GROUP)[0]?.status).toBe('pending');
    transport.failDecide = false;
    const retry = await service.decideJoinRequests(GROUP, 'approve', [REQUESTER], { source: 'ui' });
    expect(retry.results[0]?.outcome).toBe('ok');
  });

  it('per-request transport failures stay pending while successes decide (partial honesty)', async () => {
    const { service, transport, store } = harness();
    transport.pending = [{ jid: REQUESTER }, { jid: REQUESTER2 }];
    await service.listJoinRequests(GROUP, { refresh: true });
    transport.decideStatuses.set(REQUESTER2, '401');
    const result = await service.decideJoinRequests(GROUP, 'approve', [REQUESTER, REQUESTER2], { source: 'ui' });
    const byJid = new Map(result.results.map((entry) => [entry.jid, entry]));
    expect(byJid.get(REQUESTER)?.outcome).toBe('ok');
    expect(byJid.get(REQUESTER2)).toMatchObject({ outcome: 'failed', status: '401' });
    const rows = store.listJoinRequests(GROUP, { includeResolved: true });
    expect(rows.find((entry) => entry.jid === REQUESTER2)?.status).toBe('pending');
    expect(rows.find((entry) => entry.jid === REQUESTER2)?.lastError).toBe('401');
  });

  it('claim fencing: a second decision on the same generation cannot double-decide', async () => {
    const { service, transport, store } = harness();
    transport.pending = [{ jid: REQUESTER }];
    await service.listJoinRequests(GROUP, { refresh: true });
    const claimed = store.claimJoinRequests(GROUP, [REQUESTER], 'approve', T0 + 3000);
    expect(claimed).toEqual([REQUESTER]);
    // A concurrent decision sees the claim and refuses instead of deciding twice.
    const concurrent = await service.decideJoinRequests(GROUP, 'approve', [REQUESTER], { source: 'ui' });
    expect(concurrent.results[0]).toMatchObject({ outcome: 'refused', reason: 'decision_in_flight' });
    expect(transport.decideCalls).toHaveLength(0);
    store.releaseJoinRequestClaims(GROUP, [REQUESTER]);
    const after = await service.decideJoinRequests(GROUP, 'approve', [REQUESTER], { source: 'ui' });
    expect(after.results[0]?.outcome).toBe('ok');
  });

  it('decision rate limit applies like other group mutations', async () => {
    const db = new Database(':memory:');
    const store = new GroupStore(db);
    const transport = new FakeTransport(snapshot());
    transport.pending = [{ jid: REQUESTER }];
    const service = new GroupAdminService({
      transport, store,
      sendInviteText: async () => { throw new Error('unused'); },
      isOptedOut: () => false, policyRevision: () => 1, now: () => T0 + 2000,
      mutationLimit: 1,
    });
    await service.listJoinRequests(GROUP, { refresh: true });
    await service.decideJoinRequests(GROUP, 'reject', [REQUESTER], { source: 'ui' });
    transport.pending = [{ jid: REQUESTER2 }];
    await service.listJoinRequests(GROUP, { refresh: true });
    await expectGroupError(service.decideJoinRequests(GROUP, 'reject', [REQUESTER2], { source: 'ui' }), 'rate_limited');
  });
});

describe('join-request catalog + capability + MCP surfaces', () => {
  it('catalog carries the three join-request events with count-only payloads', () => {
    for (const name of ['group.join_request_received', 'group.join_request_approved', 'group.join_request_rejected']) {
      expect(isCatalogEvent(name)).toBe(true);
    }
    const received = mapGroupJoinRequestReceived({ groupId: GROUP, newCount: 2, pendingCount: 3 });
    expect(validateCatalogData(received.event, received.data)).toMatchObject({ ok: true });
    const decided = mapGroupJoinRequestDecided({ groupId: GROUP, action: 'reject', requested: 1, succeeded: 1, failed: 0 });
    expect(decided.event).toBe('group.join_request_rejected');
    expect(validateCatalogData(decided.event, decided.data)).toMatchObject({ ok: true });
  });

  it('capability reason names the join-request queue; Meta stays unsupported', () => {
    const baileys = transportCapabilities('baileys').find((entry) => entry.feature === 'group-admin');
    expect(baileys?.reason).toContain('groupRequestParticipantsUpdate');
    const meta = transportCapabilities('meta-cloud').find((entry) => entry.feature === 'group-admin');
    expect(meta?.supported).toBe(false);
  });

  it('MCP exposes list + decide tools bound to the service', async () => {
    const { service, transport } = harness();
    transport.pending = [{ jid: REQUESTER }];
    const list = groupTools.find((tool) => tool.name === 'whatsapp_group_join_requests');
    const decide = groupTools.find((tool) => tool.name === 'whatsapp_group_join_request_decide');
    expect(list?.readOnly).toBe(true);
    expect(decide).toBeDefined();
    const memoryStore = new MemoryStore({ dataDir: ':memory:' });
    const ctx: McpToolContext = {
      memoryStore,
      moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memoryStore),
      whatsappClient: new WhatsAppSocketClient(),
      getDelivery: () => new SendIntentService({ memoryStore, sendText: async () => ({ messageId: 'mcp-test' }) }),
      groupAdmin: service,
    };
    if (!list || !decide) throw new Error('missing join-request tools');
    const listed = await list.handler({ groupId: GROUP, refresh: true }, ctx);
    if (!isRecord(listed)) throw new Error('expected list payload');
    expect(listed.pendingCount).toBe(1);
    const decided = await decide.handler(
      { groupId: GROUP, action: 'approve', participants: [REQUESTER] }, ctx,
    );
    if (!isRecord(decided) || !Array.isArray(decided.results)) throw new Error('expected decision payload');
    const firstResult: unknown = decided.results[0];
    expect(isRecord(firstResult) ? firstResult.outcome : '').toBe('ok');
    let rejected = false;
    try {
      await decide.handler({ groupId: GROUP, action: 'maybe', participants: [REQUESTER] }, ctx);
    } catch {
      rejected = true;
    }
    expect(rejected).toBe(true);
    memoryStore.close();
  });

  it('error type stays GroupAdminError for queue guards', async () => {
    const { service } = harness();
    await expectGroupError(service.listJoinRequests('nope', { refresh: true }), 'invalid_group');
  });
});

describe('join-request REST surface', () => {
  it('lists with refresh and decides over REST with honest error mapping', async () => {
    const { service, transport } = harness();
    transport.pending = [{ jid: REQUESTER }, { jid: REQUESTER2 }];
    const memoryStore = new MemoryStore({ dataDir: ':memory:' });
    const server = createApiServer({
      memoryStore,
      whatsappClient: new WhatsAppSocketClient(),
      moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memoryStore),
      sse: new SSEBroadcaster(),
      groupAdmin: service,
    });
    const groupPath = `/api/groups/${encodeURIComponent(GROUP)}`;
    const listed = await server.request(`${groupPath}/join-requests?refresh=1`);
    expect(listed.status).toBe(200);
    const listedBody = await jsonRecord(listed);
    expect(listedBody.pendingCount).toBe(2);
    expect(Array.isArray(listedBody.requests) ? listedBody.requests.length : -1).toBe(2);

    const decided = await server.request(`${groupPath}/join-requests/decide`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'reject', participants: [REQUESTER2] }),
    });
    expect(decided.status).toBe(200);
    const decidedBody = await jsonRecord(decided);
    expect(decidedBody.pendingCount).toBe(1);

    const bad = await server.request(`${groupPath}/join-requests/decide`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'maybe', participants: [REQUESTER] }),
    });
    expect(bad.status).toBe(400);

    const notPending = await server.request(`${groupPath}/join-requests/decide`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'approve', participants: [REQUESTER2] }),
    });
    expect(notPending.status).toBe(200);
    const notPendingBody = await jsonRecord(notPending);
    const firstResult: unknown = Array.isArray(notPendingBody.results) ? notPendingBody.results[0] : undefined;
    expect(isRecord(firstResult) ? firstResult.reason : '').toBe('not_pending');
    memoryStore.close();
  });
});
