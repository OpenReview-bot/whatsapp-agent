import { describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { readFileSync } from 'node:fs';
import {
  normalizeParticipantResults,
  validateGroupPicture,
  type GroupMetadataSnapshot,
} from '../src/transport/group-admin';
import { GroupStore } from '../src/domain/group-store';
import {
  GroupAdminError,
  GroupAdminService,
  type GroupAdminErrorCode,
  type GroupParticipantOutcome,
  type GroupTransportPort,
} from '../src/agent/group-admin-service';
import { transportCapabilities } from '../src/transport/capabilities';
import {
  isCatalogEvent,
  mapGroupCreated,
  mapGroupLeft,
  mapGroupParticipantsChanged,
  mapGroupSettingsChanged,
  validateCatalogData,
  type CatalogEmission,
} from '../src/domain/event-catalog';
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

// #501 slice 2: group creation, participant management, subject/description/
// picture, announcement/ephemeral settings, and approval-gated destructive
// actions. These tests pin the slice: admin-only fail-closed guards (with
// WhatsApp's memberAddMode/restrict semantics), per-participant partial
// failure honesty, two-step owner confirmation for leave/admin-removal/bulk
// removal, self-protection, opt-out refusal, mutation rate limits, audit
// completeness, and catalog events that carry counts — never roster JIDs or
// the invite code.

const GROUP = '120363000000000001@g.us';
const NEW_GROUP = '120363000000000002@g.us';
const SELF = '201000000000@s.whatsapp.net';
const ADMIN = '201000000001@s.whatsapp.net';
const MEMBER = '201000000002@s.whatsapp.net';
const MEMBER2 = '201000000003@s.whatsapp.net';
const OUTSIDER = '201000000004@s.whatsapp.net';
const T0 = 1_700_000_000_000;
const CODE_A = 'AbCdEfGhIjKlMnOpQrStUv';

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
    participantCount: 3,
    participants: [
      { jid: SELF, role: 'superadmin' },
      { jid: ADMIN, role: 'admin' },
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
  metadataCalls = 0;
  failMetadata = false;
  failParticipants = false;
  participantStatuses = new Map<string, string>();
  participantCalls: Array<{ participants: string[]; action: string }> = [];
  createdSubjects: string[] = [];
  subjectUpdates: string[] = [];
  descriptionUpdates: Array<string | undefined> = [];
  pictureSizes: number[] = [];
  settingCalls: string[] = [];
  leaveCalls = 0;

  constructor(metadata: GroupMetadataSnapshot) {
    this.metadata = metadata;
  }

  selfJids(): string[] {
    return [SELF];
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
    return this.code;
  }

  async createGroup(subject: string, participants: string[]): Promise<GroupMetadataSnapshot> {
    this.createdSubjects.push(subject);
    return snapshot({
      groupId: NEW_GROUP,
      subject,
      participantCount: participants.length + 1,
      participants: [
        { jid: SELF, role: 'superadmin' },
        ...participants.map((jid) => ({ jid, role: 'member' as const })),
      ],
      fetchedAt: T0 + 5000,
    });
  }

  async updateGroupParticipants(
    _groupId: string,
    participants: string[],
    action: 'add' | 'remove' | 'promote' | 'demote',
  ): Promise<Array<{ jid: string; status: string }>> {
    if (this.failParticipants) throw new Error('socket closed');
    this.participantCalls.push({ participants: [...participants], action });
    // Reflect the mutation in the roster so the post-mutation refresh sees it.
    const roster = new Map(this.metadata.participants.map((entry) => [entry.jid, entry.role]));
    for (const jid of participants) {
      const status = this.participantStatuses.get(jid) ?? '200';
      if (status !== '200') continue;
      if (action === 'add') roster.set(jid, 'member');
      if (action === 'remove') roster.delete(jid);
      if (action === 'promote') roster.set(jid, 'admin');
      if (action === 'demote') roster.set(jid, 'member');
    }
    this.metadata = {
      ...this.metadata,
      participants: [...roster.entries()].map(([jid, role]) => ({ jid, role })),
      participantCount: roster.size,
    };
    return participants.map((jid) => ({ jid, status: this.participantStatuses.get(jid) ?? '200' }));
  }

  async updateGroupSubject(_groupId: string, subject: string): Promise<void> {
    this.subjectUpdates.push(subject);
    this.metadata = { ...this.metadata, subject };
  }

  async updateGroupDescription(_groupId: string, description?: string): Promise<void> {
    this.descriptionUpdates.push(description);
    this.metadata = { ...this.metadata, ...(description === undefined ? { description: undefined } : { description }) };
  }

  async updateGroupPicture(_groupId: string, image: Uint8Array): Promise<void> {
    this.pictureSizes.push(image.byteLength);
  }

  async setGroupAnnouncement(_groupId: string, announce: boolean): Promise<void> {
    this.settingCalls.push(`announcement:${announce}`);
    this.metadata = { ...this.metadata, announce };
  }

  async setGroupLocked(_groupId: string, locked: boolean): Promise<void> {
    this.settingCalls.push(`locked:${locked}`);
    this.metadata = { ...this.metadata, restrict: locked };
  }

  async setGroupMemberAddMode(_groupId: string, allMembers: boolean): Promise<void> {
    this.settingCalls.push(`memberAdd:${allMembers}`);
    this.metadata = { ...this.metadata, memberAddMode: allMembers };
  }

  async setGroupJoinApprovalMode(_groupId: string, on: boolean): Promise<void> {
    this.settingCalls.push(`joinApproval:${on}`);
    this.metadata = { ...this.metadata, joinApprovalMode: on };
  }

  async setGroupEphemeral(_groupId: string, seconds: number): Promise<void> {
    this.settingCalls.push(`ephemeral:${seconds}`);
    this.metadata = { ...this.metadata, ephemeralDuration: seconds };
  }

  async leaveGroup(): Promise<void> {
    this.leaveCalls++;
    this.metadata = { ...this.metadata, selfRole: 'not_participant' };
  }

  async listGroupJoinRequests(): Promise<never> { throw new Error('not used in slice 2 tests'); }
  async updateGroupJoinRequests(): Promise<never> { throw new Error('not used in slice 2 tests'); }
}

function makeService(
  transport: FakeGroupTransport,
  options: { optedOut?: ReadonlySet<string>; memoryStore?: MemoryStore; now?: () => number; mutationLimit?: number } = {},
) {
  const memoryStore = options.memoryStore ?? new MemoryStore({ dataDir: ':memory:' });
  const sendIntents = new SendIntentService({
    memoryStore,
    sendText: async () => ({ messageId: 'sent-1' }),
  });
  const emissions: CatalogEmission[] = [];
  const service = new GroupAdminService({
    transport,
    store: memoryStore.getGroupStore(),
    sendInviteText: (input) => sendIntents.sendText(input),
    isOptedOut: (chatId) => options.optedOut?.has(chatId) === true,
    policyRevision: () => 7,
    emitCatalog: (emission) => { emissions.push(emission); },
    now: options.now ?? (() => T0),
    ...(options.mutationLimit !== undefined ? { mutationLimit: options.mutationLimit } : {}),
  });
  return { service, memoryStore, emissions };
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

function outcomeFor(results: GroupParticipantOutcome[], jid: string): GroupParticipantOutcome {
  const found = results.find((entry) => entry.jid === jid);
  if (!found) throw new Error(`No outcome for ${jid}`);
  return found;
}

describe('participant result normalization (#501 slice 2)', () => {
  it('maps Baileys per-participant statuses and never invents success', () => {
    const results = normalizeParticipantResults(
      [{ jid: MEMBER, status: '200' }, { jid: OUTSIDER, status: '403' }],
      [MEMBER, OUTSIDER, MEMBER2],
    );
    expect(results).toEqual([
      { jid: MEMBER, ok: true, status: '200' },
      { jid: OUTSIDER, ok: false, status: '403' },
      { jid: MEMBER2, ok: false, status: 'no_result' },
    ]);
  });

  it('validates group pictures by magic bytes and size', () => {
    expect(validateGroupPicture(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe(true);
    expect(validateGroupPicture(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))).toBe(true);
    expect(validateGroupPicture(new TextEncoder().encode('RIFFxxxxWEBP'))).toBe(true);
    expect(validateGroupPicture(new TextEncoder().encode('not an image'))).toBe(false);
    expect(validateGroupPicture(new Uint8Array(0))).toBe(false);
  });
});

describe('group creation (#501 slice 2)', () => {
  it('creates a group, stores the snapshot, audits, and emits group.created', async () => {
    const transport = new FakeGroupTransport(snapshot());
    const { service, memoryStore, emissions } = makeService(transport);
    const result = await service.createGroup({ subject: 'New customers', participants: [MEMBER, MEMBER2] }, 'ui');
    expect(result.group.groupId).toBe(NEW_GROUP);
    expect(result.added).toEqual([MEMBER, MEMBER2]);
    expect(result.refused).toEqual([]);
    expect(memoryStore.getGroupStore().get(NEW_GROUP)?.subject).toBe('New customers');
    expect(emissions.map((entry) => entry.event)).toContain('group.created');
    const audit = memoryStore.getGroupStore().listAdminAudit(NEW_GROUP);
    expect(audit[0]?.action).toBe('create');
    memoryStore.close();
  });

  it('excludes opted-out and self participants and reports them, refusing an empty create', async () => {
    const transport = new FakeGroupTransport(snapshot());
    const { service, memoryStore } = makeService(transport, { optedOut: new Set([MEMBER]) });
    const result = await service.createGroup({ subject: 'Mixed', participants: [MEMBER, SELF, MEMBER2] }, 'mcp');
    expect(result.added).toEqual([MEMBER2]);
    expect(result.refused).toEqual([
      { jid: MEMBER, reason: 'recipient_opted_out' },
      { jid: SELF, reason: 'self' },
    ]);
    await expectGroupError(
      service.createGroup({ subject: 'Empty', participants: [MEMBER] }, 'mcp'),
      'invalid_participant',
    );
    await expectGroupError(
      service.createGroup({ subject: '   ', participants: [MEMBER2] }, 'mcp'),
      'invalid_subject',
    );
    memoryStore.close();
  });
});

describe('participant management (#501 slice 2)', () => {
  it('adds participants with per-participant partial-failure honesty', async () => {
    const transport = new FakeGroupTransport(snapshot());
    transport.participantStatuses.set(OUTSIDER, '403');
    const { service, memoryStore, emissions } = makeService(transport);
    const result = await service.updateParticipants(GROUP, 'add', [MEMBER2, OUTSIDER], { source: 'ui' });
    if ('confirmationRequired' in result) throw new Error('add must not require confirmation');
    expect(outcomeFor(result.results, MEMBER2).outcome).toBe('ok');
    expect(outcomeFor(result.results, OUTSIDER)).toMatchObject({ outcome: 'failed', status: '403' });
    expect(result.record.participants.map((entry) => entry.jid)).toContain(MEMBER2);
    expect(emissions.map((entry) => entry.event)).toContain('group.participant_added');
    memoryStore.close();
  });

  it('refuses opted-out, already-participant, and self targets without calling the transport for them', async () => {
    const transport = new FakeGroupTransport(snapshot());
    const { service, memoryStore } = makeService(transport, { optedOut: new Set([OUTSIDER]) });
    const result = await service.updateParticipants(GROUP, 'add', [OUTSIDER, MEMBER, SELF], { source: 'mcp' });
    if ('confirmationRequired' in result) throw new Error('add must not require confirmation');
    expect(outcomeFor(result.results, OUTSIDER)).toMatchObject({ outcome: 'refused', reason: 'recipient_opted_out' });
    expect(outcomeFor(result.results, MEMBER)).toMatchObject({ outcome: 'refused', reason: 'already_participant' });
    expect(outcomeFor(result.results, SELF)).toMatchObject({ outcome: 'refused', reason: 'self_protection' });
    expect(transport.participantCalls).toEqual([]);
    memoryStore.close();
  });

  it('fails closed for a non-admin self, honoring memberAddMode for adds', async () => {
    const memberTransport = new FakeGroupTransport(snapshot({
      selfRole: 'member',
      ownerJid: ADMIN,
      participants: [
        { jid: ADMIN, role: 'superadmin' },
        { jid: SELF, role: 'member' },
        { jid: MEMBER, role: 'member' },
      ],
    }));
    const denied = makeService(memberTransport);
    await expectGroupError(
      denied.service.updateParticipants(GROUP, 'add', [OUTSIDER], { source: 'ui' }),
      'not_admin',
    );
    await expectGroupError(
      denied.service.updateParticipants(GROUP, 'remove', [MEMBER], { source: 'ui' }),
      'not_admin',
    );
    denied.memoryStore.close();

    const openTransport = new FakeGroupTransport(snapshot({
      selfRole: 'member',
      ownerJid: ADMIN,
      memberAddMode: true,
      participants: [
        { jid: ADMIN, role: 'superadmin' },
        { jid: SELF, role: 'member' },
        { jid: MEMBER, role: 'member' },
      ],
    }));
    const allowed = makeService(openTransport);
    const result = await allowed.service.updateParticipants(GROUP, 'add', [OUTSIDER], { source: 'ui' });
    if ('confirmationRequired' in result) throw new Error('add must not require confirmation');
    expect(outcomeFor(result.results, OUTSIDER).outcome).toBe('ok');
    allowed.memoryStore.close();
  });

  it('promotes and demotes with role pre-checks', async () => {
    const transport = new FakeGroupTransport(snapshot());
    const { service, memoryStore } = makeService(transport);
    const promoted = await service.updateParticipants(GROUP, 'promote', [MEMBER, ADMIN], { source: 'ui' });
    if ('confirmationRequired' in promoted) throw new Error('promote must not require confirmation');
    expect(outcomeFor(promoted.results, MEMBER).outcome).toBe('ok');
    expect(outcomeFor(promoted.results, ADMIN)).toMatchObject({ outcome: 'refused', reason: 'already_admin' });

    const demoted = await service.updateParticipants(GROUP, 'demote', [ADMIN, SELF], { source: 'ui' });
    if ('confirmationRequired' in demoted) throw new Error('demote must not require confirmation');
    expect(outcomeFor(demoted.results, ADMIN).outcome).toBe('ok');
    expect(outcomeFor(demoted.results, SELF)).toMatchObject({ outcome: 'refused', reason: 'self_protection' });
    memoryStore.close();
  });

  it('removes a plain member immediately but gates admin removal behind owner confirmation', async () => {
    const transport = new FakeGroupTransport(snapshot());
    const { service, memoryStore } = makeService(transport);
    const removed = await service.updateParticipants(GROUP, 'remove', [MEMBER], { source: 'ui' });
    if ('confirmationRequired' in removed) throw new Error('member removal must not require confirmation');
    expect(outcomeFor(removed.results, MEMBER).outcome).toBe('ok');

    const gated = await service.updateParticipants(GROUP, 'remove', [ADMIN], { source: 'ui' });
    if (!('confirmationRequired' in gated)) throw new Error('admin removal must require confirmation');
    expect(gated.summary.action).toBe('remove');
    expect(transport.participantCalls.filter((call) => call.action === 'remove')).toHaveLength(1);

    const executed = await service.updateParticipants(GROUP, 'remove', [ADMIN], {
      source: 'ui',
      confirmationToken: gated.confirmationToken,
    });
    if ('confirmationRequired' in executed) throw new Error('confirmed removal must execute');
    expect(outcomeFor(executed.results, ADMIN).outcome).toBe('ok');

    // The token is single-use.
    await expectGroupError(
      service.updateParticipants(GROUP, 'remove', [ADMIN], { source: 'ui', confirmationToken: gated.confirmationToken }),
      'confirmation_invalid',
    );
    memoryStore.close();
  });

  it('gates bulk removal, rejects mismatched and expired tokens', async () => {
    const many = Array.from({ length: 6 }, (_, index) => `20100000010${index}@s.whatsapp.net`);
    const transport = new FakeGroupTransport(snapshot({
      participantCount: 3 + many.length,
      participants: [
        { jid: SELF, role: 'superadmin' },
        { jid: ADMIN, role: 'admin' },
        { jid: MEMBER, role: 'member' },
        ...many.map((jid) => ({ jid, role: 'member' as const })),
      ],
    }));
    let now = T0;
    const { service, memoryStore } = makeService(transport, { now: () => now });
    const gated = await service.updateParticipants(GROUP, 'remove', many, { source: 'mcp' });
    if (!('confirmationRequired' in gated)) throw new Error('bulk removal must require confirmation');
    await expectGroupError(
      service.updateParticipants(GROUP, 'remove', [MEMBER], { source: 'mcp', confirmationToken: gated.confirmationToken }),
      'confirmation_invalid',
    );
    now = T0 + 11 * 60 * 1000;
    await expectGroupError(
      service.updateParticipants(GROUP, 'remove', many, { source: 'mcp', confirmationToken: gated.confirmationToken }),
      'confirmation_invalid',
    );
    expect(transport.participantCalls).toEqual([]);
    memoryStore.close();
  });

  it('surfaces transport failure honestly and audits it', async () => {
    const transport = new FakeGroupTransport(snapshot());
    transport.failParticipants = true;
    const { service, memoryStore } = makeService(transport);
    await expectGroupError(
      service.updateParticipants(GROUP, 'add', [OUTSIDER], { source: 'ui' }),
      'transport_failed',
    );
    const audit = memoryStore.getGroupStore().listAdminAudit(GROUP);
    expect(audit[0]).toMatchObject({ action: 'participants_add', outcome: 'transport_failed' });
    memoryStore.close();
  });

  it('rate-limits mutations per group', async () => {
    const transport = new FakeGroupTransport(snapshot());
    const { service, memoryStore } = makeService(transport, { mutationLimit: 2 });
    await service.updateSubject(GROUP, 'One', 'ui');
    await service.updateSubject(GROUP, 'Two', 'ui');
    await expectGroupError(service.updateSubject(GROUP, 'Three', 'ui'), 'rate_limited');
    memoryStore.close();
  });
});

describe('subject, description, picture, settings (#501 slice 2)', () => {
  it('updates subject and description honoring the restrict flag', async () => {
    const transport = new FakeGroupTransport(snapshot());
    const { service, memoryStore, emissions } = makeService(transport);
    const subject = await service.updateSubject(GROUP, '  Ops room  ', 'ui');
    expect(subject.record.subject).toBe('Ops room');
    const description = await service.updateDescription(GROUP, null, 'ui');
    expect(description.record.description).toBeUndefined();
    expect(emissions.map((entry) => entry.event)).toContain('group.settings_changed');
    await expectGroupError(service.updateSubject(GROUP, '', 'ui'), 'invalid_subject');
    await expectGroupError(service.updateSubject(GROUP, 'x'.repeat(101), 'ui'), 'invalid_subject');
    memoryStore.close();

    const memberTransport = new FakeGroupTransport(snapshot({
      selfRole: 'member', ownerJid: ADMIN, restrict: true,
      participants: [{ jid: ADMIN, role: 'superadmin' }, { jid: SELF, role: 'member' }],
    }));
    const locked = makeService(memberTransport);
    await expectGroupError(locked.service.updateSubject(GROUP, 'Nope', 'ui'), 'not_admin');
    locked.memoryStore.close();

    const openTransport = new FakeGroupTransport(snapshot({
      selfRole: 'member', ownerJid: ADMIN, restrict: false,
      participants: [{ jid: ADMIN, role: 'superadmin' }, { jid: SELF, role: 'member' }],
    }));
    const open = makeService(openTransport);
    expect((await open.service.updateSubject(GROUP, 'Member edit', 'ui')).record.subject).toBe('Member edit');
    open.memoryStore.close();
  });

  it('validates picture bytes before any transport call', async () => {
    const transport = new FakeGroupTransport(snapshot());
    const { service, memoryStore } = makeService(transport);
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]).toString('base64');
    await service.updatePicture(GROUP, jpeg, 'ui');
    expect(transport.pictureSizes).toEqual([6]);
    await expectGroupError(
      service.updatePicture(GROUP, Buffer.from('plain text').toString('base64'), 'ui'),
      'invalid_picture',
    );
    await expectGroupError(service.updatePicture(GROUP, '!!!not-base64!!!', 'ui'), 'invalid_picture');
    memoryStore.close();
  });

  it('applies only changed settings and validates ephemeral durations', async () => {
    const transport = new FakeGroupTransport(snapshot());
    const { service, memoryStore } = makeService(transport);
    const result = await service.updateSettings(GROUP, { announce: true, ephemeralDuration: 604800 }, 'ui');
    expect(transport.settingCalls).toEqual(['announcement:true', 'ephemeral:604800']);
    expect(result.changedFields).toEqual(['announce', 'ephemeralDuration']);
    expect(result.record.announce).toBe(true);
    await expectGroupError(service.updateSettings(GROUP, { ephemeralDuration: 12345 }, 'ui'), 'invalid_settings');
    await expectGroupError(service.updateSettings(GROUP, {}, 'ui'), 'invalid_settings');
    memoryStore.close();
  });
});

/** A transport whose writes are acknowledged but never change what a read-back shows. */
class IgnoringGroupTransport extends FakeGroupTransport {
  override async updateGroupSubject(_groupId: string, subject: string): Promise<void> {
    this.subjectUpdates.push(subject);
  }

  override async setGroupAnnouncement(_groupId: string, announce: boolean): Promise<void> {
    this.settingCalls.push(`announcement:${announce}`);
  }
}

describe('verify-after-write for group settings (#962)', () => {
  it('reports a subject and a settings change verified when the read-back shows them', async () => {
    const transport = new FakeGroupTransport(snapshot());
    const { service, memoryStore } = makeService(transport);
    expect((await service.updateSubject(GROUP, 'Ops room', 'ui')).verification).toBe('verified');
    const settings = await service.updateSettings(GROUP, { announce: true, ephemeralDuration: 0 }, 'ui');
    expect(settings.verification).toBe('verified');
    expect(settings.mismatchedFields).toBeUndefined();
    expect((await service.updateDescription(GROUP, null, 'ui')).verification).toBe('verified');
    memoryStore.close();
  });

  it('reports a write the read-back does not show as not verified, and audits it that way', async () => {
    const transport = new IgnoringGroupTransport(snapshot());
    const { service, memoryStore } = makeService(transport);
    const subject = await service.updateSubject(GROUP, 'Ops room', 'ui');
    expect(subject.verification).toBe('not_verified');
    expect(subject.mismatchedFields).toEqual(['subject']);
    expect(subject.record.subject).toBe('Shop team');
    const settings = await service.updateSettings(GROUP, { announce: true, memberAddMode: true }, 'mcp');
    expect(settings.verification).toBe('not_verified');
    expect(settings.mismatchedFields).toEqual(['announce']);
    const audit = memoryStore.getGroupStore().listAdminAudit(GROUP);
    expect(audit.filter((row) => row.outcome.startsWith('unverified:')).map((row) => row.action).toSorted())
      .toEqual(['settings', 'subject']);
    memoryStore.close();
  });

  it('calls a write unverifiable when the group cannot be read back, and a picture always', async () => {
    const transport = new FakeGroupTransport(snapshot());
    const { service, memoryStore } = makeService(transport);
    await service.getMetadata(GROUP, { refresh: true });
    transport.failMetadata = true;
    const subject = await service.updateSubject(GROUP, 'Ops room', 'ui');
    expect(subject.refreshed).toBe(false);
    expect(subject.verification).toBe('unverifiable');
    transport.failMetadata = false;
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]).toString('base64');
    expect((await service.updatePicture(GROUP, jpeg, 'ui')).verification).toBe('unverifiable');
    memoryStore.close();
  });
});

describe('leave group (#501 slice 2)', () => {
  it('requires confirmation, then leaves and marks the record', async () => {
    const transport = new FakeGroupTransport(snapshot());
    const { service, memoryStore, emissions } = makeService(transport);
    const gated = await service.leaveGroup(GROUP, { source: 'ui' });
    if (!('confirmationRequired' in gated)) throw new Error('leave must require confirmation');
    expect(transport.leaveCalls).toBe(0);
    const left = await service.leaveGroup(GROUP, { source: 'ui', confirmationToken: gated.confirmationToken });
    if ('confirmationRequired' in left) throw new Error('confirmed leave must execute');
    expect(left.record.selfRole).toBe('not_participant');
    expect(emissions.map((entry) => entry.event)).toContain('group.left');
    memoryStore.close();
  });
});

describe('approval token store (#501 slice 2)', () => {
  it('stores only the token hash, consumes once, and prunes expired rows', () => {
    const db = new Database(':memory:');
    const store = new GroupStore(db);
    store.createApproval({
      tokenHash: 'hash-1', groupId: GROUP, action: 'leave', payloadDigest: 'digest-1',
      payloadJson: '{"action":"leave"}', createdAt: T0, expiresAt: T0 + 600_000,
    });
    expect(store.consumeApproval('hash-1', GROUP, 'leave', 'digest-1', T0 + 1000)).toBe(true);
    expect(store.consumeApproval('hash-1', GROUP, 'leave', 'digest-1', T0 + 2000)).toBe(false);
    store.createApproval({
      tokenHash: 'hash-2', groupId: GROUP, action: 'leave', payloadDigest: 'digest-1',
      payloadJson: '{"action":"leave"}', createdAt: T0, expiresAt: T0 + 1000,
    });
    expect(store.consumeApproval('hash-2', GROUP, 'leave', 'digest-1', T0 + 2000)).toBe(false);
    const rows = db.query<{ token_hash: string }, []>('SELECT token_hash FROM group_action_approvals').all();
    expect(rows.map((row) => row.token_hash)).not.toContain('hash-2');
    db.close();
  });
});

describe('catalog events (#501 slice 2)', () => {
  it('registers the new group events with count-only payloads', () => {
    for (const name of [
      'group.created', 'group.participant_added', 'group.participant_removed',
      'group.participant_promoted', 'group.participant_demoted', 'group.settings_changed', 'group.left',
    ]) {
      expect(isCatalogEvent(name)).toBe(true);
    }
    const created = mapGroupCreated({ groupId: NEW_GROUP, subject: 'New customers', participantCount: 3 });
    expect(validateCatalogData(created.event, created.data)).toEqual({ ok: true });
    const changed = mapGroupParticipantsChanged({
      groupId: GROUP, action: 'remove', requested: 2, succeeded: 1, failed: 1, actor: 'owner',
    });
    expect(changed.event).toBe('group.participant_removed');
    expect(validateCatalogData(changed.event, changed.data)).toEqual({ ok: true });
    const serialized = JSON.stringify(changed.data);
    expect(serialized).not.toContain(ADMIN);
    expect(serialized).not.toContain(CODE_A);
    const settings = mapGroupSettingsChanged({ groupId: GROUP, changedFields: ['announce'], actor: 'owner' });
    expect(validateCatalogData(settings.event, settings.data)).toEqual({ ok: true });
    const left = mapGroupLeft({ groupId: GROUP, actor: 'owner' });
    expect(validateCatalogData(left.event, left.data)).toEqual({ ok: true });
  });

  it('keeps capability honesty for the wider group-admin surface', () => {
    const baileys = transportCapabilities('baileys').find((entry) => entry.feature === 'group-admin');
    expect(baileys?.supported).toBe(true);
    expect(baileys?.reason).toContain('participant');
    const meta = transportCapabilities('meta-cloud').find((entry) => entry.feature === 'group-admin');
    expect(meta?.supported).toBe(false);
  });
});

describe('persistence wiring (#501 slice 2)', () => {
  it('ships PG migration 012 for the admin audit and approvals', () => {
    const sql = readFileSync(new URL('../src/persistence/postgres/migrations/012_group_admin_actions.sql', import.meta.url), 'utf8');
    expect(sql).toContain('group_admin_audit');
    expect(sql).toContain('group_action_approvals');
    const migrate = readFileSync(new URL('../src/persistence/postgres/migrate.ts', import.meta.url), 'utf8');
    expect(migrate).toContain('012_group_admin_actions.sql');
  });
});

async function jsonRecord(response: Response): Promise<Record<string, unknown>> {
  const body: unknown = await response.json();
  if (!isRecord(body)) throw new Error('Expected JSON object body');
  return body;
}

function apiApp() {
  const memoryStore = new MemoryStore({ dataDir: ':memory:' });
  const transport = new FakeGroupTransport(snapshot());
  const { service } = makeService(transport, { memoryStore });
  const server = createApiServer({
    memoryStore,
    whatsappClient: new WhatsAppSocketClient(),
    moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memoryStore),
    sse: new SSEBroadcaster(),
    groupAdmin: service,
  });
  return { server, memoryStore, transport };
}

const groupPath = `/api/groups/${encodeURIComponent(GROUP)}`;

describe('groups API slice 2 (#501)', () => {
  it('creates groups and manages participants/settings over REST', async () => {
    const { server, memoryStore } = apiApp();
    const create = await server.request('/api/groups', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subject: 'API group', participants: [MEMBER] }),
    });
    expect(create.status).toBe(200);
    expect(isRecord((await jsonRecord(create)).group)).toBe(true);

    const add = await server.request(`${groupPath}/participants`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'add', participants: [MEMBER2] }),
    });
    expect(add.status).toBe(200);

    const gated = await server.request(`${groupPath}/participants`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'remove', participants: [ADMIN] }),
    });
    expect(gated.status).toBe(202);
    const gatedBody = await jsonRecord(gated);
    expect(gatedBody.confirmationRequired).toBe(true);
    const confirmed = await server.request(`${groupPath}/participants`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'remove', participants: [ADMIN], confirmationToken: gatedBody.confirmationToken }),
    });
    expect(confirmed.status).toBe(200);

    const renamed = await server.request(`${groupPath}/subject`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subject: 'Renamed over REST' }),
    });
    expect(renamed.status).toBe(200);
    expect((await jsonRecord(renamed)).verification).toBe('verified');

    const settings = await server.request(`${groupPath}/settings`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ announce: true }),
    });
    expect(settings.status).toBe(200);

    const subject = await server.request(`${groupPath}/subject`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subject: 'Renamed' }),
    });
    expect(subject.status).toBe(200);

    const audit = await server.request(`${groupPath}/audit`);
    expect(audit.status).toBe(200);
    expect(Array.isArray((await jsonRecord(audit)).audit)).toBe(true);

    const bad = await server.request(`${groupPath}/participants`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'explode', participants: [MEMBER] }),
    });
    expect(bad.status).toBe(400);
    memoryStore.close();
  });

  it('two-steps leave over REST', async () => {
    const { server, memoryStore } = apiApp();
    const gated = await server.request(`${groupPath}/leave`, { method: 'POST' });
    expect(gated.status).toBe(202);
    const token = (await jsonRecord(gated)).confirmationToken;
    const left = await server.request(`${groupPath}/leave`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirmationToken: token }),
    });
    expect(left.status).toBe(200);
    memoryStore.close();
  });
});

describe('group MCP tools slice 2 (#501)', () => {
  it('exposes create/participants/settings/leave/audit with destructive annotations', async () => {
    const names = groupTools.map((tool) => tool.name);
    for (const name of [
      'whatsapp_group_create', 'whatsapp_group_participants_update', 'whatsapp_group_update_subject',
      'whatsapp_group_update_description', 'whatsapp_group_update_picture', 'whatsapp_group_update_settings',
      'whatsapp_group_leave', 'whatsapp_group_audit',
    ]) {
      expect(names).toContain(name);
    }
    const leave = groupTools.find((tool) => tool.name === 'whatsapp_group_leave');
    expect(leave?.annotations?.destructiveHint).toBe(true);
    const audit = groupTools.find((tool) => tool.name === 'whatsapp_group_audit');
    expect(audit?.readOnly).toBe(true);

    const transport = new FakeGroupTransport(snapshot());
    const { service, memoryStore } = makeService(transport);
    const ctx: McpToolContext = {
      memoryStore,
      moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memoryStore),
      whatsappClient: new WhatsAppSocketClient(),
      getDelivery: () => new SendIntentService({ memoryStore, sendText: async () => ({ messageId: 'mcp-test' }) }),
      groupAdmin: service,
    };
    const participants = groupTools.find((tool) => tool.name === 'whatsapp_group_participants_update');
    if (!participants) throw new Error('missing participants tool');
    const gated = await participants.handler({ groupId: GROUP, action: 'remove', participants: [ADMIN] }, ctx);
    if (!isRecord(gated)) throw new Error('expected confirmation payload');
    expect(gated.confirmationRequired).toBe(true);
    const executed = await participants.handler({
      groupId: GROUP, action: 'remove', participants: [ADMIN], confirmationToken: gated.confirmationToken,
    }, ctx);
    if (!isRecord(executed)) throw new Error('expected execution payload');
    expect(executed.confirmationRequired).toBeUndefined();
    // #962: the subject tool reports whether the read-back shows the change.
    const subjectTool = groupTools.find((tool) => tool.name === 'whatsapp_group_update_subject');
    if (!subjectTool) throw new Error('missing subject tool');
    const renamed = await subjectTool.handler({ groupId: GROUP, subject: 'Tool rename' }, ctx);
    if (!isRecord(renamed)) throw new Error('expected subject payload');
    expect(renamed.verification).toBe('verified');
    memoryStore.close();
  });
});
