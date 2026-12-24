import { describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import type { GroupJoinRequestMethod, GroupMetadataSnapshot } from '../src/transport/group-admin';
import { GroupStore } from '../src/domain/group-store';
import {
  GroupAdminError,
  GroupAdminService,
  type GroupTransportPort,
} from '../src/agent/group-admin-service';
import {
  isCatalogEvent,
  mapGroupJoinPolicyChanged,
  validateCatalogData,
  type CatalogEmission,
} from '../src/domain/event-catalog';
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

// #501 slice 4: owner-configured join-request auto-policies — the named
// exclusion in slice 3 (#652). Policies are OFF by default and fail closed:
// evaluation runs on queue ingestion (poll + event) and on policy save,
// an opt-out refusal always wins over auto-approve, denylist rejection is
// checked before any approval, and auto decisions ride the same
// generation-fenced claims as manual decisions so the two can never
// double-decide. These tests pin that contract end to end.

const GROUP = '120363000000000001@g.us';
const SELF = '201000000000@s.whatsapp.net';
const MEMBER = '201000000002@s.whatsapp.net';
const REQUESTER = '201000000010@s.whatsapp.net';
const REQUESTER2 = '201000000011@s.whatsapp.net';
const REQUESTER3 = '201000000012@s.whatsapp.net';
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
  failDecide = false;
  decideStatuses = new Map<string, string>();
  decideCalls: Array<{ participants: string[]; action: string }> = [];
  /** When set, a decision waits on it after it is recorded, so a test can overlap two runs. */
  decideGate?: Promise<void>;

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
    return this.pending.map((entry) => ({ requestedAt: T0, ...entry }));
  }

  async updateGroupJoinRequests(_groupId: string, participants: string[], action: 'approve' | 'reject') {
    if (this.failDecide) throw new Error('socket closed');
    this.decideCalls.push({ participants: [...participants], action });
    if (this.decideGate) await this.decideGate;
    const results = participants.map((jid) => ({ jid, status: this.decideStatuses.get(jid) ?? '200' }));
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

describe('join auto-policy defaults + storage', () => {
  it('defaults OFF with no auto decisions until the owner configures a policy', async () => {
    const { service, transport, store } = harness();
    const policy = await service.getJoinPolicy(GROUP);
    expect(policy.enabled).toBe(false);
    expect(policy.autoApprove).toBe('none');
    expect(policy.revision).toBe(0);
    transport.pending = [{ jid: REQUESTER }];
    const result = await service.listJoinRequests(GROUP, { refresh: true });
    expect(result.pendingCount).toBe(1);
    expect(result.autoApproved).toBe(0);
    expect(transport.decideCalls).toHaveLength(0);
    expect(store.getJoinRequest(GROUP, REQUESTER)?.status).toBe('pending');
  });

  it('saving bumps the revision, audits, and emits a count-only policy-changed event', async () => {
    const { service, store, emissions } = harness();
    const saved = await service.updateJoinPolicy(GROUP, {
      enabled: true, autoApprove: 'allowlist', allowlist: [REQUESTER],
    }, 'ui');
    expect(saved.policy.revision).toBe(1);
    expect(saved.policy.allowlist).toEqual([REQUESTER]);
    const audit = store.listAdminAudit(GROUP);
    expect(audit.some((entry) => entry.action === 'join_policy_update' && entry.outcome.startsWith('done'))).toBe(true);
    const event = emissions.find((entry) => entry.event === 'group.join_policy_changed');
    expect(event).toBeDefined();
    expect(JSON.stringify(event?.data)).not.toContain(REQUESTER);
    const again = await service.updateJoinPolicy(GROUP, { enabled: false }, 'ui');
    expect(again.policy.revision).toBe(2);
    expect(again.policy.enabled).toBe(false);
  });

  it('non-admin self cannot read or write the policy', async () => {
    const { service } = harness({ selfRole: 'member' });
    await expectGroupError(service.getJoinPolicy(GROUP), 'not_admin');
    await expectGroupError(service.updateJoinPolicy(GROUP, { enabled: true }, 'ui'), 'not_admin');
  });
});

describe('join auto-policy validation at save (fail closed)', () => {
  it('rejects a JID on both lists, malformed JIDs, and out-of-bounds knobs', async () => {
    const { service } = harness();
    await expectGroupError(service.updateJoinPolicy(GROUP, {
      enabled: true, allowlist: [REQUESTER], denylist: [REQUESTER],
    }, 'ui'), 'invalid_policy');
    await expectGroupError(service.updateJoinPolicy(GROUP, {
      enabled: true, allowlist: ['not-a-jid'],
    }, 'ui'), 'invalid_policy');
    await expectGroupError(service.updateJoinPolicy(GROUP, {
      enabled: true, maxAutoDecisionsPerHour: 0,
    }, 'ui'), 'invalid_policy');
    await expectGroupError(service.updateJoinPolicy(GROUP, {
      enabled: true, maxAutoDecisionsPerHour: 1000,
    }, 'ui'), 'invalid_policy');
    await expectGroupError(service.updateJoinPolicy(GROUP, {
      enabled: true, autoApproveDelayMs: -1,
    }, 'ui'), 'invalid_policy');
    await expectGroupError(service.updateJoinPolicy(GROUP, {
      enabled: true, allowlist: Array.from({ length: 201 }, (_, i) => `20100000${String(i).padStart(4, '0')}@s.whatsapp.net`),
    }, 'ui'), 'invalid_policy');
    // A refused save changes nothing.
    const policy = await service.getJoinPolicy(GROUP);
    expect(policy.enabled).toBe(false);
    expect(policy.revision).toBe(0);
  });

  it('normalizes device-suffixed JIDs and deduplicates lists', async () => {
    const { service } = harness();
    const saved = await service.updateJoinPolicy(GROUP, {
      enabled: true, autoApprove: 'allowlist',
      allowlist: ['201000000010:4@s.whatsapp.net', REQUESTER],
    }, 'ui');
    expect(saved.policy.allowlist).toEqual([REQUESTER]);
  });
});

describe('join auto-policy evaluation on ingestion', () => {
  it('poll ingestion auto-approves allowlisted requesters and holds the rest', async () => {
    const { service, transport, store, emissions } = harness();
    await service.updateJoinPolicy(GROUP, {
      enabled: true, autoApprove: 'allowlist', allowlist: [REQUESTER],
    }, 'ui');
    transport.pending = [{ jid: REQUESTER }, { jid: REQUESTER2 }];
    const result = await service.listJoinRequests(GROUP, { refresh: true });
    expect(result.autoApproved).toBe(1);
    expect(result.pendingCount).toBe(1);
    expect(store.getJoinRequest(GROUP, REQUESTER)?.status).toBe('approved');
    expect(store.getJoinRequest(GROUP, REQUESTER2)?.status).toBe('pending');
    const audit = store.listAdminAudit(GROUP);
    expect(audit.some((entry) => entry.action === 'join_auto_approve')).toBe(true);
    const event = emissions.find((entry) => entry.event === 'group.join_request_approved');
    expect(event?.data).toMatchObject({ actor: 'policy', succeeded: 1 });
    expect(JSON.stringify(event?.data)).not.toContain(REQUESTER);
  });

  it('event ingestion auto-decides without waiting for a poll', async () => {
    const { service, transport, store } = harness();
    await service.updateJoinPolicy(GROUP, {
      enabled: true, autoApprove: 'allowlist', allowlist: [REQUESTER],
    }, 'ui');
    transport.pending = [{ jid: REQUESTER }];
    await service.ingestJoinRequestEvent({
      groupId: GROUP, participantJid: REQUESTER, action: 'created', method: 'non_admin_add',
    });
    expect(store.getJoinRequest(GROUP, REQUESTER)?.status).toBe('approved');
    expect(transport.decideCalls).toEqual([{ participants: [REQUESTER], action: 'approve' }]);
  });

  it('denylist auto-rejects and wins over auto-approve-all', async () => {
    const { service, transport, store } = harness();
    await service.updateJoinPolicy(GROUP, {
      enabled: true, autoApprove: 'all', autoRejectDenylist: true, denylist: [REQUESTER2],
    }, 'ui');
    transport.pending = [{ jid: REQUESTER }, { jid: REQUESTER2 }];
    const result = await service.listJoinRequests(GROUP, { refresh: true });
    expect(result.autoRejected).toBe(1);
    expect(result.autoApproved).toBe(1);
    expect(store.getJoinRequest(GROUP, REQUESTER2)?.status).toBe('rejected');
    expect(store.getJoinRequest(GROUP, REQUESTER)?.status).toBe('approved');
    const audit = store.listAdminAudit(GROUP);
    expect(audit.some((entry) => entry.action === 'join_auto_reject')).toBe(true);
  });

  it('opt-out refusal always wins over auto-approve: held pending, never transported', async () => {
    const { service, transport, store } = harness({ optedOut: new Set([REQUESTER]) });
    await service.updateJoinPolicy(GROUP, {
      enabled: true, autoApprove: 'all',
    }, 'ui');
    transport.pending = [{ jid: REQUESTER }, { jid: REQUESTER2 }];
    const result = await service.listJoinRequests(GROUP, { refresh: true });
    expect(result.autoApproved).toBe(1);
    expect(store.getJoinRequest(GROUP, REQUESTER)?.status).toBe('pending');
    expect(transport.decideCalls.flatMap((call) => call.participants)).not.toContain(REQUESTER);
    const audit = store.listAdminAudit(GROUP);
    expect(audit.some((entry) => entry.action === 'join_policy_eval' && entry.detail.includes('opted_out'))).toBe(true);
  });

  it('method filter holds auto-approve for unlisted request methods', async () => {
    const { service, transport, store } = harness();
    await service.updateJoinPolicy(GROUP, {
      enabled: true, autoApprove: 'all', approveMethods: ['invite_link'],
    }, 'ui');
    transport.pending = [
      { jid: REQUESTER, method: 'non_admin_add' },
      { jid: REQUESTER2, method: 'invite_link' },
    ];
    const result = await service.listJoinRequests(GROUP, { refresh: true });
    expect(result.autoApproved).toBe(1);
    expect(store.getJoinRequest(GROUP, REQUESTER)?.status).toBe('pending');
    expect(store.getJoinRequest(GROUP, REQUESTER2)?.status).toBe('approved');
  });

  it('approval delay holds young requests until they age past it', async () => {
    const { service, transport, store, tick } = harness();
    await service.updateJoinPolicy(GROUP, {
      enabled: true, autoApprove: 'all', autoApproveDelayMs: 10 * 60 * 1000,
    }, 'ui');
    transport.pending = [{ jid: REQUESTER, requestedAt: T0 + 2000 }];
    const first = await service.listJoinRequests(GROUP, { refresh: true });
    expect(first.autoApproved).toBe(0);
    expect(store.getJoinRequest(GROUP, REQUESTER)?.status).toBe('pending');
    tick(11 * 60 * 1000);
    const second = await service.listJoinRequests(GROUP, { refresh: true });
    expect(second.autoApproved).toBe(1);
    expect(store.getJoinRequest(GROUP, REQUESTER)?.status).toBe('approved');
  });

  it('hourly auto-decision cap holds the excess for manual review', async () => {
    const { service, transport, store } = harness();
    await service.updateJoinPolicy(GROUP, {
      enabled: true, autoApprove: 'all', maxAutoDecisionsPerHour: 1,
    }, 'ui');
    transport.pending = [{ jid: REQUESTER }, { jid: REQUESTER2 }];
    const result = await service.listJoinRequests(GROUP, { refresh: true });
    expect(result.autoApproved).toBe(1);
    expect(result.pendingCount).toBe(1);
    const audit = store.listAdminAudit(GROUP);
    expect(audit.some((entry) => entry.action === 'join_policy_eval' && entry.detail.includes('rate'))).toBe(true);
  });

  it('overlapping evaluations take turns, so the hourly cap holds across them (#869)', async () => {
    const { service, transport, store } = harness();
    transport.pending = [{ jid: REQUESTER }];
    await service.listJoinRequests(GROUP, { refresh: true });
    const gate = Promise.withResolvers<void>();
    transport.decideGate = gate.promise;
    const saving = service.updateJoinPolicy(GROUP, {
      enabled: true, autoApprove: 'all', maxAutoDecisionsPerHour: 1,
    }, 'ui');
    for (let turn = 0; turn < 50 && transport.decideCalls.length === 0; turn += 1) await Promise.resolve();
    expect(transport.decideCalls).toHaveLength(1);
    const ingesting = service.ingestJoinRequestEvent({
      groupId: GROUP, participantJid: REQUESTER2, action: 'created', method: 'non_admin_add',
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    gate.resolve();
    await Promise.all([saving, ingesting]);
    expect(transport.decideCalls).toEqual([{ participants: [REQUESTER], action: 'approve' }]);
    expect(store.getJoinRequest(GROUP, REQUESTER)?.status).toBe('approved');
    expect(store.getJoinRequest(GROUP, REQUESTER2)?.status).toBe('pending');
  });

  it('saving a policy evaluates the existing backlog immediately', async () => {
    const { service, transport, store } = harness();
    transport.pending = [{ jid: REQUESTER }];
    await service.listJoinRequests(GROUP, { refresh: true });
    const saved = await service.updateJoinPolicy(GROUP, {
      enabled: true, autoApprove: 'allowlist', allowlist: [REQUESTER],
    }, 'ui');
    expect(saved.autoApproved).toBe(1);
    expect(saved.pendingCount).toBe(0);
    expect(store.getJoinRequest(GROUP, REQUESTER)?.status).toBe('approved');
  });

  it('a transport failure during auto-decision leaves requests pending with claims released', async () => {
    const { service, transport, store } = harness();
    await service.updateJoinPolicy(GROUP, {
      enabled: true, autoApprove: 'all',
    }, 'ui');
    transport.pending = [{ jid: REQUESTER }];
    transport.failDecide = true;
    const result = await service.listJoinRequests(GROUP, { refresh: true });
    expect(result.autoApproved).toBe(0);
    const row = store.getJoinRequest(GROUP, REQUESTER);
    expect(row?.status).toBe('pending');
    expect(row?.claimedAt).toBeUndefined();
    transport.failDecide = false;
    const retry = await service.listJoinRequests(GROUP, { refresh: true });
    expect(retry.autoApproved).toBe(1);
  });
});

describe('join auto-policy fencing vs manual decisions', () => {
  it('a live manual claim blocks the policy from double-deciding', async () => {
    const { service, transport, store } = harness();
    await service.updateJoinPolicy(GROUP, {
      enabled: true, autoApprove: 'all',
    }, 'ui');
    transport.pending = [{ jid: REQUESTER }];
    // Seed the queue without evaluation, then claim as a manual decider would.
    store.reconcileJoinRequests(GROUP, [{ jid: REQUESTER, requestedAt: T0 }], T0 + 2000);
    const claimed = store.claimJoinRequests(GROUP, [REQUESTER], 'reject', T0 + 2000);
    expect(claimed).toEqual([REQUESTER]);
    const result = await service.listJoinRequests(GROUP, { refresh: true });
    expect(result.autoApproved).toBe(0);
    expect(transport.decideCalls).toHaveLength(0);
    expect(store.getJoinRequest(GROUP, REQUESTER)?.status).toBe('pending');
    store.releaseJoinRequestClaims(GROUP, [REQUESTER]);
    const after = await service.listJoinRequests(GROUP, { refresh: true });
    expect(after.autoApproved).toBe(1);
  });

  it('re-evaluation is idempotent: decided requests are never decided twice', async () => {
    const { service, transport } = harness();
    await service.updateJoinPolicy(GROUP, {
      enabled: true, autoApprove: 'all',
    }, 'ui');
    transport.pending = [{ jid: REQUESTER }];
    await service.listJoinRequests(GROUP, { refresh: true });
    await service.listJoinRequests(GROUP, { refresh: true });
    expect(transport.decideCalls).toHaveLength(1);
  });

  it('disabling the policy mid-queue stops further auto decisions', async () => {
    const { service, transport, store } = harness();
    await service.updateJoinPolicy(GROUP, {
      enabled: true, autoApprove: 'allowlist', allowlist: [REQUESTER],
    }, 'ui');
    await service.updateJoinPolicy(GROUP, { enabled: false }, 'ui');
    transport.pending = [{ jid: REQUESTER }];
    const result = await service.listJoinRequests(GROUP, { refresh: true });
    expect(result.autoApproved).toBe(0);
    expect(store.getJoinRequest(GROUP, REQUESTER)?.status).toBe('pending');
  });
});

describe('join auto-policy catalog + MCP + REST surfaces', () => {
  it('catalog carries the policy-changed event with field names only', () => {
    expect(isCatalogEvent('group.join_policy_changed')).toBe(true);
    const changed = mapGroupJoinPolicyChanged({
      groupId: GROUP, changedFields: ['enabled', 'allowlist'], revision: 3,
    });
    expect(validateCatalogData(changed.event, changed.data)).toMatchObject({ ok: true });
    expect(JSON.stringify(changed.data)).not.toContain(REQUESTER);
  });

  it('MCP exposes policy get + update bound to the service', async () => {
    const { service, transport } = harness();
    const get = groupTools.find((tool) => tool.name === 'whatsapp_group_join_policy_get');
    const update = groupTools.find((tool) => tool.name === 'whatsapp_group_join_policy_update');
    expect(get?.readOnly).toBe(true);
    expect(update).toBeDefined();
    const memoryStore = new MemoryStore({ dataDir: ':memory:' });
    const ctx: McpToolContext = {
      memoryStore,
      moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memoryStore),
      whatsappClient: new WhatsAppSocketClient(),
      getDelivery: () => new SendIntentService({ memoryStore, sendText: async () => ({ messageId: 'mcp-test' }) }),
      groupAdmin: service,
    };
    if (!get || !update) throw new Error('missing policy tools');
    transport.pending = [{ jid: REQUESTER }];
    await service.listJoinRequests(GROUP, { refresh: true });
    const saved = await update.handler(
      { groupId: GROUP, enabled: true, autoApprove: 'allowlist', allowlist: [REQUESTER] }, ctx,
    );
    if (!isRecord(saved)) throw new Error('expected policy payload');
    expect(saved.autoApproved).toBe(1);
    const read = await get.handler({ groupId: GROUP }, ctx);
    if (!isRecord(read) || !isRecord(read.policy)) throw new Error('expected policy read');
    expect(read.policy.enabled).toBe(true);
    let rejected = false;
    try {
      await update.handler({ groupId: GROUP, allowlist: [REQUESTER], denylist: [REQUESTER] }, ctx);
    } catch {
      rejected = true;
    }
    expect(rejected).toBe(true);
    memoryStore.close();
  });

  it('REST reads, writes, and validates the policy with honest error mapping', async () => {
    const { service, transport } = harness();
    transport.pending = [{ jid: REQUESTER }, { jid: REQUESTER3 }];
    const memoryStore = new MemoryStore({ dataDir: ':memory:' });
    const server = createApiServer({
      memoryStore,
      whatsappClient: new WhatsAppSocketClient(),
      moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memoryStore),
      sse: new SSEBroadcaster(),
      groupAdmin: service,
    });
    const groupPath = `/api/groups/${encodeURIComponent(GROUP)}`;
    const initial = await server.request(`${groupPath}/join-policy`);
    expect(initial.status).toBe(200);
    const initialBody = await jsonRecord(initial);
    expect(isRecord(initialBody.policy) ? initialBody.policy.enabled : '').toBe(false);

    const saved = await server.request(`${groupPath}/join-policy`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true, autoApprove: 'allowlist', allowlist: [REQUESTER] }),
    });
    expect(saved.status).toBe(200);
    const savedBody = await jsonRecord(saved);
    expect(savedBody.autoApproved).toBe(0);

    const listed = await server.request(`${groupPath}/join-requests?refresh=1`);
    const listedBody = await jsonRecord(listed);
    expect(listedBody.autoApproved).toBe(1);
    expect(listedBody.pendingCount).toBe(1);

    const invalid = await server.request(`${groupPath}/join-policy`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ allowlist: [REQUESTER], denylist: [REQUESTER] }),
    });
    expect(invalid.status).toBe(400);
    const invalidBody = await jsonRecord(invalid);
    expect(invalidBody.code).toBe('invalid_policy');
    memoryStore.close();
  });
});
