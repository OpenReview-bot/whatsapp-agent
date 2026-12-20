import { describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { WAMessage } from '@whiskeysockets/baileys';
import { FakeSocketEvents } from './fixtures/fake-socket-events';
import { WhatsAppSocketClient, type WhatsAppSocketPort } from '../src/transport/whatsapp-socket';

// #501 slice 1: the socket port gains optional group operations, following the
// rejectCall precedent — a port without them fails honestly, a port with them
// delegates and returns normalized metadata.

interface FakeCreds {
  registered: boolean;
  me: { id: string };
}

const GROUP = '120363000000000001@g.us';
const SELF = '201000000000@s.whatsapp.net';
const CODE_A = 'AbCdEfGhIjKlMnOpQrStUv';
const CODE_B = 'ZyXwVuTsRqPoNmLkJiHgFe';

class FakeSocket implements WhatsAppSocketPort {
  readonly ev = new FakeSocketEvents();
  user = { id: '201000000000:5@s.whatsapp.net', lid: '88481234567890@lid', name: 'Test' };
  readonly authState: WhatsAppSocketPort['authState'];
  code: string | undefined = CODE_A;
  readonly metadataRequests: string[] = [];

  constructor(creds: FakeCreds, withGroupOps = true) {
    this.authState = { creds };
    if (!withGroupOps) {
      Object.defineProperty(this, 'groupMetadata', { value: undefined });
      Object.defineProperty(this, 'groupInviteCode', { value: undefined });
      Object.defineProperty(this, 'groupRevokeInvite', { value: undefined });
    }
  }

  async sendMessage(): Promise<WAMessage> { return { key: { id: 'out-1' } }; }
  async requestPairingCode(): Promise<string> { return 'code'; }
  async sendPresenceUpdate() {}
  async end() {}

  async groupMetadata(jid: string) {
    this.metadataRequests.push(jid);
    return {
      id: jid,
      subject: 'Shop team',
      owner: SELF,
      announce: false,
      restrict: true,
      size: 2,
      participants: [
        { id: SELF, admin: 'superadmin' as const },
        { id: '201000000001@s.whatsapp.net', admin: null },
      ],
      inviteCode: this.code,
    };
  }

  async groupInviteCode(): Promise<string | undefined> {
    return this.code;
  }

  async groupRevokeInvite(): Promise<string | undefined> {
    this.code = CODE_B;
    return this.code;
  }

  // Slice 2 operations.
  readonly groupCalls: string[] = [];

  async groupCreate(subject: string, participants: string[]) {
    this.groupCalls.push(`create:${subject}:${participants.length}`);
    return {
      id: '120363000000000002@g.us',
      subject,
      owner: SELF,
      announce: false,
      restrict: false,
      size: participants.length + 1,
      participants: [
        { id: SELF, admin: 'superadmin' as const },
        ...participants.map((id) => ({ id, admin: null })),
      ],
    };
  }

  async groupParticipantsUpdate(_jid: string, participants: string[], action: string) {
    this.groupCalls.push(`participants:${action}:${participants.length}`);
    return participants.map((participant) => ({ jid: participant, status: '200' }));
  }

  async groupUpdateSubject(_jid: string, subject: string) { this.groupCalls.push(`subject:${subject}`); }
  async groupUpdateDescription(_jid: string, description?: string) { this.groupCalls.push(`description:${description ?? ''}`); }
  async updateProfilePicture(_jid: string, content: Uint8Array) { this.groupCalls.push(`picture:${content.byteLength}`); }
  async groupSettingUpdate(_jid: string, setting: string) { this.groupCalls.push(`setting:${setting}`); }
  async groupMemberAddMode(_jid: string, mode: string) { this.groupCalls.push(`memberAdd:${mode}`); }
  async groupJoinApprovalMode(_jid: string, mode: string) { this.groupCalls.push(`joinApproval:${mode}`); }
  async groupToggleEphemeral(_jid: string, seconds: number) { this.groupCalls.push(`ephemeral:${seconds}`); }
  async groupLeave(jid: string) { this.groupCalls.push(`leave:${jid}`); }

  // Slice 3 operations.
  async groupRequestParticipantsList(_jid: string): Promise<Array<Record<string, string>>> {
    this.groupCalls.push('joinRequests:list');
    return [
      { jid: '201000000010@s.whatsapp.net', request_time: '1700000000', request_method: 'invite_link' },
      { jid: 'junk' },
    ];
  }

  async groupRequestParticipantsUpdate(_jid: string, participants: string[], action: 'approve' | 'reject') {
    this.groupCalls.push(`joinRequests:${action}:${participants.length}`);
    return participants.map((participant) => ({ jid: participant, status: '200' }));
  }
}

const registeredCreds: FakeCreds = { registered: true, me: { id: '201000000000:5@s.whatsapp.net' } };

function makeClient(withGroupOps = true) {
  const sockets: FakeSocket[] = [];
  const joinRequestEvents: unknown[] = [];
  const sessionDir = mkdtempSync(join(tmpdir(), 'wa-group-'));
  const client = new WhatsAppSocketClient({
    sessionDir,
    onGroupJoinRequest: (event) => joinRequestEvents.push(event),
    socketFactory: () => {
      const sock = new FakeSocket(registeredCreds, withGroupOps);
      sockets.push(sock);
      return sock;
    },
    authStateFactory: async () => ({
      state: { creds: registeredCreds, keys: { get: async () => ({}) } },
      saveCreds: async () => {},
    }),
    versionProvider: async () => ({ version: [2, 3000, 0] }),
    reconnectDelays: { baseMs: 5, maxMs: 20 },
  });
  return { client, sockets, joinRequestEvents, cleanup: () => rmSync(sessionDir, { recursive: true, force: true }) };
}

async function started(withGroupOps = true) {
  const ctx = makeClient(withGroupOps);
  await ctx.client.start();
  const sock = ctx.sockets[0];
  if (!sock) throw new Error('Expected socket');
  await sock.ev.emit('connection.update', { connection: 'open' });
  return { ...ctx, sock };
}

describe('Baileys group operations (#501)', () => {
  it('returns normalized metadata with the self role resolved from the socket user', async () => {
    const { client, cleanup } = await started();
    try {
      const metadata = await client.getGroupMetadata(GROUP);
      expect(metadata.groupId).toBe(GROUP);
      expect(metadata.subject).toBe('Shop team');
      expect(metadata.selfRole).toBe('superadmin');
      expect(metadata.inviteCode).toBe(CODE_A);
      expect(client.getSelfJids()).toContain(SELF);
    } finally {
      await client.disconnect();
      cleanup();
    }
  });

  it('delegates invite get and revoke to the live socket', async () => {
    const { client, cleanup } = await started();
    try {
      expect(await client.getGroupInviteCode(GROUP)).toBe(CODE_A);
      expect(await client.revokeGroupInvite(GROUP)).toBe(CODE_B);
      expect(await client.getGroupInviteCode(GROUP)).toBe(CODE_B);
    } finally {
      await client.disconnect();
      cleanup();
    }
  });

  it('fails honestly when the port leaves group operations out', async () => {
    const { client, cleanup } = await started(false);
    try {
      expect(client.getGroupMetadata(GROUP)).rejects.toThrow(/not supported/);
      expect(client.getGroupInviteCode(GROUP)).rejects.toThrow(/not supported/);
      expect(client.revokeGroupInvite(GROUP)).rejects.toThrow(/not supported/);
    } finally {
      await client.disconnect();
      cleanup();
    }
  });

  it('delegates slice 2 participant and settings operations to the live socket', async () => {
    const { client, sock, cleanup } = await started();
    try {
      const created = await client.createGroup('New group', ['201000000001@s.whatsapp.net']);
      expect(created.groupId).toBe('120363000000000002@g.us');
      expect(created.selfRole).toBe('superadmin');
      const results = await client.updateGroupParticipants(GROUP, ['201000000001@s.whatsapp.net'], 'promote');
      expect(results).toEqual([{ jid: '201000000001@s.whatsapp.net', status: '200' }]);
      await client.updateGroupSubject(GROUP, 'Renamed');
      await client.updateGroupDescription(GROUP, 'Desc');
      await client.updateGroupPicture(GROUP, new Uint8Array([0xff, 0xd8, 0xff]));
      await client.setGroupAnnouncement(GROUP, true);
      await client.setGroupLocked(GROUP, false);
      await client.setGroupMemberAddMode(GROUP, true);
      await client.setGroupJoinApprovalMode(GROUP, true);
      await client.setGroupEphemeral(GROUP, 604800);
      await client.leaveGroup(GROUP);
      expect(sock.groupCalls).toEqual([
        'create:New group:1',
        'participants:promote:1',
        'subject:Renamed',
        'description:Desc',
        'picture:3',
        'setting:announcement',
        'setting:unlocked',
        'memberAdd:all_member_add',
        'joinApproval:on',
        'ephemeral:604800',
        `leave:${GROUP}`,
      ]);
      expect(client.selfJids()).toContain(SELF);
    } finally {
      await client.disconnect();
      cleanup();
    }
  });

  it('delegates slice 3 join-request poll and decisions, normalizing the attrs', async () => {
    const { client, sock, cleanup } = await started();
    try {
      const pending = await client.listGroupJoinRequests(GROUP);
      expect(pending).toEqual([
        { jid: '201000000010@s.whatsapp.net', requestedAt: 1_700_000_000_000, method: 'invite_link' },
      ]);
      const results = await client.updateGroupJoinRequests(GROUP, ['201000000010@s.whatsapp.net'], 'approve');
      expect(results).toEqual([{ jid: '201000000010@s.whatsapp.net', status: '200' }]);
      expect(sock.groupCalls).toEqual(['joinRequests:list', 'joinRequests:approve:1']);
      expect(client.listGroupJoinRequests(SELF)).rejects.toThrow(/group/i);
    } finally {
      await client.disconnect();
      cleanup();
    }
  });

  it('fails honestly when the port leaves join-request operations out', async () => {
    const { client, sock, cleanup } = await started();
    try {
      Object.defineProperty(sock, 'groupRequestParticipantsList', { value: undefined });
      Object.defineProperty(sock, 'groupRequestParticipantsUpdate', { value: undefined });
      expect(client.listGroupJoinRequests(GROUP)).rejects.toThrow(/not supported/);
      expect(client.updateGroupJoinRequests(GROUP, ['201000000010@s.whatsapp.net'], 'reject'))
        .rejects.toThrow(/not supported/);
    } finally {
      await client.disconnect();
      cleanup();
    }
  });

  it('normalizes group.join-request events into the callback and drops malformed ones', async () => {
    const { client, sock, joinRequestEvents, cleanup } = await started();
    try {
      await sock.ev.emit('group.join-request', {
        id: GROUP, author: '201000000002@s.whatsapp.net',
        participant: '88481234567891@lid', participantPn: '201000000010@s.whatsapp.net',
        action: 'created', method: 'non_admin_add',
      });
      await sock.ev.emit('group.join-request', {
        id: GROUP, author: '201000000002@s.whatsapp.net', participant: 'junk', action: 'created', method: undefined,
      });
      expect(joinRequestEvents).toEqual([{
        groupId: GROUP, participantJid: '201000000010@s.whatsapp.net',
        participantLid: '88481234567891@lid', action: 'created', method: 'non_admin_add',
      }]);
    } finally {
      await client.disconnect();
      cleanup();
    }
  });

  it('rejects non-group ids before touching the socket', async () => {
    const { client, sock, cleanup } = await started();
    try {
      expect(client.getGroupMetadata(SELF)).rejects.toThrow(/group/i);
      expect(sock.metadataRequests).toHaveLength(0);
    } finally {
      await client.disconnect();
      cleanup();
    }
  });
});
