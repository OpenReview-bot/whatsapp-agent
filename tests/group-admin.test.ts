import { describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eraseContact, exportContact } from '../src/persistence/data-subject/data-subject';
import {
  diffGroupMetadata,
  inviteLinkForCode,
  isGroupJid,
  isValidInviteCode,
  normalizeGroupMetadata,
  type GroupMetadataSnapshot,
} from '../src/transport/group-admin';
import { GroupStore } from '../src/domain/group-store';
import {
  GroupAdminError,
  GroupAdminService,
  type GroupAdminErrorCode,
  type GroupTransportPort,
} from '../src/agent/group-admin-service';
import { transportCapabilities, supportsFeature } from '../src/transport/capabilities';
import {
  isCatalogEvent,
  mapGroupInviteRevoked,
  mapGroupMetadataChanged,
  sanitizeCatalogData,
  validateCatalogData,
  type CatalogEmission,
} from '../src/domain/event-catalog';
import { WEBHOOK_EVENTS } from '../src/crm/types';
import { MemoryStore } from '../src/domain/memory-store';
import { SendIntentService } from '../src/domain/send-intent-service';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { GeminiClient } from '../src/ai/gemini-client';
import { createApiServer } from '../src/server/api';
import { SSEBroadcaster } from '../src/server/sse';
import { WhatsAppSocketClient } from '../src/transport/whatsapp-socket';
import { groupTools } from '../src/mcp/tools/groups';
import type { McpToolContext } from '../src/mcp/tool-registry';
import { isRecord } from '../src/domain/sqlite-values';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

// #501 slice 1: group metadata + invite lifecycle. These tests pin the slice:
// normalization and self-role detection, the durable metadata store with drift
// detection, admin-only invite mutation guards, invite rotation invalidation,
// ledger-routed invite sends with opt-out refusal, catalog events that never
// carry the invite code, and honest capability rows.

const GROUP = '120363000000000001@g.us';
const SELF = '201000000000@s.whatsapp.net';
const SELF_LID = '88481234567890@lid';
const MEMBER = '201000000001@s.whatsapp.net';
const RECIPIENT = '201000000002@s.whatsapp.net';
const T0 = 1_700_000_000_000;
const CODE_A = 'AbCdEfGhIjKlMnOpQrStUv';
const CODE_B = 'ZyXwVuTsRqPoNmLkJiHgFe';

function baileysMetadata(partial: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: GROUP,
    subject: 'Shop team',
    desc: 'Daily ops',
    owner: SELF,
    announce: false,
    restrict: true,
    memberAddMode: false,
    joinApprovalMode: true,
    ephemeralDuration: 86400,
    size: 2,
    participants: [
      { id: SELF, admin: 'superadmin' },
      { id: MEMBER, admin: null },
    ],
    inviteCode: CODE_A,
    ...partial,
  };
}

function snapshot(partial: Partial<GroupMetadataSnapshot> = {}): GroupMetadataSnapshot {
  return {
    groupId: GROUP,
    subject: 'Shop team',
    description: 'Daily ops',
    ownerJid: SELF,
    announce: false,
    restrict: true,
    memberAddMode: false,
    joinApprovalMode: true,
    ephemeralDuration: 86400,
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

class FakeGroupTransport implements GroupTransportPort {
  metadata: GroupMetadataSnapshot;
  code: string | undefined = CODE_A;
  revoked = 0;
  metadataCalls = 0;
  failMetadata = false;

  constructor(metadata: GroupMetadataSnapshot) {
    this.metadata = metadata;
  }

  async getGroupMetadata(): Promise<GroupMetadataSnapshot> {
    this.metadataCalls++;
    if (this.failMetadata) throw new Error('socket closed');
    return { ...this.metadata, inviteCode: this.code, fetchedAt: T0 + this.metadataCalls * 1000 };
  }

  async getGroupInviteCode(): Promise<string | undefined> {
    return this.code;
  }

  async revokeGroupInvite(): Promise<string | undefined> {
    this.revoked++;
    this.code = CODE_B;
    return this.code;
  }

  // Slice 2 port surface: slice 1 tests never drive these; they fail loudly
  // if a slice 1 path ever reaches for them.
  selfJids(): string[] { return [SELF]; }
  async createGroup(): Promise<GroupMetadataSnapshot> { throw new Error('not used in slice 1 tests'); }
  async updateGroupParticipants(): Promise<Array<{ jid: string; status: string }>> { throw new Error('not used in slice 1 tests'); }
  async updateGroupSubject(): Promise<void> { throw new Error('not used in slice 1 tests'); }
  async updateGroupDescription(): Promise<void> { throw new Error('not used in slice 1 tests'); }
  async updateGroupPicture(): Promise<void> { throw new Error('not used in slice 1 tests'); }
  async setGroupAnnouncement(): Promise<void> { throw new Error('not used in slice 1 tests'); }
  async setGroupLocked(): Promise<void> { throw new Error('not used in slice 1 tests'); }
  async setGroupMemberAddMode(): Promise<void> { throw new Error('not used in slice 1 tests'); }
  async setGroupJoinApprovalMode(): Promise<void> { throw new Error('not used in slice 1 tests'); }
  async setGroupEphemeral(): Promise<void> { throw new Error('not used in slice 1 tests'); }
  async leaveGroup(): Promise<void> { throw new Error('not used in slice 1 tests'); }
  async listGroupJoinRequests(): Promise<never> { throw new Error('not used in slice 1 tests'); }
  async updateGroupJoinRequests(): Promise<never> { throw new Error('not used in slice 1 tests'); }
}

function makeService(transport: FakeGroupTransport, options: { optedOut?: boolean; memoryStore?: MemoryStore } = {}) {
  const memoryStore = options.memoryStore ?? new MemoryStore({ dataDir: ':memory:' });
  const sentTexts: Array<{ chatId: string; text: string }> = [];
  const sendIntents = new SendIntentService({
    memoryStore,
    sendText: async (chatId, text) => {
      sentTexts.push({ chatId, text });
      return { messageId: `sent-${sentTexts.length}` };
    },
  });
  const emissions: CatalogEmission[] = [];
  const service = new GroupAdminService({
    transport,
    store: memoryStore.getGroupStore(),
    sendInviteText: (input) => sendIntents.sendText(input),
    isOptedOut: () => options.optedOut === true,
    policyRevision: () => 7,
    emitCatalog: (emission) => { emissions.push(emission); },
    now: () => T0,
  });
  return { service, memoryStore, sentTexts, emissions, sendIntents };
}

async function expectGroupError(promise: Promise<unknown>, code: GroupAdminErrorCode): Promise<void> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(GroupAdminError);
    if (error instanceof GroupAdminError) expect(error.code).toBe(code);
    return;
  }
  throw new Error(`Expected GroupAdminError ${code}`);
}

describe('group jid and invite code validation (#501)', () => {
  it('accepts only bounded group jids', () => {
    expect(isGroupJid(GROUP)).toBe(true);
    expect(isGroupJid(SELF)).toBe(false);
    expect(isGroupJid('120363000000000001@g.us.evil')).toBe(false);
    expect(isGroupJid('@g.us')).toBe(false);
    expect(isGroupJid(`${'1'.repeat(40)}@g.us`)).toBe(false);
    expect(isGroupJid(42)).toBe(false);
  });

  it('accepts only bounded invite codes and builds the public link', () => {
    expect(isValidInviteCode(CODE_A)).toBe(true);
    expect(isValidInviteCode('short')).toBe(false);
    expect(isValidInviteCode('has space in it ok')).toBe(false);
    expect(isValidInviteCode('x'.repeat(80))).toBe(false);
    expect(inviteLinkForCode(CODE_A)).toBe(`https://chat.whatsapp.com/${CODE_A}`);
  });
});

describe('group metadata normalization (#501)', () => {
  it('normalizes Baileys metadata and detects the self superadmin role by phone jid', () => {
    const normalized = normalizeGroupMetadata(baileysMetadata(), [SELF], T0);
    expect(normalized.groupId).toBe(GROUP);
    expect(normalized.subject).toBe('Shop team');
    expect(normalized.selfRole).toBe('superadmin');
    expect(normalized.participantCount).toBe(2);
    expect(normalized.inviteCode).toBe(CODE_A);
    expect(normalized.announce).toBe(false);
    expect(normalized.restrict).toBe(true);
  });

  it('detects self through LID and device-suffixed ids, and member role honestly', () => {
    const lidMetadata = baileysMetadata({
      owner: MEMBER,
      participants: [
        { id: MEMBER, admin: 'superadmin' },
        { id: SELF_LID, lid: SELF_LID, phoneNumber: SELF, admin: 'admin' },
      ],
    });
    expect(normalizeGroupMetadata(lidMetadata, [`201000000000:5@s.whatsapp.net`, SELF_LID], T0).selfRole).toBe('admin');

    const memberMetadata = baileysMetadata({
      owner: MEMBER,
      participants: [
        { id: MEMBER, admin: 'superadmin' },
        { id: SELF, admin: null },
      ],
    });
    expect(normalizeGroupMetadata(memberMetadata, [SELF], T0).selfRole).toBe('member');

    const absent = baileysMetadata({ owner: MEMBER, participants: [{ id: MEMBER, admin: 'superadmin' }] });
    expect(normalizeGroupMetadata(absent, [SELF], T0).selfRole).toBe('not_participant');
  });

  it('rejects malformed metadata instead of inventing a snapshot', () => {
    expect(() => normalizeGroupMetadata({ id: SELF, subject: 'x', participants: [] }, [SELF], T0)).toThrow();
    expect(() => normalizeGroupMetadata(null, [SELF], T0)).toThrow();
    expect(() => normalizeGroupMetadata(baileysMetadata({ participants: 'nope' }), [SELF], T0)).toThrow();
  });

  it('diffs snapshots field by field, including admin set and invite rotation', () => {
    const before = snapshot();
    expect(diffGroupMetadata(before, snapshot())).toEqual([]);
    const changed = snapshot({
      subject: 'Renamed',
      participantCount: 3,
      participants: [
        { jid: SELF, role: 'superadmin' },
        { jid: MEMBER, role: 'admin' },
        { jid: RECIPIENT, role: 'member' },
      ],
      inviteCode: CODE_B,
    });
    expect(diffGroupMetadata(before, changed)).toEqual(
      expect.arrayContaining(['subject', 'participantCount', 'admins', 'inviteCode']),
    );
    expect(diffGroupMetadata(undefined, before).length).toBeGreaterThan(0);
  });
});

describe('durable group store (#501)', () => {
  it('upserts snapshots, reports drift, and tracks invite generations', () => {
    const store = new GroupStore(new Database(':memory:'));
    const first = store.upsertSnapshot(snapshot());
    expect(first.created).toBe(true);
    expect(first.record.inviteGeneration).toBe(1);
    expect(first.record.inviteCode).toBe(CODE_A);

    const drifted = store.upsertSnapshot(snapshot({ subject: 'Renamed', fetchedAt: T0 + 1000 }));
    expect(drifted.created).toBe(false);
    expect(drifted.changedFields).toContain('subject');
    expect(drifted.record.subject).toBe('Renamed');
    expect(drifted.record.inviteGeneration).toBe(1);

    // An externally rotated code bumps the generation so stale sends die.
    const rotated = store.upsertSnapshot(snapshot({ subject: 'Renamed', inviteCode: CODE_B, fetchedAt: T0 + 2000 }));
    expect(rotated.changedFields).toContain('inviteCode');
    expect(rotated.record.inviteGeneration).toBe(2);
    expect(rotated.record.inviteCode).toBe(CODE_B);

    const listed = store.list({ limit: 10, offset: 0 });
    expect(listed.total).toBe(1);
    expect(listed.groups[0]?.groupId).toBe(GROUP);
  });

  it('records invite audit rows without the code', () => {
    const store = new GroupStore(new Database(':memory:'));
    store.upsertSnapshot(snapshot());
    store.recordInviteAudit({ groupId: GROUP, action: 'revoke', outcome: 'revoked', createdAt: T0 });
    store.recordInviteAudit({ groupId: GROUP, action: 'send', outcome: 'sent', targetChatId: RECIPIENT, intentId: 'intent-1', createdAt: T0 + 1 });
    const audit = store.listInviteAudit(GROUP, 10);
    expect(audit).toHaveLength(2);
    expect(JSON.stringify(audit)).not.toContain(CODE_A);
  });
});

describe('group data-subject handling (#501)', () => {
  it('exports group snapshots naming the contact and scrubs them from rosters on erasure', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wa-group-erasure-'));
    try {
      const store = new MemoryStore({ dataDir: dir });
      store.saveChat({ id: MEMBER, name: 'Member', unreadCount: 0, isGroup: false, agentMode: 'human' });
      store.getGroupStore().upsertSnapshot(snapshot());
      store.getGroupStore().recordInviteAudit({
        groupId: GROUP, action: 'send', outcome: 'sent', targetChatId: MEMBER, intentId: 'intent-1', createdAt: T0,
      });
      store.close();

      const exported = exportContact({ dataDir: dir, phone: '201000000001' });
      expect(exported.unclassified).toEqual([]);
      expect(exported.tables['fable_whatsapp.db']?.group_metadata).toHaveLength(1);
      expect(exported.tables['fable_whatsapp.db']?.group_invite_audit).toHaveLength(1);

      eraseContact({ dataDir: dir, phone: '201000000001' });
      const reopened = new MemoryStore({ dataDir: dir });
      try {
        const record = reopened.getGroupStore().get(GROUP);
        // The group snapshot survives (it is the owner's group); the erased
        // member's roster entry and invite audit rows are gone.
        expect(record?.subject).toBe('Shop team');
        expect(record?.participants.map((participant) => participant.jid)).toEqual([SELF]);
        expect(reopened.getGroupStore().listInviteAudit(GROUP, 10)).toEqual([]);
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('group admin service guards (#501)', () => {
  it('refuses revoke and send for a non-admin self, with an honest reason', async () => {
    const transport = new FakeGroupTransport(snapshot({
      selfRole: 'member',
      ownerJid: MEMBER,
      participants: [
        { jid: MEMBER, role: 'superadmin' },
        { jid: SELF, role: 'member' },
      ],
    }));
    const { service, memoryStore } = makeService(transport);
    await expectGroupError(service.revokeInvite(GROUP, 'ui'), 'not_admin');
    await expectGroupError(service.sendInvite(GROUP, RECIPIENT, { source: 'ui' }), 'not_admin');
    expect(transport.revoked).toBe(0);
    memoryStore.close();
  });

  it('refuses invite reads when self is not a participant', async () => {
    const transport = new FakeGroupTransport(snapshot({
      selfRole: 'not_participant',
      participants: [{ jid: MEMBER, role: 'superadmin' }],
    }));
    const { service, memoryStore } = makeService(transport);
    await expectGroupError(service.getInvite(GROUP, 'ui'), 'not_participant');
    memoryStore.close();
  });

  it('fails closed when metadata cannot be fetched', async () => {
    const transport = new FakeGroupTransport(snapshot());
    transport.failMetadata = true;
    const { service, memoryStore } = makeService(transport);
    await expectGroupError(service.revokeInvite(GROUP, 'ui'), 'metadata_unavailable');
    memoryStore.close();
  });

  it('rejects non-group ids and group recipients', async () => {
    const { service, memoryStore } = makeService(new FakeGroupTransport(snapshot()));
    await expectGroupError(service.getMetadata(SELF), 'invalid_group');
    await expectGroupError(service.sendInvite(GROUP, GROUP, { source: 'ui' }), 'invalid_recipient');
    memoryStore.close();
  });

  it('refuses to send an invite to an opted-out recipient', async () => {
    const { service, memoryStore, sentTexts } = makeService(new FakeGroupTransport(snapshot()), { optedOut: true });
    await expectGroupError(service.sendInvite(GROUP, RECIPIENT, { source: 'ui' }), 'recipient_opted_out');
    expect(sentTexts).toHaveLength(0);
    memoryStore.close();
  });
});

describe('invite lifecycle (#501)', () => {
  it('gets the invite link, revokes it, and the old code stops being sent', async () => {
    const transport = new FakeGroupTransport(snapshot());
    const { service, memoryStore, sentTexts, emissions } = makeService(transport);

    const before = await service.getInvite(GROUP, 'ui');
    expect(before.inviteLink).toBe(inviteLinkForCode(CODE_A));
    expect(before.generation).toBe(1);

    const firstSend = await service.sendInvite(GROUP, RECIPIENT, { source: 'ui' });
    expect(firstSend.state).toBe('accepted');
    expect(sentTexts).toHaveLength(1);
    expect(sentTexts[0]?.text).toContain(inviteLinkForCode(CODE_A));

    // Same generation, same recipient: the ledger dedupes the resend.
    const resend = await service.sendInvite(GROUP, RECIPIENT, { source: 'ui' });
    expect(resend.intentId).toBe(firstSend.intentId);
    expect(sentTexts).toHaveLength(1);

    const revoked = await service.revokeInvite(GROUP, 'ui');
    expect(revoked.inviteCode).toBe(CODE_B);
    expect(revoked.generation).toBe(2);

    const afterSend = await service.sendInvite(GROUP, RECIPIENT, { source: 'ui' });
    expect(afterSend.intentId).not.toBe(firstSend.intentId);
    expect(sentTexts).toHaveLength(2);
    expect(sentTexts[1]?.text).toContain(inviteLinkForCode(CODE_B));
    expect(sentTexts[1]?.text).not.toContain(CODE_A);

    const revokeEvents = emissions.filter((emission) => emission.event === 'group.invite_revoked');
    expect(revokeEvents).toHaveLength(1);
    expect(revokeEvents[0]?.data.inviteGeneration).toBe(2);
    // The code itself is a bearer credential: it never rides an event.
    expect(JSON.stringify(emissions)).not.toContain(CODE_A);
    expect(JSON.stringify(emissions)).not.toContain(CODE_B);
    memoryStore.close();
  });

  it('refreshes drifted metadata and emits group.metadata_changed once per drift', async () => {
    const transport = new FakeGroupTransport(snapshot());
    const { service, memoryStore, emissions } = makeService(transport);
    const first = await service.getMetadata(GROUP, { refresh: true });
    expect(first.record.subject).toBe('Shop team');
    expect(emissions.filter((e) => e.event === 'group.metadata_changed')).toHaveLength(0);

    transport.metadata = snapshot({ subject: 'Renamed shop', participantCount: 3 });
    const drifted = await service.getMetadata(GROUP, { refresh: true });
    expect(drifted.changedFields).toContain('subject');
    const events = emissions.filter((e) => e.event === 'group.metadata_changed');
    expect(events).toHaveLength(1);
    expect(events[0]?.data.chatId).toBe(GROUP);
    expect(events[0]?.data.changedFields).toContain('subject');

    const again = await service.getMetadata(GROUP, { refresh: true });
    expect(again.changedFields).toEqual([]);
    expect(emissions.filter((e) => e.event === 'group.metadata_changed')).toHaveLength(1);
    memoryStore.close();
  });

  it('serves the stored snapshot inside the TTL without refetching', async () => {
    const transport = new FakeGroupTransport(snapshot());
    const { service, memoryStore } = makeService(transport);
    await service.getMetadata(GROUP, { refresh: true });
    const callsAfterFirst = transport.metadataCalls;
    const cached = await service.getMetadata(GROUP);
    expect(cached.refreshed).toBe(false);
    expect(transport.metadataCalls).toBe(callsAfterFirst);
    memoryStore.close();
  });
});

describe('capability honesty and catalog events (#501)', () => {
  it('claims group-admin on Baileys only, with the Meta reason naming direct numbers', () => {
    const baileys = transportCapabilities('baileys');
    expect(supportsFeature(baileys, 'group-admin')).toBe(true);
    const meta = transportCapabilities('meta-cloud');
    expect(supportsFeature(meta, 'group-admin')).toBe(false);
    expect(meta.find((row) => row.feature === 'group-admin')?.reason).toContain('direct phone numbers');
  });

  it('registers group events whose payloads validate and never carry the code', () => {
    expect(isCatalogEvent('group.metadata_changed')).toBe(true);
    expect(isCatalogEvent('group.invite_revoked')).toBe(true);
    expect(WEBHOOK_EVENTS).toContain('group.invite_revoked');

    const changed = mapGroupMetadataChanged({
      groupId: GROUP, changedFields: ['subject'], subject: 'Renamed', participantCount: 3, selfRole: 'admin',
    });
    expect(validateCatalogData(changed.event, changed.data)).toEqual({ ok: true });

    const revoked = mapGroupInviteRevoked({ groupId: GROUP, inviteGeneration: 2, actor: 'owner' });
    expect(validateCatalogData(revoked.event, revoked.data)).toEqual({ ok: true });

    // Defense in depth: even a caller that passes the code loses it to the sanitizer.
    const sanitized = sanitizeCatalogData({ chatId: GROUP, inviteCode: CODE_A });
    expect(sanitized.inviteCode).toBeUndefined();
  });
});

function mcpContext(memoryStore: MemoryStore, groupAdmin?: GroupAdminService): McpToolContext {
  const sendIntents = new SendIntentService({
    memoryStore,
    sendText: async () => ({ messageId: 'mcp-test' }),
  });
  return {
    memoryStore,
    moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memoryStore),
    whatsappClient: new WhatsAppSocketClient(),
    getDelivery: () => sendIntents,
    ...(groupAdmin ? { groupAdmin } : {}),
  };
}

describe('group MCP tools (#501)', () => {
  it('exposes metadata and invite tools that fail honestly without the service', async () => {
    const memoryStore = new MemoryStore({ dataDir: ':memory:' });
    const ctx = mcpContext(memoryStore);
    const metadata = groupTools.find((tool) => tool.name === 'whatsapp_group_metadata');
    expect(metadata?.readOnly).toBe(true);
    expect(metadata?.handler({ groupId: GROUP }, ctx)).rejects.toThrow(/not configured/);
    memoryStore.close();
  });

  it('reads metadata and revokes through the service when configured', async () => {
    const transport = new FakeGroupTransport(snapshot());
    const { service, memoryStore } = makeService(transport);
    const ctx = mcpContext(memoryStore, service);
    const metadata = groupTools.find((tool) => tool.name === 'whatsapp_group_metadata');
    const result = await metadata?.handler({ groupId: GROUP }, ctx);
    if (!isRecord(result) || !isRecord(result.group)) throw new Error('Expected group record');
    expect(result.group.subject).toBe('Shop team');

    const revoke = groupTools.find((tool) => tool.name === 'whatsapp_group_invite_revoke');
    expect(revoke?.readOnly).not.toBe(true);
    const revoked = await revoke?.handler({ groupId: GROUP }, ctx);
    if (!isRecord(revoked)) throw new Error('Expected revoke result');
    expect(revoked.inviteCode).toBe(CODE_B);
    memoryStore.close();
  });
});

async function jsonRecord(response: Response): Promise<Record<string, unknown>> {
  const body: unknown = await response.json();
  if (!isRecord(body)) throw new Error('Expected JSON object body');
  return body;
}

function apiApp(withService = true) {
  const memoryStore = new MemoryStore({ dataDir: ':memory:' });
  const transport = new FakeGroupTransport(snapshot());
  const { service } = makeService(transport, { memoryStore });
  const server = createApiServer({
    memoryStore,
    whatsappClient: new WhatsAppSocketClient(),
    moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memoryStore),
    sse: new SSEBroadcaster(),
    ...(withService ? { groupAdmin: service } : {}),
  });
  return { server, memoryStore, transport };
}

describe('groups API (#501)', () => {
  it('serves metadata, invite get/revoke/send, and the stored group list', async () => {
    const { server, memoryStore } = apiApp();
    const metadata = await server.request(`/api/groups/${encodeURIComponent(GROUP)}/metadata`);
    expect(metadata.status).toBe(200);
    const metadataBody = await jsonRecord(metadata);
    if (!isRecord(metadataBody.group)) throw new Error('Expected group');
    expect(metadataBody.group.subject).toBe('Shop team');

    const invite = await server.request(`/api/groups/${encodeURIComponent(GROUP)}/invite`);
    expect(invite.status).toBe(200);
    expect((await jsonRecord(invite)).inviteLink).toBe(inviteLinkForCode(CODE_A));

    const send = await server.request(`/api/groups/${encodeURIComponent(GROUP)}/invite/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chatId: RECIPIENT }),
    });
    expect(send.status).toBe(200);
    expect((await jsonRecord(send)).state).toBe('accepted');

    const revoke = await server.request(`/api/groups/${encodeURIComponent(GROUP)}/invite/revoke`, { method: 'POST' });
    expect(revoke.status).toBe(200);
    expect((await jsonRecord(revoke)).inviteCode).toBe(CODE_B);

    const list = await server.request('/api/groups');
    expect(list.status).toBe(200);
    expect((await jsonRecord(list)).total).toBe(1);
    memoryStore.close();
  });

  it('400s non-group ids and 501s honestly when group admin is not configured', async () => {
    const { server, memoryStore } = apiApp();
    expect((await server.request(`/api/groups/${encodeURIComponent(SELF)}/metadata`)).status).toBe(400);
    memoryStore.close();

    const bare = apiApp(false);
    const response = await bare.server.request(`/api/groups/${encodeURIComponent(GROUP)}/metadata`);
    expect(response.status).toBe(501);
    expect(String((await jsonRecord(response)).error)).toContain('group');
    bare.memoryStore.close();
  });

  it('403s revoke for a non-admin self', async () => {
    const memoryStore = new MemoryStore({ dataDir: ':memory:' });
    const transport = new FakeGroupTransport(snapshot({ selfRole: 'member', ownerJid: MEMBER }));
    const { service } = makeService(transport, { memoryStore });
    const server = createApiServer({
      memoryStore,
      whatsappClient: new WhatsAppSocketClient(),
      moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memoryStore),
      sse: new SSEBroadcaster(),
      groupAdmin: service,
    });
    const response = await server.request(`/api/groups/${encodeURIComponent(GROUP)}/invite/revoke`, { method: 'POST' });
    expect(response.status).toBe(403);
    memoryStore.close();
  });
});
