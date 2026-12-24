import type { InteractivePayload } from '../../../src/domain/interactive-message';
import type {
  CompactionDecision,
  CompactionOutcome,
  CompactionProposal,
  GroupPolicy,
  VoiceProfile,
  ChatMessage,
  ChatSummary,
  ConversationLifecycleEvent,
  ConversationStatus,
  ModeratorPersona,
  PolicyConfig,
  AgentDraft,
  FlywheelApplyResult,
  FlywheelOverview,
  FlywheelProposalView,
  DesignedVoiceRecord,
} from './types';
import { record, responseContracts } from './response-contracts';
import { ApiError, BASE_URL, handleResponse } from './http';
import {
  isDesignedVoiceRecord,
  type DraftCalibrationReportDto,
  type ShadowCalibrationReportDto,
  type FunnelMethodMeta,
  type CircuitBreakerStatus,
  type FunnelDispatchResult,
  type ContactMemoryItem,
  type SimulationResult,
  type StickerResult,
} from './client-shared';

/** Shareable sources, CRM, groups, agenda, broadcasts, settings and integrations of the dashboard API client. */
export const apiOps = {
  /** #622: send a configured location/card by id; the payload stays server-side. */
  async sendShareableSource(chatId: string, kind: 'location' | 'contact', sourceId: string, mutationId: string) {
    const res = await fetch(`${BASE_URL}/shareable-sources/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': mutationId },
      body: JSON.stringify({ chatId, kind, sourceId })
    });
    return handleResponse(res, 'Failed to send shareable source', responseContracts.sendShareable);
  },

  async getShareAudit() {
    const res = await fetch(`${BASE_URL}/shareable-sources/audit`);
    return handleResponse(res, 'Failed to fetch share audit', responseContracts.shareAudit);
  },

  async materializeShareCard(contactId: string, fields: string[], extras: { organization?: string; title?: string; email?: string; url?: string }) {
    const res = await fetch(`${BASE_URL}/shareable-sources/cards/from-contact`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contactId, fields, extras })
    });
    return handleResponse(res, 'Failed to build shareable card', responseContracts.shareCardMaterialized);
  },

  /** #418: sends reply buttons/a list; deliveryMode says native choices vs numbered-text fallback. */
  async sendInteractiveMessage(chatId: string, interactive: InteractivePayload, replyToMessageId?: string, clientMutationId?: string): Promise<{ success: boolean; message?: ChatMessage; state: string; intentId: string; deliveryMode?: 'interactive' | 'text_fallback' }> {
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/interactive`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ interactive, replyToMessageId, clientMutationId: clientMutationId || crypto.randomUUID() })
    });
    return handleResponse(res, 'Failed to send interactive message', responseContracts.sendInteractive);
  },

  async retrySendIntent(intentId: string, clientMutationId: string): Promise<{ success: boolean; state: string; intentId: string }> {
    const res = await fetch(`${BASE_URL}/send-intents/${encodeURIComponent(intentId)}/retry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirm: true, clientMutationId })
    });
    return handleResponse(res, 'Failed to retry send intent', responseContracts.sendIntent);
  },

  async setGroupPolicy(chatId: string, policy: GroupPolicy): Promise<{ success: boolean }> {
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/group-policy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ policy })
    });
    return handleResponse(res, 'Failed to set group reply rule', responseContracts.success);
  },

  async setChatMode(chatId: string, mode: 'autopilot' | 'copilot' | 'human'): Promise<{ success: boolean }> {
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/mode`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode })
    });
    return handleResponse(res, 'Failed to set chat mode', responseContracts.success);
  },

  async setConversationStatus(chatId: string, status: ConversationStatus): Promise<{ success: boolean }> {
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status })
    });
    return handleResponse(res, 'Failed to set conversation status', responseContracts.success);
  },

  async setConversationAssignee(chatId: string, assignee: string | null): Promise<{ success: boolean }> {
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/assignee`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ assignee })
    });
    return handleResponse(res, 'Failed to set conversation assignee', responseContracts.success);
  },

  async getConversationLifecycle(chatId: string): Promise<{ chat: ChatSummary; events: ConversationLifecycleEvent[] }> {
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/lifecycle`);
    return handleResponse(res, 'Failed to fetch conversation lifecycle', responseContracts.conversationLifecycle);
  },

  async sendReaction(chatId: string, messageId: string, emoji: string): Promise<{ success: boolean }> {
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/reaction`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messageId, emoji, clientMutationId: crypto.randomUUID() })
    });
    return handleResponse(res, 'Failed to send reaction', responseContracts.success);
  },

  async listDrafts(): Promise<{ drafts: AgentDraft[] }> {
    const res = await fetch(`${BASE_URL}/drafts`);
    return handleResponse(res, 'Failed to list drafts', responseContracts.drafts);
  },

  async approveDraft(draftId: string, editedText?: string, asVoice?: boolean): Promise<{ success: boolean }> {
    const res = await fetch(`${BASE_URL}/drafts/${draftId}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ editedText, asVoice })
    });
    return handleResponse(res, 'Failed to approve draft', responseContracts.success);
  },

  async rejectDraft(draftId: string): Promise<{ success: boolean }> {
    const res = await fetch(`${BASE_URL}/drafts/${draftId}/reject`, { method: 'POST' });
    return handleResponse(res, 'Failed to reject draft', responseContracts.success);
  },

  async previewVoice(profile: VoiceProfile, text: string, signal?: AbortSignal): Promise<Blob> {
    const res = await fetch(BASE_URL + '/persona/voice-preview', {
      method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({profile,text}), signal
    });
    if (!res.ok) {
      const body:unknown = await res.json().catch(()=>null);
      throw new ApiError(record(body) && typeof body.error === 'string' ? body.error : 'Voice preview failed',res.status);
    }
    if (!res.headers.get('Content-Type')?.startsWith('audio/ogg')) throw new ApiError('Unexpected voice preview format');
    return res.blob();
  },

  async designVoice(name: string, description: string, baseVoice: string | undefined, consentAttested: boolean): Promise<{voiceId:string;designed:DesignedVoiceRecord}> {
    const res = await fetch(BASE_URL + '/persona/voice-design', {
      method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({name,description,baseVoice,consentAttested})
    });
    const body:unknown = await res.json().catch(()=>null);
    if (!res.ok) throw new ApiError(record(body) && typeof body.error === 'string' ? body.error : 'Voice creation could not be confirmed',res.status);
    if (!record(body) || typeof body.voiceId !== 'string' || !/^voice_[A-Za-z0-9_-]{1,154}$/.test(body.voiceId) || !isDesignedVoiceRecord(body.designed) || body.designed.providerVoiceId !== body.voiceId) throw new ApiError('Voice creation returned an invalid designed-voice record');
    return {voiceId:body.voiceId,designed:body.designed};
  },

  /** #258 slice 13: clone a voice from samples behind the clone consent gate. */
  async cloneVoice(name: string, sourceAudioBase64: string, consentAudioBase64: string, sampleOwnership: 'own_voice' | 'consented_donor', consentAttested: boolean, donorConsentAttested: boolean, retention?: { retainSamples: boolean; retentionDays: number; donorRetentionConsentAttested: boolean }): Promise<{voiceId:string;designed:DesignedVoiceRecord;retention?:string;retentionExpiresAt?:string}> {
    const res = await fetch(BASE_URL + '/persona/voice-clone', {
      method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({name,sourceAudioBase64,consentAudioBase64,sampleOwnership,consentAttested,donorConsentAttested,...(retention ? {retainSamples:retention.retainSamples,retentionDays:retention.retentionDays,donorRetentionConsentAttested:retention.donorRetentionConsentAttested} : {})})
    });
    const body:unknown = await res.json().catch(()=>null);
    if (!res.ok) throw new ApiError(record(body) && typeof body.error === 'string' ? body.error : 'Voice cloning could not be confirmed',res.status);
    if (!record(body) || typeof body.voiceId !== 'string' || !/^voice_[A-Za-z0-9_-]{1,154}$/.test(body.voiceId) || !isDesignedVoiceRecord(body.designed) || body.designed.providerVoiceId !== body.voiceId || !body.designed.clone) throw new ApiError('Voice cloning returned an invalid cloned-voice record');
    return {voiceId:body.voiceId,designed:body.designed,...(typeof body.retention === 'string' ? {retention:body.retention} : {}),...(typeof body.retentionExpiresAt === 'string' ? {retentionExpiresAt:body.retentionExpiresAt} : {})};
  },

  /** #258 slice 14: re-clone from retained samples; returns the refreshed persona. */
  async recloneVoice(voiceId: string, consentAudioBase64?: string): Promise<{profiles: VoiceProfile[]; outcome: Record<string, unknown>}> {
    const res = await fetch(BASE_URL + '/persona/voice-design/' + encodeURIComponent(voiceId) + '/reclone', {
      method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(consentAudioBase64 ? {consentAudioBase64} : {})
    });
    const body:unknown = await res.json().catch(()=>null);
    if (!res.ok) throw new ApiError(record(body) && typeof body.error === 'string' ? body.error : 'Voice re-cloning could not be confirmed',res.status);
    if (!record(body) || !record(body.persona) || !Array.isArray(body.persona.voiceProfiles)) throw new ApiError('Voice re-cloning returned an invalid persona');
    const profiles: VoiceProfile[] = [];
    for (const candidate of body.persona.voiceProfiles) {
      if (!record(candidate) || typeof candidate.id !== 'string' || typeof candidate.name !== 'string'
        || typeof candidate.voice !== 'string' || typeof candidate.style !== 'string' || typeof candidate.enabled !== 'boolean'
        || (candidate.model !== 'gemini-3.8-flash-tts' && candidate.model !== 'gemini-3.8-flash-lite-tts')
        || (candidate.designed !== undefined && !isDesignedVoiceRecord(candidate.designed))) {
        throw new ApiError('Voice re-cloning returned an invalid voice profile');
      }
      profiles.push({
        id: candidate.id, name: candidate.name, voice: candidate.voice, model: candidate.model,
        style: candidate.style, enabled: candidate.enabled,
        ...(candidate.designed !== undefined ? { designed: candidate.designed } : {}),
      });
    }
    return { profiles, outcome: body };
  },

  /** #258 slice 14: destroy retained samples only; returns the refreshed persona. */
  async eraseVoiceSamples(voiceId: string): Promise<{profiles: VoiceProfile[]; outcome: Record<string, unknown>}> {
    const res = await fetch(BASE_URL + '/persona/voice-design/' + encodeURIComponent(voiceId) + '/samples', { method:'DELETE' });
    const body:unknown = await res.json().catch(()=>null);
    if (!res.ok) throw new ApiError(record(body) && typeof body.error === 'string' ? body.error : 'Could not erase the retained voice samples',res.status);
    if (!record(body) || !record(body.persona) || !Array.isArray(body.persona.voiceProfiles)) throw new ApiError('Sample erasure returned an invalid persona');
    const profiles: VoiceProfile[] = [];
    for (const candidate of body.persona.voiceProfiles) {
      if (!record(candidate) || typeof candidate.id !== 'string' || typeof candidate.name !== 'string'
        || typeof candidate.voice !== 'string' || typeof candidate.style !== 'string' || typeof candidate.enabled !== 'boolean'
        || (candidate.model !== 'gemini-3.8-flash-tts' && candidate.model !== 'gemini-3.8-flash-lite-tts')
        || (candidate.designed !== undefined && !isDesignedVoiceRecord(candidate.designed))) {
        throw new ApiError('Sample erasure returned an invalid voice profile');
      }
      profiles.push({
        id: candidate.id, name: candidate.name, voice: candidate.voice, model: candidate.model,
        style: candidate.style, enabled: candidate.enabled,
        ...(candidate.designed !== undefined ? { designed: candidate.designed } : {}),
      });
    }
    return { profiles, outcome: body };
  },

  /** #258 slice 10: lifecycle mutations return the refreshed persona. */
  async designedVoiceLifecycle(voiceId: string, action: 'revoke' | 'delete' | 'erase' | 'rename', name?: string): Promise<{profiles: VoiceProfile[]; outcome: Record<string, unknown>}> {
    const path = BASE_URL + '/persona/voice-design/' + encodeURIComponent(voiceId);
    const init: RequestInit = action === 'revoke'
      ? { method: 'POST' }
      : action === 'rename'
        ? { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) }
        : { method: 'DELETE' };
    const res = await fetch(action === 'revoke' ? path + '/revoke' : action === 'erase' ? path + '?erase=true' : path, init);
    const body: unknown = await res.json().catch(() => null);
    if (!res.ok) throw new ApiError(record(body) && typeof body.error === 'string' ? body.error : 'Designed voice lifecycle action failed', res.status);
    if (!record(body) || !record(body.persona) || !Array.isArray(body.persona.voiceProfiles)) throw new ApiError('Designed voice lifecycle returned an invalid persona');
    const profiles: VoiceProfile[] = [];
    for (const candidate of body.persona.voiceProfiles) {
      if (!record(candidate) || typeof candidate.id !== 'string' || typeof candidate.name !== 'string'
        || typeof candidate.voice !== 'string' || typeof candidate.style !== 'string' || typeof candidate.enabled !== 'boolean'
        || (candidate.model !== 'gemini-3.8-flash-tts' && candidate.model !== 'gemini-3.8-flash-lite-tts')
        || (candidate.designed !== undefined && !isDesignedVoiceRecord(candidate.designed))) {
        throw new ApiError('Designed voice lifecycle returned an invalid voice profile');
      }
      profiles.push({
        id: candidate.id, name: candidate.name, voice: candidate.voice, model: candidate.model,
        style: candidate.style, enabled: candidate.enabled,
        ...(candidate.designed !== undefined ? { designed: candidate.designed } : {}),
      });
    }
    return { profiles, outcome: body };
  },

  async designVoiceWithAI(description: string): Promise<{voice:string;name:string;style:string}> {
    const res = await fetch(BASE_URL + '/persona/voice-design/ai', {
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({description})
    });
    const body:unknown = await res.json().catch(()=>null);
    if (!res.ok) throw new ApiError(record(body) && typeof body.error==='string' ? body.error : 'AI voice creation failed',res.status);
    if (!record(body) || typeof body.voice!=='string' || !/^[A-Za-z][A-Za-z0-9_-]{0,159}$/.test(body.voice) ||
        typeof body.name!=='string' || !body.name.trim() || body.name.length>120 || typeof body.style!=='string' || body.style.length>240) {
      throw new ApiError('Invalid AI voice design response');
    }
    return {voice:body.voice,name:body.name,style:body.style};
  },

  async getPersona(): Promise<{ persona: ModeratorPersona; policy: PolicyConfig; personaConfigured?: boolean }> {
    const res = await fetch(`${BASE_URL}/persona`);
    return handleResponse(res, 'Failed to fetch persona', responseContracts.persona);
  },

  async updatePersona(persona: Partial<ModeratorPersona>, policy?: Partial<PolicyConfig>): Promise<{ success: boolean; persona: ModeratorPersona; policy: PolicyConfig; personaConfigured?: boolean }> {
    const res = await fetch(`${BASE_URL}/persona`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ persona, policy })
    });
    return handleResponse(res, 'Failed to update persona', responseContracts.personaUpdate);
  },

  async simulate(text: string, senderName?: string): Promise<SimulationResult> {
    const res = await fetch(`${BASE_URL}/simulate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, senderName })
    });
    return handleResponse(res, 'Could not preview assistant response', responseContracts.simulation);
  },

  async getFunnelMethods(signal?: AbortSignal): Promise<{ methods: FunnelMethodMeta[] }> {
    const res = await fetch(`${BASE_URL}/funnel/methods`, { signal, cache: 'no-store' });
    return handleResponse(res, 'Failed to fetch funnel methods', responseContracts.funnelMethods);
  },

  async getFunnelStats(signal?: AbortSignal): Promise<{ circuitBreakers: CircuitBreakerStatus[]; activeMethodsCount: number }> {
    const res = await fetch(`${BASE_URL}/funnel/stats`, { signal, cache: 'no-store' });
    return handleResponse(res, 'Failed to fetch funnel stats', responseContracts.funnelStats);
  },

  async dispatchFunnel(data: { method: string; payload?: Record<string, unknown>; queryParams?: Record<string, string>; timeoutMs?: number }, key: string): Promise<FunnelDispatchResult> {
    const res = await fetch(`${BASE_URL}/funnel/dispatch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': key.trim() },
      body: JSON.stringify(data)
    });
    return handleResponse(res, 'Failed to dispatch funnel request', responseContracts.funnelDispatch);
  },

  async resetCircuitBreaker(targetId: string, key: string): Promise<{ success: boolean; targetId: string }> {
    const res = await fetch(`${BASE_URL}/funnel/circuit-breaker/reset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': key.trim() },
      body: JSON.stringify({ targetId })
    });
    return handleResponse(res, 'Failed to reset circuit breaker', responseContracts.circuitBreakerReset);
  },

  async getMemories(chatId: string): Promise<{ memories: ContactMemoryItem[] }> {
    const res = await fetch(`${BASE_URL}/contacts/${encodeURIComponent(chatId)}/memories`);
    return handleResponse(res, 'Failed to fetch contact memories', responseContracts.contactMemories);
  },

  async addMemory(chatId: string, content: string): Promise<{ status: string; message?: string; memories?: ContactMemoryItem[] }> {
    const res = await fetch(`${BASE_URL}/contacts/${encodeURIComponent(chatId)}/memories`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content })
    });
    return handleResponse(res, 'Failed to save contact memory', responseContracts.savedMemory);
  },

  async deleteMemory(chatId: string, memoryId: string): Promise<{ success: boolean }> {
    const res = await fetch(`${BASE_URL}/contacts/${encodeURIComponent(chatId)}/memories/${encodeURIComponent(memoryId)}`, {
      method: 'DELETE'
    });
    return handleResponse(res, 'Failed to delete contact memory', responseContracts.success);
  },

  async getChatStyle(chatId: string): Promise<{ style: string }> {
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/style`);
    return handleResponse(res, 'Failed to fetch chat style', responseContracts.style);
  },

  async setChatStyle(chatId: string, style: string): Promise<{ success: boolean; style: string }> {
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/style`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ style })
    });
    return handleResponse(res, 'Failed to update chat style', responseContracts.updatedStyle);
  },

  async sendSticker(chatId: string, stickerBase64: string, clientMutationId: string): Promise<{ success: boolean; message?: ChatMessage; state: string; intentId: string }> {
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/stickers`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stickerBase64, clientMutationId })
    });
    return handleResponse(res, 'Failed to send sticker', responseContracts.sendMessage);
  },

  async createSticker(data: { imageBase64: string; mimeType: string; crop?: boolean; text?: string }): Promise<StickerResult> {
    const res = await fetch(`${BASE_URL}/media/sticker`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data)
    });
    return handleResponse(res, 'Failed to generate sticker', responseContracts.sticker);
  },

  async deleteChat(chatId: string): Promise<{ success: boolean; chatId: string }> {
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}`, {
      method: 'DELETE'
    });
    return handleResponse(res, 'Failed to delete chat', responseContracts.chatMutation);
  },

  async clearChatMessages(chatId: string): Promise<{ success: boolean; chatId: string }> {
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/messages`, {
      method: 'DELETE'
    });
    return handleResponse(res, 'Failed to clear chat messages', responseContracts.chatMutation);
  },

  /** #297: shadow-mode calibration report over recorded draft outcomes. Read-only. */
  async getDraftCalibration(threshold: number): Promise<DraftCalibrationReportDto> {
    const res = await fetch(`${BASE_URL}/drafts/calibration?threshold=${encodeURIComponent(String(threshold))}`, { cache: 'no-store' });
    return handleResponse(res, 'Failed to load draft calibration', responseContracts.draftCalibration);
  },

  /** #297 slice 1c: shadow calibrator evaluation. Read-only evidence; never applied to the gate. */
  async getShadowCalibration(targetErrorRate: number): Promise<ShadowCalibrationReportDto> {
    const res = await fetch(`${BASE_URL}/drafts/calibration/shadow?targetErrorRate=${encodeURIComponent(String(targetErrorRate))}`, { cache: 'no-store' });
    return handleResponse(res, 'Failed to load shadow calibration', responseContracts.shadowCalibration);
  },

  async getPendingCompaction(): Promise<CompactionProposal | null> {
    const res = await fetch(`${BASE_URL}/learning/state`);
    const state = await handleResponse(res, 'Failed to load learning state', responseContracts.learningCompaction);
    return state.pendingCompaction;
  },

  /** #319: 404, 409 and 422 still carry the outcome, so the body is read whatever the status. */
  async resolveCompaction(proposalId: string, decision: CompactionDecision): Promise<CompactionOutcome> {
    const res = await fetch(`${BASE_URL}/learning/compaction/${encodeURIComponent(proposalId)}/${decision}`, { method: 'POST' });
    const body: unknown = await res.json().catch(() => null);
    if (!responseContracts.compactionResolution(body)) throw new ApiError('Failed to save the decision on the rule merge', res.status);
    return body.status;
  },

  /** #458: Evolution gaps + flywheel proposal queue (read-only slice 1). */
  async getFlywheelOverview(): Promise<FlywheelOverview> {
    const res = await fetch(`${BASE_URL}/flywheel/overview`);
    return handleResponse(res, 'Failed to load the Evolution gaps', responseContracts.flywheelOverview);
  },

  async reviewFlywheelProposal(proposalId: string, state: 'reviewed' | 'rejected'): Promise<FlywheelProposalView> {
    const res = await fetch(`${BASE_URL}/flywheel/proposals/${encodeURIComponent(proposalId)}/review`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ state }),
    });
    const body = await handleResponse(res, 'Failed to save the proposal review', responseContracts.flywheelReview);
    return body.proposal;
  },

  /** #458 slice 2: owner approval — applies the proposal behind the evaluation gate. */
  async applyFlywheelProposal(proposalId: string, input: {
    editedBullet?: string;
    reviewByDays?: number;
    overrideGate?: boolean;
    overrideReason?: string;
    acknowledgeConflicts?: boolean;
  }): Promise<FlywheelApplyResult> {
    const res = await fetch(`${BASE_URL}/flywheel/proposals/${encodeURIComponent(proposalId)}/apply`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    });
    if (res.ok) return handleResponse(res, 'Failed to apply the proposal', responseContracts.flywheelApply);
    // Gate blocks (422) and unacknowledged conflicts (409) are owner
    // decisions, not transport failures: surface them structured.
    const body: unknown = await res.json().catch(() => null);
    if (record(body) && body.error === 'gate_blocked' && responseContracts.flywheelGateBlocked(body)) {
      return { outcome: 'gate_blocked', gate: body.gate, proposal: body.proposal };
    }
    if (record(body) && body.error === 'conflict_unacknowledged' && responseContracts.flywheelConflict(body)) {
      return { outcome: 'conflict_unacknowledged', detail: body.detail, conflicts: body.conflicts };
    }
    const error = record(body) ? body.error : undefined;
    const detail = record(body) ? body.detail : undefined;
    throw new ApiError(
      (typeof detail === 'string' && detail) || (typeof error === 'string' && error) || 'Failed to apply the proposal',
      res.status,
    );
  },
};
