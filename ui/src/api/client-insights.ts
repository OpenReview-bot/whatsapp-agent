import type {
  ChatMessage,
  ModeratorPersona,
  PolicyConfig,
  WorkspaceStats,
  WorkspaceCleanResult,
  ContextBudgetStatus,
  ConversationFold,
  ConversationNoteView,
  BroadcastCampaignSummary,
  BroadcastRecipient,
  EligibleBroadcastContact,
  BroadcastTransport,
  BroadcastApprovalMode,
  BroadcastRichContent,
  BroadcastAudienceFilter,
  MetaTemplateSummary,
  MetaTemplateSyncState,
  FablePatchDocumentDto,
  FablePatchPreviewResponse,
  FablePatchApplyResponse,
  FablePatchSnapshotSummary,
  FablePatchSchemaResponse,
  FablePatchGenerateResponse,
  FablePatchMode,
  FlywheelLessonView,
  FlywheelTraceView,
  RuleWindowView,
  StatusPostKind,
  StatusPostSummary,
  StatusPostView,
  MetaBilledAnalyticsResponse,
} from './types';
import { responseContracts } from './response-contracts';
import { BASE_URL, handleResponse, isRecordObj } from './http';
import type { FastDecisionCardDto, ProactiveOverviewResponse } from './client-shared';

/** Flywheel, fast decisions, proactive and knowledge endpoints of the dashboard API client. */
export const apiInsights = {
  /** #458 slice 3: historical grounding trace for a past reply. */
  async getFlywheelTrace(turnId: string): Promise<FlywheelTraceView> {
    const res = await fetch(`${BASE_URL}/flywheel/traces/${encodeURIComponent(turnId)}`);
    const body = await handleResponse(res, 'Failed to load the grounding trace', responseContracts.flywheelTrace);
    return body.trace;
  },

  async revertFlywheelLesson(lessonId: string): Promise<FlywheelLessonView> {
    const res = await fetch(`${BASE_URL}/flywheel/lessons/${encodeURIComponent(lessonId)}/revert`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    const body = await handleResponse(res, 'Failed to revert the lesson', responseContracts.flywheelRevert);
    return body.lesson;
  },

  /** #456: Jev fast-decision operator cards. */
  async getFastDecisions(): Promise<{ tasks: FastDecisionCardDto[] }> {
    const res = await fetch(`${BASE_URL}/ai/fast-decisions`);
    return handleResponse(res, 'Failed to load fast-decision tasks', responseContracts.fastDecisions);
  },

  /** #456: explicit owner promotion/demotion; the server enforces confirmation and blockers. */
  async setFastDecisionState(
    taskId: string,
    input: { state: 'off' | 'observing' | 'deciding'; confirm: boolean; acknowledgeBlockers?: boolean; reason?: string },
  ): Promise<{ task: FastDecisionCardDto }> {
    const res = await fetch(`${BASE_URL}/ai/fast-decisions/${encodeURIComponent(taskId)}/state`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
    return handleResponse(res, 'Fast-decision state change refused', responseContracts.fastDecisionState);
  },

  /** #459: prompt version operator surface (tenant layer of the default scope). */
  async getPromptVersions(layer: 'tenant' | 'campaign' = 'tenant') {
    const res = await fetch(`${BASE_URL}/prompts/default/versions?layer=${layer}`);
    return handleResponse(res, 'Failed to load prompt versions', responseContracts.promptVersions);
  },

  async getPromptVersion(versionId: string) {
    const res = await fetch(`${BASE_URL}/prompts/default/versions/${encodeURIComponent(versionId)}`);
    return handleResponse(res, 'Failed to load prompt version', responseContracts.promptVersionDetail);
  },

  async getPromptDiff(from: string, to: string) {
    const res = await fetch(`${BASE_URL}/prompts/default/diff?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`);
    return handleResponse(res, 'Failed to load prompt diff', responseContracts.promptDiff);
  },

  async testPromptVersion(versionId: string) {
    const res = await fetch(`${BASE_URL}/prompts/default/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ versionId }),
    });
    return handleResponse(res, 'Prompt version test failed', responseContracts.promptTest);
  },

  async publishPromptVersion(versionId: string) {
    const res = await fetch(`${BASE_URL}/prompts/default/publish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ versionId }),
    });
    return handleResponse(res, 'Prompt publish refused', responseContracts.promptPublish);
  },

  async rollbackPromptLayer(layer: 'tenant' | 'campaign') {
    const res = await fetch(`${BASE_URL}/prompts/default/rollback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ layer }),
    });
    return handleResponse(res, 'Prompt rollback refused', responseContracts.promptRollback);
  },

  async getWorkspaceStats(): Promise<WorkspaceStats> {
    const res = await fetch(`${BASE_URL}/workspace/stats`);
    return handleResponse(res, 'Failed to fetch workspace storage stats', responseContracts.workspaceStats);
  },

  async cleanWorkspace(): Promise<WorkspaceCleanResult> {
    const res = await fetch(`${BASE_URL}/workspace/clean`, {
      method: 'POST'
    });
    return handleResponse(res, 'Failed to clean workspace cache', responseContracts.workspaceClean);
  },

  async resetWorkspace(target: 'all' | 'session' | 'chats' | 'drafts' | 'memories' | 'learning' | 'cache'): Promise<{ success: boolean; target: string; [key: string]: unknown }> {
    const res = await fetch(`${BASE_URL}/workspace/reset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ target })
    });
    return handleResponse(res, `Failed to reset workspace ${target}`, responseContracts.workspaceReset);
  },

  async getContextStatus(chatId: string): Promise<{ chatId: string; status: ContextBudgetStatus | null }> {
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/context-status`);
    return handleResponse(res, 'Failed to fetch context status', responseContracts.contextStatus);
  },

  async getRuleWindows(chatId: string): Promise<{ windows: RuleWindowView[] }> {
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/rule-windows`);
    return handleResponse(res, 'Failed to fetch rule windows', responseContracts.ruleWindows);
  },

  async listChatNotes(
    chatId: string,
    options?: { limit?: number; before?: string; signal?: AbortSignal },
  ): Promise<{ chatId: string; notes: ConversationNoteView[]; currentActorId: string; nextCursor?: string | null }> {
    const params = new URLSearchParams();
    if (options?.limit) params.set('limit', String(options.limit));
    if (options?.before) params.set('before', options.before);
    const qs = params.toString();
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/notes${qs ? `?${qs}` : ''}`, { cache: 'no-store', signal: options?.signal });
    return handleResponse(res, 'Failed to fetch internal notes', responseContracts.conversationNotes);
  },

  async createChatNote(chatId: string, body: string): Promise<{ note: ConversationNoteView }> {
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/notes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ body }),
    });
    return handleResponse(res, 'Failed to create internal note', responseContracts.conversationNote);
  },

  async updateChatNote(chatId: string, noteId: string, body: string): Promise<{ note: ConversationNoteView }> {
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/notes/${encodeURIComponent(noteId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ body }),
    });
    return handleResponse(res, 'Failed to update internal note', responseContracts.conversationNote);
  },

  async deleteChatNote(chatId: string, noteId: string): Promise<{ deleted: boolean; id: string }> {
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/notes/${encodeURIComponent(noteId)}`, {
      method: 'DELETE',
    });
    return handleResponse(res, 'Failed to delete internal note', responseContracts.conversationNoteDeleted);
  },

  async getFolds(chatId: string, tier?: number): Promise<{ chatId: string; folds: ConversationFold[] }> {
    const q = tier ? `?tier=${tier}` : '';
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/folds${q}`);
    return handleResponse(res, 'Failed to fetch folds', responseContracts.folds);
  },

  async foldNow(chatId: string) {
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/fold-now`, { method: 'POST' });
    return handleResponse(res, 'Failed to trigger context compression', responseContracts.foldCompression);
  },

  async getFoldJob(chatId: string, jobId: string, signal?: AbortSignal) {
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/fold-jobs/${encodeURIComponent(jobId)}`, { signal, cache: 'no-store' });
    return handleResponse(res, 'Failed to check compression progress', responseContracts.foldJob);
  },

  async searchMemory(chatId: string, query: string, limit = 25): Promise<{ chatId: string; query: string; results: { messages: ChatMessage[]; folds: ConversationFold[] } }> {
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/memory-search?query=${encodeURIComponent(query)}&limit=${limit}`);
    return handleResponse(res, 'Failed to search memory', responseContracts.memorySearch);
  },

  async decompressFold(chatId: string, foldId: string, aroundId?: string): Promise<{ foldId: string; chatId: string; total: number; messages: ChatMessage[] }> {
    const q = aroundId ? `?around=${encodeURIComponent(aroundId)}` : '';
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/folds/${encodeURIComponent(foldId)}/decompress${q}`);
    return handleResponse(res, 'Failed to decompress fold', responseContracts.decompressedFold);
  },

  async listBroadcasts(): Promise<{ campaigns: BroadcastCampaignSummary[] }> {
    const res = await fetch(`${BASE_URL}/broadcasts`);
    return handleResponse(res, 'Failed to load broadcasts', responseContracts.broadcasts);
  },

  async previewBroadcastAudience(audiencePrompt?: string, filter?: BroadcastAudienceFilter): Promise<{ contacts: EligibleBroadcastContact[]; excludedNoInbound?: number }> {
    const res = await fetch(`${BASE_URL}/broadcasts/audience`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ audiencePrompt, filter })
    });
    return handleResponse(res, 'Failed to preview audience', responseContracts.broadcastAudience);
  },

  async createBroadcast(payload: {
    name: string;
    goal: string;
    transport: BroadcastTransport;
    approvalMode: BroadcastApprovalMode;
    audiencePrompt?: string;
    audienceFilter?: BroadcastAudienceFilter;
    permissionConfirmed?: boolean;
    pacing?: {minDelayMs: number; maxDelayMs: number; maxWindowMinutes?: number; quietHours?: {from:number;to:number;timeZone:string}};
    richContent: BroadcastRichContent;
    followUp?: { enabled: boolean; delayMinutes: number; triggerOn: 'read_no_reply' | 'delivered_no_reply'; messagePrompt: string };
  }): Promise<{ campaign: BroadcastCampaignSummary; recipients: BroadcastRecipient[] }> {
    const res = await fetch(`${BASE_URL}/broadcasts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    return handleResponse(res, 'Failed to create broadcast', responseContracts.broadcastDetails);
  },

  async getBroadcast(id: string): Promise<{ campaign: BroadcastCampaignSummary; recipients: BroadcastRecipient[] }> {
    const res = await fetch(`${BASE_URL}/broadcasts/${encodeURIComponent(id)}`);
    return handleResponse(res, 'Failed to load broadcast details', responseContracts.broadcastDetails);
  },

  async updateBroadcastRecipient(
    campaignId: string,
    recipientId: string,
    patch: { personalizedText?: string; status?: 'draft' | 'approved' | 'skipped' }
  ): Promise<{ recipient: BroadcastRecipient }> {
    const res = await fetch(`${BASE_URL}/broadcasts/${encodeURIComponent(campaignId)}/recipients/${encodeURIComponent(recipientId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch)
    });
    return handleResponse(res, 'Failed to update recipient', responseContracts.broadcastRecipient);
  },

  async regenerateBroadcastRecipient(campaignId: string, recipientId: string, name?: string): Promise<{recipient:BroadcastRecipient}> {
    const res = await fetch(`${BASE_URL}/broadcasts/${encodeURIComponent(campaignId)}/recipients/${encodeURIComponent(recipientId)}/regenerate`,{
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name}),
    });
    return handleResponse(res,'Failed to regenerate draft',responseContracts.broadcastRecipient);
  },

  async approveBroadcast(id: string): Promise<{ campaign: BroadcastCampaignSummary }> {
    const res = await fetch(`${BASE_URL}/broadcasts/${encodeURIComponent(id)}/approve`, { method: 'POST' });
    return handleResponse(res, 'Failed to approve broadcast', responseContracts.broadcastCampaign);
  },

  async pauseBroadcast(id: string): Promise<{ campaign: BroadcastCampaignSummary }> {
    const res = await fetch(`${BASE_URL}/broadcasts/${encodeURIComponent(id)}/pause`, { method: 'POST' });
    return handleResponse(res, 'Failed to pause broadcast', responseContracts.broadcastCampaign);
  },

  async cancelBroadcast(id: string): Promise<{ campaign: BroadcastCampaignSummary }> {
    const res = await fetch(`${BASE_URL}/broadcasts/${encodeURIComponent(id)}/cancel`, { method: 'POST' });
    return handleResponse(res, 'Failed to cancel broadcast', responseContracts.broadcastCampaign);
  },

  async listStatusPosts(): Promise<{ posts: StatusPostSummary[] }> {
    const res = await fetch(`${BASE_URL}/status-posts`);
    return handleResponse(res, 'Failed to load status posts', responseContracts.statusPosts);
  },

  async getStatusPost(id: string): Promise<{ post: StatusPostSummary; views: StatusPostView[] }> {
    const res = await fetch(`${BASE_URL}/status-posts/${encodeURIComponent(id)}`);
    return handleResponse(res, 'Failed to load status post', responseContracts.statusPostDetails);
  },

  async previewStatusAudience(filter: BroadcastAudienceFilter): Promise<{ count: number; contacts: EligibleBroadcastContact[] }> {
    const res = await fetch(`${BASE_URL}/status-posts/audience`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filter })
    });
    return handleResponse(res, 'Failed to preview status audience', responseContracts.statusAudience);
  },

  async createStatusPost(payload: {
    kind: StatusPostKind;
    text: string;
    mediaUrl?: string;
    backgroundColor?: string;
    font?: number;
    audienceFilter: BroadcastAudienceFilter;
    scheduledAt: number;
  }): Promise<{ post: StatusPostSummary }> {
    const res = await fetch(`${BASE_URL}/status-posts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    return handleResponse(res, 'Failed to create status post', responseContracts.statusPost);
  },

  async cancelStatusPost(id: string): Promise<{ post: StatusPostSummary }> {
    const res = await fetch(`${BASE_URL}/status-posts/${encodeURIComponent(id)}/cancel`, { method: 'POST' });
    return handleResponse(res, 'Failed to cancel status post', responseContracts.statusPost);
  },

  async rescheduleStatusPost(id: string, scheduledAt: number): Promise<{ post: StatusPostSummary }> {
    const res = await fetch(`${BASE_URL}/status-posts/${encodeURIComponent(id)}/reschedule`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scheduledAt })
    });
    return handleResponse(res, 'Failed to reschedule status post', responseContracts.statusPost);
  },

  async repostStatusPost(id: string): Promise<{ post: StatusPostSummary }> {
    const res = await fetch(`${BASE_URL}/status-posts/${encodeURIComponent(id)}/repost`, { method: 'POST' });
    return handleResponse(res, 'Failed to repost status post', responseContracts.statusPost);
  },

  async deleteStatusPost(id: string): Promise<{ post: StatusPostSummary }> {
    const res = await fetch(`${BASE_URL}/status-posts/${encodeURIComponent(id)}/delete`, { method: 'POST' });
    return handleResponse(res, 'Failed to delete status post', responseContracts.statusPost);
  },

  async listMetaTemplates(): Promise<{ templates: MetaTemplateSummary[]; sync: MetaTemplateSyncState | null }> {
    const res = await fetch(`${BASE_URL}/broadcasts/templates`);
    return handleResponse(res, 'Failed to load Meta templates', responseContracts.metaTemplates);
  },

  async syncMetaTemplates(): Promise<{ synced: number; complete: boolean; pages: number; templates: MetaTemplateSummary[]; sync: MetaTemplateSyncState | null }> {
    const res = await fetch(`${BASE_URL}/broadcasts/templates/sync`, { method: 'POST' });
    return handleResponse(res, 'Failed to sync Meta templates', responseContracts.metaTemplateSyncResult);
  },

  async exportFablePatch(params?: { name?: string; description?: string; tags?: string[] }): Promise<FablePatchDocumentDto> {
    const query = new URLSearchParams();
    if (params?.name?.trim()) query.set('name', params.name.trim());
    if (params?.description?.trim()) query.set('description', params.description.trim());
    if (params?.tags?.length) query.set('tags', params.tags.join(','));
    const qs = query.toString() ? `?${query.toString()}` : '';
    const res = await fetch(`${BASE_URL}/fable-patch/export${qs}`, { credentials: 'include', cache: 'no-store' });
    return handleResponse(
      res,
      'Failed to export Fable-Patch',
      (v): v is FablePatchDocumentDto => isRecordObj(v) && v.format === 'fable-patch' && v.schemaVersion === 1 && isRecordObj(v.config),
    );
  },

  async getFablePatchSchema(): Promise<FablePatchSchemaResponse> {
    const res = await fetch(`${BASE_URL}/fable-patch/schema`, { credentials: 'include', cache: 'no-store' });
    return handleResponse(
      res,
      'Failed to load Fable-Patch schema',
      (v): v is FablePatchSchemaResponse => isRecordObj(v) && typeof v.aiPromptTemplate === 'string' && isRecordObj(v.jsonSchema),
    );
  },

  async previewFablePatch(patch: unknown, mode: FablePatchMode): Promise<FablePatchPreviewResponse> {
    const res = await fetch(`${BASE_URL}/fable-patch/preview`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ patch, mode }),
    });
    return handleResponse(
      res,
      'Invalid Fable-Patch payload',
      (v): v is FablePatchPreviewResponse => isRecordObj(v) && typeof v.valid === 'boolean' && Array.isArray(v.diff),
    );
  },

  async applyFablePatch(patch: unknown, mode: FablePatchMode): Promise<FablePatchApplyResponse> {
    const res = await fetch(`${BASE_URL}/fable-patch/apply`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ patch, mode }),
    });
    return handleResponse(
      res,
      'Failed to apply Fable-Patch',
      (v): v is FablePatchApplyResponse => isRecordObj(v) && v.success === true && isRecordObj(v.persona),
    );
  },

  async listFablePatchSnapshots(): Promise<{ snapshots: FablePatchSnapshotSummary[] }> {
    const res = await fetch(`${BASE_URL}/fable-patch/snapshots`, { credentials: 'include', cache: 'no-store' });
    return handleResponse(
      res,
      'Failed to load Fable-Patch snapshots',
      (v): v is { snapshots: FablePatchSnapshotSummary[] } => isRecordObj(v) && Array.isArray(v.snapshots),
    );
  },

  async rollbackFablePatch(snapshotId?: string): Promise<{ success: boolean; restoredSnapshotId: string; persona: ModeratorPersona; policy: PolicyConfig }> {
    const res = await fetch(`${BASE_URL}/fable-patch/rollback`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(snapshotId ? { snapshotId } : {}),
    });
    return handleResponse(
      res,
      'Failed to rollback Fable-Patch',
      (v): v is { success: boolean; restoredSnapshotId: string; persona: ModeratorPersona; policy: PolicyConfig } =>
        isRecordObj(v) && v.success === true && isRecordObj(v.persona),
    );
  },

  async generateFablePatch(prompt: string, includeCurrentContext = true): Promise<FablePatchGenerateResponse> {
    const res = await fetch(`${BASE_URL}/fable-patch/generate`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt, includeCurrentContext }),
    });
    return handleResponse(
      res,
      'Failed to generate AI Fable-Patch',
      (v): v is FablePatchGenerateResponse => isRecordObj(v) && isRecordObj(v.patch) && isRecordObj(v.preview),
    );
  },

  async getProactiveOverview(): Promise<ProactiveOverviewResponse> {
    const res = await fetch(`${BASE_URL}/proactive/overview`, {
      credentials: 'include',
      cache: 'no-store',
    });
    return handleResponse(
      res,
      'Failed to load proactive overview',
      (v): v is ProactiveOverviewResponse => isRecordObj(v) && Array.isArray(v.opportunities) && isRecordObj(v.morningBrief),
    );
  },

  async triggerProactiveSweep(): Promise<ProactiveOverviewResponse> {
    const res = await fetch(`${BASE_URL}/proactive/sweep`, {
      method: 'POST',
      credentials: 'include',
    });
    const payload = await handleResponse(
      res,
      'Failed to run proactive sweep',
      (v): v is { overview: ProactiveOverviewResponse } =>
        isRecordObj(v) && isRecordObj(v.overview) && Array.isArray(v.overview.opportunities),
    );
    return payload.overview;
  },

  async actOnProactiveOpportunity(id: string, action: 'draft' | 'dismiss' | 'convert' | 'opt_out'): Promise<void> {
    const res = await fetch(`${BASE_URL}/proactive/opportunities/${encodeURIComponent(id)}/action`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action }),
    });
    if (!res.ok) throw new Error('Failed to update opportunity');
  },

  async setProactivePlaybookMode(kind: string, mode: 'shadow' | 'copilot' | 'autopilot', weeklyCap = 2): Promise<void> {
    const res = await fetch(`${BASE_URL}/proactive/playbooks/${encodeURIComponent(kind)}`, {
      method: 'PUT',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode, weeklyCap }),
    });
    if (!res.ok) throw new Error('Failed to update playbook mode');
  },

  async fulfillProactiveCommitment(id: string): Promise<void> {
    const res = await fetch(`${BASE_URL}/proactive/commitments/${encodeURIComponent(id)}/fulfill`, {
      method: 'POST',
      credentials: 'include',
    });
    if (!res.ok) throw new Error('Failed to fulfill commitment');
  },

  async resolveKnowledgeGap(id: string, decision: 'approve' | 'dismiss'): Promise<void> {
    const res = await fetch(`${BASE_URL}/proactive/knowledge-gaps/${encodeURIComponent(id)}/${decision}`, {
      method: 'POST',
      credentials: 'include',
    });
    if (!res.ok) throw new Error('Failed to resolve knowledge gap');
  },

  /** #904: read-only Meta Cloud billed analytics (pricing, templates, messaging). */
  async getMetaBilledAnalytics(options: { start?: string; end?: string; refresh?: boolean } = {}): Promise<MetaBilledAnalyticsResponse> {
    const params = new URLSearchParams();
    if (options.start) params.set('start', options.start);
    if (options.end) params.set('end', options.end);
    if (options.refresh) params.set('refresh', '1');
    const query = params.toString();
    const res = await fetch(`${BASE_URL}/meta/analytics/billed${query ? `?${query}` : ''}`, { cache: 'no-store' });
    return handleResponse(res, 'Failed to fetch Meta billed analytics', responseContracts.metaBilledAnalytics);
  },
};
