import {
  validateInteractivePayload,
  type InteractivePayload,
} from '../../../src/domain/interactive-message';
import {
  validateContactCardPayload,
  validateLiveShareStart,
  validateLiveShareUpdate,
  validateLocationPayload,
  type ContactCardPayload,
  type LocationPayload,
} from '../../../src/domain/location-contact-message';
import { validatePollPayload, type PollPayload } from '../../../src/domain/poll-message';
import type {
  MessageContextResult,
  MessageSearchPage,
  MessageSearchQuery,
  CallRecord,
  ChatListResponse,
  ChatListSort,
  ChatMessage,
  ContactStage,
  ConversationStatus,
  GroupAntiForwardFlag,
  GroupAuditDto,
  GroupJoinDecisionDto,
  GroupJoinPolicyDto,
  GroupJoinPolicyUpdateDto,
  GroupJoinRequestsDto,
  GroupMetadataDto,
  GroupSettingsPatchDto,
  SystemStatus,
  ContactDossier,
  OutboundHealth,
  OperatingLimits,
  VerificationDecisionView,
  VerificationStats,
} from './types';
import { responseContracts } from './response-contracts';
import { ApiError, BASE_URL, handleResponse } from './http';
import type { GroupMutationResult } from './client-shared';

/** Diagnostics, chats, messages, media and live-share sends of the dashboard API client. */
export const apiCore = {
  /** #212: owner-only redacted diagnostic bundle; the browser downloads it with the session cookie. */
  diagnosticsExportUrl(): string {
    return `${BASE_URL}/diagnostics/export`;
  },

  async getDashboardStatus(): Promise<{ required: boolean; authenticated: boolean }> {
    const res = await fetch(`${BASE_URL}/auth/status`, { cache: 'no-store' });
    return handleResponse(res, 'Owner access status unavailable', responseContracts.dashboardStatus);
  },

  async startDashboardSession(token: string): Promise<void> {
    const res = await fetch(`${BASE_URL}/auth/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token })
    });
    if (!res.ok) throw new Error('Invalid owner access token');
  },

  async endDashboardSession(): Promise<void> {
    const res = await fetch(`${BASE_URL}/auth/session`, { method: 'DELETE' });
    if (!res.ok) throw new Error('Could not sign out');
  },

  async getStatus(): Promise<SystemStatus> {
    const res = await fetch(`${BASE_URL}/status`);
    return handleResponse(res, 'Failed to fetch status', responseContracts.systemStatus);
  },

  async getDossier(chatId: string): Promise<{ dossier: ContactDossier }> {
    const res = await fetch(`${BASE_URL}/contacts/${encodeURIComponent(chatId)}/dossier`);
    return handleResponse(res, 'Failed to fetch dossier', responseContracts.dossier);
  },

  async addFact(chatId: string, fact: string): Promise<{ success: boolean; dossier: ContactDossier }> {
    const res = await fetch(`${BASE_URL}/contacts/${encodeURIComponent(chatId)}/dossier/facts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fact })
    });
    return handleResponse(res, 'Failed to add contact fact', responseContracts.updatedDossier);
  },

  async reextractDossier(chatId: string): Promise<{ success: boolean; dossier: ContactDossier }> {
    const res = await fetch(`${BASE_URL}/contacts/${encodeURIComponent(chatId)}/dossier/reextract`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    return handleResponse(res, 'Failed to re-extract dossier', responseContracts.updatedDossier);
  },

  async addCommitment(chatId: string, commitment: string): Promise<{ success: boolean; dossier: ContactDossier }> {
    const res = await fetch(`${BASE_URL}/contacts/${encodeURIComponent(chatId)}/dossier/commitments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ commitment })
    });
    return handleResponse(res, 'Failed to add contact commitment', responseContracts.updatedDossier);
  },

  async connect(phoneNumber?: string, refresh?: boolean): Promise<{ status: string }> {
    const res = await fetch(`${BASE_URL}/connect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pairingPhoneNumber: phoneNumber, refresh })
    });
    return handleResponse(res, 'Failed to initiate WhatsApp connection', responseContracts.status);
  },

  /** #218: omit clearSession to let the server decide (it keeps a registered account's credentials). */
  async disconnect(clearSession?: boolean): Promise<{ status: string }> {
    const res = await fetch(`${BASE_URL}/disconnect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(clearSession === undefined ? {} : { clearSession })
    });
    return handleResponse(res, 'Failed to disconnect WhatsApp', responseContracts.status);
  },

  async getRuntimeCapabilities(): Promise<{ capabilities: Array<{ capability: string; enabled: boolean; reason: string }> }> {
    const res = await fetch(`${BASE_URL}/runtime/capabilities`, { cache: 'no-store' });
    return handleResponse(res, 'Failed to fetch runtime capabilities', responseContracts.capabilities);
  },

  async listChats(filter?: {
    status?: ConversationStatus; assignee?: string; unassigned?: boolean; needsAttention?: boolean;
    // #585: discovery parity with the MCP whatsapp_list_chats surface.
    query?: string; sortBy?: ChatListSort; cursor?: string; limit?: number;
    isGroup?: boolean; unreadOnly?: boolean; tag?: string; stage?: ContactStage;
    includeLastMessage?: boolean;
  }): Promise<ChatListResponse> {
    const qs = new URLSearchParams();
    if (filter?.status) qs.set('status', filter.status);
    if (filter?.assignee) qs.set('assignee', filter.assignee);
    if (filter?.unassigned) qs.set('unassigned', '1');
    if (filter?.needsAttention) qs.set('needsAttention', '1');
    if (filter?.query) qs.set('query', filter.query);
    if (filter?.sortBy) qs.set('sortBy', filter.sortBy);
    if (filter?.cursor) qs.set('cursor', filter.cursor);
    if (filter?.limit !== undefined) qs.set('limit', String(filter.limit));
    if (filter?.isGroup !== undefined) qs.set('isGroup', filter.isGroup ? '1' : '0');
    if (filter?.unreadOnly) qs.set('unreadOnly', '1');
    if (filter?.tag) qs.set('tag', filter.tag);
    if (filter?.stage) qs.set('stage', filter.stage);
    if (filter?.includeLastMessage === false) qs.set('includeLastMessage', '0');
    const query = qs.toString();
    const res = await fetch(`${BASE_URL}/chats${query ? `?${query}` : ''}`);
    return handleResponse(res, 'Failed to list chats', responseContracts.chats);
  },

  async getMessages(chatId: string, options?: { signal?: AbortSignal }): Promise<{ messages: ChatMessage[] }> {
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/messages`, { signal: options?.signal });
    return handleResponse(res, 'Failed to fetch messages', responseContracts.chatMessages);
  },

  /** #578: cross-chat message search. Read-only; never marks chats read. */
  async searchMessages(query: MessageSearchQuery, options?: { signal?: AbortSignal }): Promise<MessageSearchPage> {
    const qs = new URLSearchParams();
    if (query.q) qs.set('q', query.q);
    if (query.matchMode) qs.set('matchMode', query.matchMode);
    if (query.chatId) qs.set('chatId', query.chatId);
    if (query.senderJid) qs.set('senderJid', query.senderJid);
    if (query.senderPhone) qs.set('senderPhone', query.senderPhone);
    if (query.after !== undefined) qs.set('after', String(query.after));
    if (query.before !== undefined) qs.set('before', String(query.before));
    if (query.direction) qs.set('direction', query.direction);
    if (query.type) qs.set('type', query.type);
    if (query.hasMedia !== undefined) qs.set('hasMedia', query.hasMedia ? '1' : '0');
    if (query.limit !== undefined) qs.set('limit', String(query.limit));
    if (query.cursor) qs.set('cursor', query.cursor);
    const res = await fetch(`${BASE_URL}/messages/search?${qs.toString()}`, { signal: options?.signal, cache: 'no-store' });
    return handleResponse(res, 'Failed to search messages', responseContracts.messageSearch);
  },

  /** #578: the messages surrounding one message, by id alone. */
  async getMessageContext(messageId: string, options?: { chatId?: string; before?: number; after?: number; signal?: AbortSignal }): Promise<MessageContextResult> {
    const qs = new URLSearchParams();
    if (options?.chatId) qs.set('chatId', options.chatId);
    if (options?.before !== undefined) qs.set('before', String(options.before));
    if (options?.after !== undefined) qs.set('after', String(options.after));
    const suffix = qs.toString();
    const res = await fetch(`${BASE_URL}/messages/${encodeURIComponent(messageId)}/context${suffix ? `?${suffix}` : ''}`, { signal: options?.signal, cache: 'no-store' });
    return handleResponse(res, 'Failed to fetch message context', responseContracts.messageContext);
  },

  /** #579: fetches a message's media lazily; returns the scoped download path for the bytes. */
  async loadMessageMedia(chatId: string, messageId: string): Promise<{ status: string; download: { path: string; expiresAt: number } }> {
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(messageId)}/media`, { method: 'POST' });
    return handleResponse(res, 'Failed to load media', responseContracts.mediaLoad);
  },

  /** #579: provider thumbnail URL for the viewer placeholder (owner session). */
  messageMediaThumbnailUrl(chatId: string, messageId: string): string {
    return `${BASE_URL}/chats/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(messageId)}/media/thumbnail`;
  },

  async listCalls(limit = 10): Promise<{ calls: CallRecord[]; total: number; limit: number; offset: number }> {
    const res = await fetch(`${BASE_URL}/calls?limit=${limit}`, { cache: 'no-store' });
    return handleResponse(res, 'Failed to fetch calls', responseContracts.calls);
  },

  async getGroupMetadata(groupId: string, options?: { signal?: AbortSignal }): Promise<{ group: GroupMetadataDto; refreshed: boolean; changedFields: string[] }> {
    const res = await fetch(`${BASE_URL}/groups/${encodeURIComponent(groupId)}/metadata`, { cache: 'no-store', signal: options?.signal });
    return handleResponse(res, 'Failed to fetch group metadata', responseContracts.groupMetadata);
  },

  // #501 slice 2: group creation and management. Destructive calls answer
  // with a confirmation payload instead of executing; the caller confirms
  // with the owner and repeats the call carrying the token.
  async createGroup(subject: string, participants: string[]): Promise<GroupMutationResult> {
    const res = await fetch(`${BASE_URL}/groups`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subject, participants }),
    });
    return handleResponse(res, 'Failed to create group', responseContracts.groupMutation);
  },

  async updateGroupParticipants(
    groupId: string,
    action: 'add' | 'remove' | 'promote' | 'demote',
    participants: string[],
    confirmationToken?: string,
  ): Promise<GroupMutationResult> {
    const res = await fetch(`${BASE_URL}/groups/${encodeURIComponent(groupId)}/participants`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, participants, ...(confirmationToken ? { confirmationToken } : {}) }),
    });
    return handleResponse(res, 'Failed to update group participants', responseContracts.groupMutation);
  },

  async updateGroupSubject(groupId: string, subject: string): Promise<GroupMutationResult> {
    const res = await fetch(`${BASE_URL}/groups/${encodeURIComponent(groupId)}/subject`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subject }),
    });
    return handleResponse(res, 'Failed to update group subject', responseContracts.groupMutation);
  },

  async updateGroupDescription(groupId: string, description: string | null): Promise<GroupMutationResult> {
    const res = await fetch(`${BASE_URL}/groups/${encodeURIComponent(groupId)}/description`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ description }),
    });
    return handleResponse(res, 'Failed to update group description', responseContracts.groupMutation);
  },

  async updateGroupPicture(groupId: string, imageBase64: string): Promise<GroupMutationResult> {
    const res = await fetch(`${BASE_URL}/groups/${encodeURIComponent(groupId)}/picture`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ imageBase64 }),
    });
    return handleResponse(res, 'Failed to update group picture', responseContracts.groupMutation);
  },

  async updateGroupSettings(groupId: string, patch: GroupSettingsPatchDto): Promise<GroupMutationResult> {
    const res = await fetch(`${BASE_URL}/groups/${encodeURIComponent(groupId)}/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    return handleResponse(res, 'Failed to update group settings', responseContracts.groupMutation);
  },

  async leaveGroup(groupId: string, confirmationToken?: string): Promise<GroupMutationResult> {
    const res = await fetch(`${BASE_URL}/groups/${encodeURIComponent(groupId)}/leave`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(confirmationToken ? { confirmationToken } : {}),
    });
    return handleResponse(res, 'Failed to leave group', responseContracts.groupMutation);
  },

  async getGroupAudit(groupId: string, limit = 10): Promise<{ audit: GroupAuditDto[] }> {
    const res = await fetch(`${BASE_URL}/groups/${encodeURIComponent(groupId)}/audit?limit=${limit}`, { cache: 'no-store' });
    return handleResponse(res, 'Failed to fetch group audit', responseContracts.groupAudit);
  },

  // #501 slice 3: the join-request approval queue. refresh polls WhatsApp
  // authoritatively; decisions answer per-request outcomes.
  async getGroupJoinRequests(groupId: string, refresh = false): Promise<GroupJoinRequestsDto> {
    const res = await fetch(`${BASE_URL}/groups/${encodeURIComponent(groupId)}/join-requests${refresh ? '?refresh=1' : ''}`, { cache: 'no-store' });
    return handleResponse(res, 'Failed to fetch group join requests', responseContracts.groupJoinRequests);
  },

  async decideGroupJoinRequests(
    groupId: string,
    action: 'approve' | 'reject',
    participants: string[],
  ): Promise<GroupJoinDecisionDto> {
    const res = await fetch(`${BASE_URL}/groups/${encodeURIComponent(groupId)}/join-requests/decide`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, participants }),
    });
    return handleResponse(res, 'Failed to decide group join requests', responseContracts.groupJoinDecision);
  },

  // #501 slice 4: the join-request auto-policy editor surface.
  async getGroupJoinPolicy(groupId: string): Promise<{ policy: GroupJoinPolicyDto }> {
    const res = await fetch(`${BASE_URL}/groups/${encodeURIComponent(groupId)}/join-policy`, { cache: 'no-store' });
    return handleResponse(res, 'Failed to fetch group join policy', responseContracts.groupJoinPolicy);
  },

  async updateGroupJoinPolicy(
    groupId: string,
    patch: Partial<Omit<GroupJoinPolicyDto, 'groupId' | 'revision' | 'updatedAt' | 'updatedBy'>>,
  ): Promise<GroupJoinPolicyUpdateDto> {
    const res = await fetch(`${BASE_URL}/groups/${encodeURIComponent(groupId)}/join-policy`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    return handleResponse(res, 'Failed to save group join policy', responseContracts.groupJoinPolicyUpdate);
  },

  /** #257: number health (budget remaining, warm-up day, pause state). */
  async getOutboundHealth(): Promise<{ outbound: OutboundHealth }> {
    const res = await fetch(`${BASE_URL}/outbound/health`, { cache: 'no-store' });
    return handleResponse(res, 'Failed to fetch outbound health', responseContracts.outboundHealth);
  },

  /** #948: the limits in force - send budget, autopilot reply cap, budget policies - with what is left. */
  async getOperatingLimits(): Promise<OperatingLimits> {
    const res = await fetch(`${BASE_URL}/owner/limits`, { cache: 'no-store' });
    return handleResponse(res, 'Failed to fetch the operating limits', responseContracts.operatingLimits);
  },

  /** #961: group anti-forward owner-review flags, metadata only. */
  async getGroupAntiForwardFlags(status?: 'open' | 'resolved'): Promise<{ flags: GroupAntiForwardFlag[]; openCount: number }> {
    const query = status ? `?status=${status}` : '';
    const res = await fetch(`${BASE_URL}/groups/anti-forward/flags${query}`, { cache: 'no-store' });
    return handleResponse(res, 'Failed to fetch anti-forward flags', responseContracts.groupAntiForwardFlags);
  },

  async resolveGroupAntiForwardFlag(
    flagId: string,
    resolution: 'dismissed' | 'exempted_sender' | 'exempted_channel',
  ): Promise<{ flag: GroupAntiForwardFlag }> {
    const res = await fetch(`${BASE_URL}/groups/anti-forward/flags/${encodeURIComponent(flagId)}/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ resolution }),
    });
    return handleResponse(res, 'Failed to resolve anti-forward flag', responseContracts.groupAntiForwardFlagResolved);
  },

  async pauseOutbound(): Promise<{ outbound: OutboundHealth }> {
    const res = await fetch(`${BASE_URL}/outbound/pause`, { method: 'POST' });
    return handleResponse(res, 'Failed to pause outbound sends', responseContracts.outboundHealth);
  },

  async resumeOutbound(): Promise<{ outbound: OutboundHealth }> {
    const res = await fetch(`${BASE_URL}/outbound/resume`, { method: 'POST' });
    return handleResponse(res, 'Failed to resume outbound sends', responseContracts.outboundHealth);
  },

  async getVerificationStats(): Promise<VerificationStats> {
    const res = await fetch(`${BASE_URL}/verification/stats`, { cache: 'no-store' });
    return handleResponse(res, 'Failed to fetch verification stats', responseContracts.verificationStats);
  },

  async recheckVerification(phone: string): Promise<{ supported: boolean; decision: VerificationDecisionView }> {
    const res = await fetch(`${BASE_URL}/verification/recheck`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone }),
    });
    return handleResponse(res, 'Failed to recheck number', responseContracts.verificationRecheck);
  },

  async sendMessage(chatId: string, text: string, replyToMessageId?: string, clientMutationId?: string): Promise<{ success: boolean; message?: ChatMessage; state: string; intentId: string }> {
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, replyToMessageId, clientMutationId: clientMutationId || crypto.randomUUID() })
    });
    return handleResponse(res, 'Failed to send message', responseContracts.sendMessage);
  },

  async sendInteractive(chatId: string, payload: InteractivePayload, mutationId: string) {
    const validated = validateInteractivePayload(payload);
    if (!validated.ok || !mutationId.trim()) throw new ApiError('Invalid interactive prompt', 400);
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/interactive`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': mutationId },
      redirect: 'error',
      body: JSON.stringify({ payload: validated.value })
    });
    return handleResponse(res, 'Failed to send interactive prompt', responseContracts.sendInteractive);
  },

  /** #497: sends a native poll (direct chats and groups; Baileys transport only). */
  async sendPoll(chatId: string, payload: PollPayload, mutationId: string) {
    const validated = validatePollPayload(payload);
    if (!validated.ok || !mutationId.trim()) throw new ApiError('Invalid poll', 400);
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/poll`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': mutationId },
      redirect: 'error',
      body: JSON.stringify({ payload: validated.value })
    });
    return handleResponse(res, 'Failed to send poll', responseContracts.sendPoll);
  },

  async listPolls(chatId: string, limit = 20) {
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/polls?limit=${limit}`, { cache: 'no-store' });
    return handleResponse(res, 'Failed to list polls', responseContracts.polls);
  },

  async getPollResults(chatId: string, pollMessageId: string) {
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/polls/${encodeURIComponent(pollMessageId)}`, { cache: 'no-store' });
    return handleResponse(res, 'Failed to load poll results', responseContracts.pollResults);
  },

  async closePoll(chatId: string, pollMessageId: string) {
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/polls/${encodeURIComponent(pollMessageId)}/close`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    return handleResponse(res, 'Failed to close poll', responseContracts.closePoll);
  },

  /** #498: sends a native location pin through the owner route. */
  async sendLocation(chatId: string, payload: LocationPayload, mutationId: string) {
    const validated = validateLocationPayload(payload);
    if (!validated.ok || !mutationId.trim()) throw new ApiError('Invalid location payload', 400);
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/location`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': mutationId },
      redirect: 'error',
      body: JSON.stringify({ location: validated.value })
    });
    return handleResponse(res, 'Failed to send location', responseContracts.sendLocationContact);
  },

  /** #498: sends a native contact card through the owner route. */
  async sendContact(chatId: string, payload: ContactCardPayload, mutationId: string) {
    const validated = validateContactCardPayload(payload);
    if (!validated.ok || !mutationId.trim()) throw new ApiError('Invalid contact card payload', 400);
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/contact`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': mutationId },
      redirect: 'error',
      body: JSON.stringify({ contact: validated.value })
    });
    return handleResponse(res, 'Failed to send contact card', responseContracts.sendLocationContact);
  },

  /** #504: start an owner live-location share (Baileys only). */
  async startLiveShare(chatId: string, input: { latitude: number; longitude: number; durationSeconds: number; caption?: string; accuracyInMeters?: number; speedInMps?: number }, mutationId: string) {
    const validated = validateLiveShareStart(input);
    if (!validated.ok || !mutationId.trim()) throw new ApiError('Invalid live-location start', 400);
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/live-location/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': mutationId },
      redirect: 'error',
      body: JSON.stringify(validated.value)
    });
    return handleResponse(res, 'Failed to start live location', responseContracts.liveShareStart);
  },

  /** #504: one GPS tick for the active share; the server bounds the wire rate. */
  async updateLiveShare(chatId: string, input: { latitude: number; longitude: number; clientSequence: number; accuracyInMeters?: number; speedInMps?: number }) {
    const validated = validateLiveShareUpdate(input);
    if (!validated.ok) throw new ApiError('Invalid live-location update', 400);
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/live-location/update`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      redirect: 'error',
      body: JSON.stringify(validated.value)
    });
    return handleResponse(res, 'Failed to update live location', responseContracts.liveShareUpdate);
  },

  /** #504: stop the active share; sends the final update server-side. */
  async stopLiveShare(chatId: string) {
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/live-location/stop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      redirect: 'error',
      body: JSON.stringify({})
    });
    return handleResponse(res, 'Failed to stop live location', responseContracts.liveShareStop);
  },

  /** #504: the active share for a chat, if any. */
  async getLiveShare(chatId: string) {
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/live-location`, { redirect: 'error' });
    return handleResponse(res, 'Failed to fetch live location', responseContracts.liveShareStatus);
  },
};
