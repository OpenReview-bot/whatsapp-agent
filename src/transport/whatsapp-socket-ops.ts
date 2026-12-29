import { jidNormalizedUser } from '@whiskeysockets/baileys';
import type { Readable } from 'node:stream';
import { isRecord } from '../domain/sqlite-values';
import type { PairingState } from '../domain/types';
import { MediaRetrievalError, type MediaDescriptor } from '../domain/media-descriptor';
import { describeErrorDetail, logEvent } from '../observability/safe-log';
import type {
  GroupJoinRequestAction,
  GroupJoinRequestInfo,
  GroupMetadataSnapshot,
} from './group-admin';
import { egressProxyStatus, type EgressProxyStatus } from './egress-proxy';
import { baileysMessageFromDescriptor } from './baileys-media';
import { type TransportLiveness, directLidJid } from './whatsapp-socket-types';
import { WhatsAppSocketLifecycle } from './whatsapp-socket-lifecycle';
import { WhatsAppSocketCore } from './whatsapp-socket-core';

/** Status readers, media download, session clearing, group administration, older history, number checks, labels, read marks and call rejection. */
export class WhatsAppSocketOps extends WhatsAppSocketLifecycle {
  /** #494: credential-free proxy facts for readiness, status and doctor surfaces. */
  getEgressProxyStatus(): EgressProxyStatus {
    return egressProxyStatus(this.egressProxyResolution, this.egressProxyOutcome);
  }

  /**
   * #579: re-downloads a message's media from its durable descriptor,
   * through the same fetchAgent egress (#494) as ingest downloads. A
   * CDN object WhatsApp no longer serves (after a re-upload attempt)
   * maps to the typed `expired` failure; anything else is a transport
   * outage the descriptor survives.
   */
  async downloadMediaStream(descriptor: MediaDescriptor): Promise<Readable> {
    if (descriptor.retrieval.transport !== 'baileys' || !descriptor.retrieval.mediaKey) {
      throw new MediaRetrievalError('expired', 'This media can no longer be retrieved (its retrieval key was not retained)');
    }
    try {
      return await this.mediaDownloader(baileysMessageFromDescriptor(descriptor));
    } catch (error) {
      const status = isRecord(error) ? error.status : undefined;
      if (status === 404 || status === 410 || status === 416) {
        throw new MediaRetrievalError('expired', 'WhatsApp no longer serves this media');
      }
      throw error;
    }
  }

  /** #201: the raw QR text while a QR is shown, for rendering in a terminal over an authorized channel. */
  getPairingQrText(): string | undefined {
    return this.currentState.state === 'qr_ready' ? this.pairingQr : undefined;
  }

  getState(): PairingState {
    return { ...this.currentState };
  }

  /** #451: in-memory liveness facts; the durable copies live in TransportHealthStore. */
  getLiveness(): TransportLiveness {
    return {
      state: this.currentState.state,
      stateChangedAt: this.stateChangedAt,
      connectedAt: this.currentState.state === 'connected' ? this.connectedAt : null,
      lastInboundAt: this.lastInboundAt,
      lastReceiptAt: this.lastReceiptAt,
    };
  }

  /** Clear an idle session only while holding its exclusive ownership guard. */
  public clearSession(): void {
    if (this.sock || this.activeStarts || this.activeTeardowns || this.credentialWrites.size || this.uncertainTeardown || this.uncertainCredentialWrites) {
      throw new Error('Cannot clear a session while its transport or credential writes are active');
    }
    const existing = this.sessionOwner;
    const owner = this.ensureSessionOwnership();
    try {
      this.clearOwnedCredentials();
    } finally {
      if (!existing && !this.uncertainCredentialWrites) {
        owner.release();
        this.sessionOwner = undefined;
      }
    }
  }

  /**
   * Sends a message to a WhatsApp chat with optional realistic typing delay
   */
  /**
   * #331: mark the customer's message read before the agent starts typing. Baileys sends `read` or
   * `read-self` according to the account's own privacy setting, so an owner who turned blue ticks off
   * keeps them off. A failure is logged and never blocks the reply.
   */
  /**
   * #986: show or clear "typing" in one chat while a reply is still being generated. Best effort:
   * with no live socket, or when WhatsApp refuses the update, it logs and returns, never throws.
   */
  async sendChatPresence(chatId: string, state: 'composing' | 'paused'): Promise<void> {
    const socket = this.sock;
    if (!socket) return;
    try {
      await socket.sendPresenceUpdate(state, this.transportJids.get(chatId) || chatId);
    } catch (err) {
      logEvent('warn', 'whatsapp_presence_failed', { presence: state, error: describeErrorDetail(err) });
    }
  }

  /**
   * #500: reject a ringing call. Single attempt by design — a ringing call
   * will not wait for retries — and failures throw so the caller can record
   * the outcome; nothing here retries or swallows.
   */
  async rejectCall(callId: string, callFrom: string): Promise<void> {
    const socketAtEntry = this.assertCurrentSocket(this.sock, this.socketGeneration);
    if (!socketAtEntry.rejectCall) {
      throw new Error('Call rejection is not supported by this socket');
    }
    await socketAtEntry.rejectCall(callId, callFrom);
  }

  /**
   * #501: fetch and normalize one group's metadata. The response must name
   * the requested group; a mismatched payload is refused rather than stored
   * under the wrong group.
   */
  async getGroupMetadata(groupId: string): Promise<GroupMetadataSnapshot> {
    return this.groupAdmin.getGroupMetadata(groupId);
  }

  /** #501: the group's current invite code, when the transport exposes one. */
  async getGroupInviteCode(groupId: string): Promise<string | undefined> {
    return this.groupAdmin.getGroupInviteCode(groupId);
  }

  /** #501: revoke the group's invite link; Baileys returns the rotated code. */
  async revokeGroupInvite(groupId: string): Promise<string | undefined> {
    return this.groupAdmin.revokeGroupInvite(groupId);
  }

  /** #501 slice 2: create a group; the returned metadata names the new group. */
  async createGroup(subject: string, participants: string[]): Promise<GroupMetadataSnapshot> {
    return this.groupAdmin.createGroup(subject, participants);
  }

  /** #501 slice 2: one participant mutation; Baileys answers per participant. */
  async updateGroupParticipants(
    groupId: string,
    participants: string[],
    action: 'add' | 'remove' | 'promote' | 'demote',
  ): Promise<Array<{ jid: string; status: string }>> {
    return this.groupAdmin.updateGroupParticipants(groupId, participants, action);
  }

  /** #501 slice 2: rename the group. */
  async updateGroupSubject(groupId: string, subject: string): Promise<void> {
    return this.groupAdmin.updateGroupSubject(groupId, subject);
  }

  /** #501 slice 2: set or clear (undefined) the group description. */
  async updateGroupDescription(groupId: string, description?: string): Promise<void> {
    return this.groupAdmin.updateGroupDescription(groupId, description);
  }

  /** #501 slice 2: replace the group picture (Baileys profile-picture upload). */
  async updateGroupPicture(groupId: string, image: Uint8Array): Promise<void> {
    return this.groupAdmin.updateGroupPicture(groupId, image);
  }

  /** #501 slice 2: announcement mode — only admins may post. */
  async setGroupAnnouncement(groupId: string, announce: boolean): Promise<void> {
    return this.groupAdmin.setGroupAnnouncement(groupId, announce);
  }

  /** #501 slice 2: locked mode — only admins may change group settings. */
  async setGroupLocked(groupId: string, locked: boolean): Promise<void> {
    return this.groupAdmin.setGroupLocked(groupId, locked);
  }

  /** #501 slice 2: who may add participants. */
  async setGroupMemberAddMode(groupId: string, allMembers: boolean): Promise<void> {
    return this.groupAdmin.setGroupMemberAddMode(groupId, allMembers);
  }

  /** #501 slice 2: join-approval mode for invite-link requests. */
  async setGroupJoinApprovalMode(groupId: string, on: boolean): Promise<void> {
    return this.groupAdmin.setGroupJoinApprovalMode(groupId, on);
  }

  /** #501 slice 2: disappearing-message duration in seconds (0 disables). */
  async setGroupEphemeral(groupId: string, seconds: number): Promise<void> {
    return this.groupAdmin.setGroupEphemeral(groupId, seconds);
  }

  /** #501 slice 2: leave the group; irreversible from this number. */
  async leaveGroup(groupId: string): Promise<void> {
    return this.groupAdmin.leaveGroup(groupId);
  }

  /** #501 slice 3: pending join requests from the authoritative Baileys poll. */
  async listGroupJoinRequests(groupId: string): Promise<GroupJoinRequestInfo[]> {
    return this.groupAdmin.listGroupJoinRequests(groupId);
  }

  /** #501 slice 3: approve or reject pending join requests; per-request statuses verbatim. */
  async updateGroupJoinRequests(
    groupId: string,
    participants: string[],
    action: GroupJoinRequestAction,
  ): Promise<Array<{ jid: string; status: string }>> {
    return this.groupAdmin.updateGroupJoinRequests(groupId, participants, action);
  }

  /**
   * #580: request one bounded batch of older history anchored at the
   * oldest stored message. Results stream back through
   * `messaging-history.set` and are delivered as fetch-sourced historical
   * messages; the returned promise settles when the batch completes, the
   * stream goes quiet, the batch times out, or this socket generation
   * retires. Single-flight per chat.
   */
  async fetchOlderHistory(
    chatId: string,
    count: number,
    anchor: { id: string; timestamp: number; fromMe: boolean; participant?: string }
  ): Promise<{ requested: number; received: number; outcome: 'settled' | 'timeout' | 'generation_changed' }> {
    if (!Number.isInteger(count) || count < 1 || count > 100) {
      throw new RangeError('count must be an integer between 1 and 100');
    }
    if (!anchor.id || !Number.isFinite(anchor.timestamp) || anchor.timestamp <= 0) {
      throw new RangeError('a valid anchor message is required');
    }
    const generationAtEntry = this.socketGeneration;
    const socketAtEntry = this.assertCurrentSocket(this.sock, generationAtEntry);
    if (!socketAtEntry.fetchMessageHistory) {
      throw Object.assign(new Error('Older-history fetch is not supported by this socket'), {
        code: 'HISTORY_FETCH_UNSUPPORTED',
      });
    }
    if (this.pendingHistoryFetches.has(chatId)) {
      throw Object.assign(new Error('A history fetch for this chat is already running'), {
        code: 'HISTORY_FETCH_IN_FLIGHT',
      });
    }
    const targetJid = this.transportJids.get(chatId) || chatId;
    const settled = new Promise<{ requested: number; received: number; outcome: 'settled' | 'timeout' | 'generation_changed' }>((resolve) => {
      const hardTimer = setTimeout(() => this.settleHistoryFetch(chatId, 'timeout'), this.historyFetchTiming.timeoutMs);
      hardTimer.unref?.();
      this.pendingHistoryFetches.set(chatId, {
        requested: count, received: 0, generation: generationAtEntry,
        quietTimer: null, hardTimer, resolve,
      });
    });
    try {
      await socketAtEntry.fetchMessageHistory(count, {
        remoteJid: targetJid,
        id: anchor.id,
        fromMe: anchor.fromMe,
        ...(anchor.participant ? { participant: this.transportJids.get(anchor.participant) || anchor.participant } : {}),
      }, anchor.timestamp);
    } catch (err) {
      const pending = this.pendingHistoryFetches.get(chatId);
      if (pending) {
        clearTimeout(pending.hardTimer);
        if (pending.quietTimer) clearTimeout(pending.quietTimer);
        this.pendingHistoryFetches.delete(chatId);
      }
      this.assertCurrentSocket(socketAtEntry, generationAtEntry);
      throw err;
    }
    return settled;
  }

  /**
   * #493: batched onWhatsApp registration check. Baileys answers with one
   * entry per registered number (unregistered numbers are filtered out of
   * its USync answer), so a missing entry on a successful query means
   * not-on-WhatsApp, while an undefined answer means the query itself
   * failed and throws — the caller must treat that as unknown, never as a
   * negative verdict. Registered numbers also resolve their LID through
   * the signal repository (best-effort: a LID miss never fails the check)
   * and seed the transport-JID cache both ways.
   */
  async verifyOnWhatsApp(phoneDigitsList: readonly string[]): Promise<Map<string, { exists: boolean; lidJid?: string }>> {
    const generationAtEntry = this.socketGeneration;
    const socketAtEntry = this.assertCurrentSocket(this.sock, generationAtEntry);
    if (!socketAtEntry.onWhatsApp) {
      throw new Error('onWhatsApp verification is not supported by this socket');
    }
    const jids = phoneDigitsList.map((digits) => `${digits}@s.whatsapp.net`);
    const results = await socketAtEntry.onWhatsApp(...jids);
    this.assertCurrentSocket(socketAtEntry, generationAtEntry);
    if (results === undefined) {
      throw Object.assign(new Error('onWhatsApp query returned no answer'), { code: 'WHATSAPP_VERIFICATION_UNAVAILABLE' });
    }
    const byJid = new Map(results.map((result) => [jidNormalizedUser(result.jid), result.exists]));
    const out = new Map<string, { exists: boolean; lidJid?: string }>();
    for (const digits of phoneDigitsList) {
      const jid = `${digits}@s.whatsapp.net`;
      if (byJid.get(jid) !== true) continue;
      let lidJid: string | undefined;
      try {
        const found = await socketAtEntry.signalRepository?.lidMapping.getLIDForPN(jid);
        const normalized = found ? jidNormalizedUser(found) : undefined;
        if (normalized && directLidJid.test(normalized)) {
          lidJid = normalized;
          this.boundedCacheSet(this.transportJids, jid, normalized, WhatsAppSocketCore.MAX_TRANSPORT_JIDS);
          this.boundedCacheSet(this.transportJids, normalized, jid, WhatsAppSocketCore.MAX_TRANSPORT_JIDS);
        }
      } catch (err) {
        logEvent('warn', 'whatsapp_verification_lid_lookup_failed', { error: describeErrorDetail(err) });
      }
      out.set(digits, { exists: true, ...(lidJid ? { lidJid } : {}) });
    }
    return out;
  }

  /**
   * #502: create, rename, recolor, or delete a WhatsApp label. Baileys rides
   * an app-state patch keyed by label id, so repeating the same upsert is a
   * no-op on the phone; failures throw so the sync service can record them.
   */
  async upsertWhatsAppLabel(label: { id: string; name: string; colorId?: number; deleted?: boolean }): Promise<void> {
    const socketAtEntry = this.assertCurrentSocket(this.sock, this.socketGeneration);
    if (!socketAtEntry.addLabel) {
      throw new Error('WhatsApp labels are not supported by this socket');
    }
    const accountJid = socketAtEntry.user?.id ? jidNormalizedUser(socketAtEntry.user.id) : undefined;
    if (!accountJid) throw this.notConnectedError();
    await socketAtEntry.addLabel(accountJid, {
      id: label.id,
      name: label.name,
      ...(label.colorId !== undefined ? { color: label.colorId } : {}),
      ...(label.deleted !== undefined ? { deleted: label.deleted } : {}),
    });
  }

  /** #502: attach a label to a chat (the phone-side half of a CRM tag). */
  async addChatLabel(chatId: string, labelId: string): Promise<void> {
    const socketAtEntry = this.assertCurrentSocket(this.sock, this.socketGeneration);
    if (!socketAtEntry.addChatLabel) {
      throw new Error('WhatsApp labels are not supported by this socket');
    }
    await socketAtEntry.addChatLabel(this.transportJids.get(chatId) || chatId, labelId);
  }

  /** #502: detach a label from a chat. */
  async removeChatLabel(chatId: string, labelId: string): Promise<void> {
    const socketAtEntry = this.assertCurrentSocket(this.sock, this.socketGeneration);
    if (!socketAtEntry.removeChatLabel) {
      throw new Error('WhatsApp labels are not supported by this socket');
    }
    await socketAtEntry.removeChatLabel(this.transportJids.get(chatId) || chatId, labelId);
  }

  async markRead(chatId: string, messageId: string): Promise<boolean> {
    const generationAtEntry = this.socketGeneration;
    const socketAtEntry = this.sock;
    if (!socketAtEntry?.readMessages) return false;
    const targetJid = this.transportJids.get(chatId) || chatId;
    try {
      await socketAtEntry.readMessages([{ remoteJid: targetJid, id: messageId, fromMe: false }]);
      return true;
    } catch (err) {
      logEvent('warn', 'whatsapp_read_receipt_failed', { error: describeErrorDetail(err) });
      this.assertCurrentSocket(socketAtEntry, generationAtEntry);
      return false;
    }
  }
}
