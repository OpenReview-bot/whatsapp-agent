import type { SqliteStore } from './db';
import type { InboundMessageOptions } from './inbound-job-ledger';
import type {
  EntityGraphStore,
  Bounded1HopContext,
  Bounded1HopOptions,
  PreResolvedContext,
} from './entity-graph';
import type { IntegrationDraftStore } from '../integrations/manifest-drafts';
import type { IntegrationLifecycleStore } from '../integrations/integration-lifecycle';
import {
  computePredictiveScore,
  type PredictiveChatScore,
  type PredictiveScoreStore,
} from '../sales/predictive-scorer';
import type {
  AUDNDecision,
  AUDNResolver,
  ConsolidateBatchResult,
  ConsolidateMemoryInput,
  EmbeddingProvider,
  EnterpriseMemoryEvent,
  EnterpriseMemoryRecord,
  EnterpriseMemoryStore,
  FederatedScopeTarget,
  FederatedSearchResult,
  GraphNeighborhood,
  HybridSearchResult,
  MemoryScope
} from './enterprise-memory';
import type { ChatMessage, ContactDossier } from './types';
import type { LiveShareSession } from './db';

export type { LiveShareSession } from './db';
export { createPointInTimeMemoryView } from './point-in-time-memory';

export type { MemoryStoreOptions } from './memory-core';
import { MemoryStoreCore } from './memory-core';

export class MemoryStore extends MemoryStoreCore {
  // --- Contact Memory & Preferences ---
  saveContactMemory(brandId: string, jid: string, content: string, createdAt?: number) {
    return this.sqlite.saveContactMemory(brandId, jid, content, createdAt);
  }

  getContactMemories(brandId: string, jid: string, asOfTimestamp?: number) {
    return this.sqlite.getContactMemories(brandId, jid, asOfTimestamp);
  }

  deleteContactMemory(brandId: string, jid: string, memoryId: string) {
    return this.sqlite.deleteContactMemory(brandId, jid, memoryId);
  }

  clearContactMemories(brandId: string, jid: string) {
    return this.sqlite.clearContactMemories(brandId, jid);
  }

  // --- Enterprise Agentic Memory (AUDN + Hybrid RRF + Graph) ---

  getEnterpriseMemoryStore(): EnterpriseMemoryStore {
    return this.sqlite.getEnterpriseMemoryStore();
  }

  getEntityGraphStore(): EntityGraphStore {
    return this.sqlite.getEntityGraphStore();
  }

  getPredictiveScoreStore(): PredictiveScoreStore {
    return this.sqlite.getPredictiveScoreStore();
  }

  /** #221 slice 2: imported integration manifest drafts. */
  getIntegrationDraftStore(): IntegrationDraftStore {
    return this.sqlite.getIntegrationDraftStore();
  }

  /** #223: approval, activation, revocation and rollback of exact integration revisions. */
  getIntegrationLifecycleStore(): IntegrationLifecycleStore {
    return this.sqlite.getIntegrationLifecycleStore();
  }

  recomputePredictiveScores(options: { brandId?: string; queueDrafts?: boolean; now?: number } = {}): PredictiveChatScore[] {
    const brandId = options.brandId ?? 'default';
    const now = options.now ?? Date.now();
    const chats = this.listChats().filter((c) => !c.isGroup);
    const pendingDraftChatIds = new Set(this.getPendingDrafts().map((d) => d.chatId));
    const store = this.getPredictiveScoreStore();
    const results: PredictiveChatScore[] = [];

    for (const chat of chats) {
      const messages = this.getMessages(chat.id, 15);
      const dossier = this.getDossier(chat.id);
      const score = computePredictiveScore({ brandId, chat, messages, dossier, now });
      store.upsert(score);
      results.push(score);

      if (
        options.queueDrafts &&
        score.suggestedFollowUp &&
        (score.classification === 'hot_lead' || score.classification === 'churn_risk') &&
        !pendingDraftChatIds.has(chat.id)
      ) {
        this.saveDraft({
          id: `predictive_${score.classification}_${chat.id}`,
          chatId: chat.id,
          incomingMessageId: messages.at(-1)?.id ?? `predictive_${now}`,
          incomingText: messages.at(-1)?.text ?? `[Predictive ${score.classification}]`,
          proposedReply: score.suggestedFollowUp,
          confidence: score.classification === 'hot_lead' ? score.buyProbability : score.churnRisk,
          reasoning: `Kumo Predictive Score (${score.factors.join(', ') || score.classification})`,
          createdAt: now,
          status: 'pending',
          intent: 'predictive_followup',
          gate: { action: 'draft', reason: 'predictive_score', features: { deterministic: true } }
        });
        pendingDraftChatIds.add(chat.id);
      }
    }

    return results;
  }

  getPreResolvedContext(brandId: string, chatId: string): PreResolvedContext | undefined {
    return this.sqlite.getEntityGraphStore().getPreResolvedContext(brandId, chatId);
  }

  getBounded1HopContext(chatId: string, options: Bounded1HopOptions = {}): Bounded1HopContext {
    return this.sqlite.getEntityGraphStore().getBounded1HopContext(
      chatId,
      {
        getMessages: (id, limit, asOf) => this.getMessages(id, limit, asOf),
        getContactMemories: (brand, jid, asOf) => this.getContactMemories(brand, jid, asOf),
        getDossier: (id, asOf) => this.getDossier(id, asOf)
      },
      options
    );
  }

  consolidateMemory(
    input: ConsolidateMemoryInput,
    options?: { resolver?: AUDNResolver; now?: number }
  ): Promise<AUDNDecision> {
    return this.sqlite.getEnterpriseMemoryStore().consolidateMemory(input, options);
  }

  consolidateMemoryBatch(
    inputs: ConsolidateMemoryInput[],
    options?: { resolver?: AUDNResolver; now?: number }
  ): Promise<ConsolidateBatchResult> {
    return this.sqlite.getEnterpriseMemoryStore().consolidateBatch(inputs, options);
  }

  getEnterpriseMemoryHistory(params: {
    brandId?: string;
    scope?: MemoryScope;
    scopeId: string;
    memoryId?: string;
    limit?: number;
  }): EnterpriseMemoryEvent[] {
    return this.sqlite.getEnterpriseMemoryStore().getMemoryHistory(params);
  }

  searchEnterpriseMemoryFederated(params: {
    brandId?: string;
    targets: FederatedScopeTarget[];
    query: string;
    limit?: number;
    embedder?: EmbeddingProvider;
    now?: number;
  }): Promise<FederatedSearchResult[]> {
    return this.sqlite.getEnterpriseMemoryStore().searchFederated(params);
  }

  recordProceduralMemory(input: {
    brandId?: string;
    scope?: MemoryScope;
    scopeId: string;
    agentId?: string;
    runId?: string;
    actorId?: string;
    title: string;
    steps: string[];
    outcome: string;
    sourceMessageId?: string;
    now?: number;
  }): Promise<AUDNDecision> {
    return this.sqlite.getEnterpriseMemoryStore().recordProceduralMemory(input);
  }

  searchEnterpriseMemory(params: {
    brandId?: string;
    scope?: MemoryScope;
    scopeId: string;
    query: string;
    limit?: number;
    embedder?: EmbeddingProvider;
    now?: number;
  }): Promise<HybridSearchResult[]> {
    return this.sqlite.getEnterpriseMemoryStore().search(params);
  }

  getEnterpriseMemories(params: {
    brandId?: string;
    scope?: MemoryScope;
    scopeId: string;
    limit?: number;
    now?: number;
  }): EnterpriseMemoryRecord[] {
    return this.sqlite.getEnterpriseMemoryStore().getMemories(params);
  }

  getMemoryGraphNeighbors(
    brandId: string,
    scopeId: string,
    query: string,
    depth = 2,
    limit = 30,
    asOf?: number,
    knownAt?: number
  ): GraphNeighborhood {
    return this.sqlite.getEnterpriseMemoryStore().getEntityNeighbors(brandId, scopeId, query, depth, limit, asOf, knownAt);
  }

  getAspectMemoryStore() {
    return this.sqlite.getAspectMemoryStore();
  }

  getExperienceLedger() {
    return this.sqlite.getExperienceLedger();
  }

  getMclBus() {
    return this.sqlite.getMclBus();
  }

  setChatStyle(chatId: string, style: string) {
    const existing = this.sqlite.getDossier(chatId);
    if (existing) {
      existing.preferredTone = style;
      this.sqlite.saveDossier(existing);
    } else {
      this.sqlite.saveDossier({
        chatId,
        name: chatId,
        preferredTone: style,
        stage: 'lead',
        facts: [],
        commitments: [],
        updatedAt: Date.now()
      });
    }
  }

  getChatStyle(chatId: string): string | undefined {
    return this.sqlite.getDossier(chatId)?.preferredTone;
  }

  // --- Learning States & Reflections ---

  saveLearningState(brandId: string, stateType: 'workbook' | 'notebook', content: string): void {
    this.sqlite.saveLearningState(brandId, stateType, content);
  }

  getLearningState(brandId: string, stateType: 'workbook' | 'notebook') {
    return this.sqlite.getLearningState(brandId, stateType);
  }

  saveReflectionRun(record: Parameters<SqliteStore['saveReflectionRun']>[0]): void {
    this.sqlite.saveReflectionRun(record);
  }

  getReflectionRuns(chatId?: string, limit = 20) {
    return this.sqlite.getReflectionRuns(chatId, limit);
  }

  getSqliteStore(): SqliteStore {
    return this.sqlite;
  }

  createOwnerAgenda(brand: string, isKnownContact: (chatId: string) => boolean,
    deps?: Parameters<SqliteStore['createOwnerAgenda']>[2]) {
    return this.sqlite.createOwnerAgenda(brand, isKnownContact, deps);
  }

  getOutboundBudgetStore() {
    return this.sqlite.getOutboundBudgetStore();
  }

  /** #497: durable native polls (definitions, secrets, votes). */
  getPollStore() {
    return this.sqlite.getPollStore();
  }

  /** #925: deduped per-person operator notice center. */
  getNoticeStore() {
    return this.sqlite.getNoticeStore();
  }

  getWebhookArchive() {
    return this.sqlite.getWebhookArchive();
  }

  getInboundJobLedger() {
    return this.sqlite.getInboundJobLedger();
  }

  /** #456: Jev fast-decision observations + lifecycle state. */
  getFastDecisionStore() {
    return this.sqlite.getFastDecisionStore();
  }

  /** #214: insert-only decision envelopes captured at decision time. */
  getDecisionEnvelopeStore() {
    return this.sqlite.getDecisionEnvelopeStore();
  }

  /** #215: durable usage ledger. */
  getUsageLedger() {
    return this.sqlite.getUsageLedger();
  }

  /** #215: durable budget policies and incidents. */
  getBudgetPolicyStore() {
    return this.sqlite.getBudgetPolicyStore();
  }

  getTransportHealthStore() {
    return this.sqlite.getTransportHealthStore();
  }

  /**
   * #451: truthful database probe for the health endpoints. `unavailable`
   * means the database did not answer the probe query; `config` means it
   * answered but carries no schema version this app recorded.
   */
  probeDatabase(): { ok: true; schemaVersions: { store: string; version: number }[] } | { ok: false; cause: 'unavailable' | 'config' } {
    try {
      const { schemaVersions } = this.sqlite.probeDatabase();
      if (schemaVersions.length === 0) return { ok: false, cause: 'config' };
      return { ok: true, schemaVersions };
    } catch {
      return { ok: false, cause: 'unavailable' };
    }
  }

  getBroadcastStore() {
    return this.sqlite.getBroadcastStore();
  }

  /** #499: durable WhatsApp Status posts. */
  getStatusStore() {
    return this.sqlite.getStatusStore();
  }

  getMetaTemplateStore() {
    return this.sqlite.getMetaTemplateStore();
  }

  getMetaFlowStore() {
    return this.sqlite.getMetaFlowStore();
  }

  getMetaAnalyticsCache() {
    return this.sqlite.getMetaAnalyticsCache();
  }

  getCrmStore() {
    return this.sqlite.getCrmStore();
  }

  getChatwootStore() {
    return this.sqlite.getChatwootStore();
  }

  getMcpConnectionStore() {
    return this.sqlite.getMcpConnectionStore();
  }

  getInboundWebhookStore() {
    return this.sqlite.getInboundWebhookStore();
  }

  getIdempotencyReceipts() {
    return this.sqlite.getIdempotencyReceipts();
  }

  /** #903: append-only unified audit diffs for settings and operator resources. */
  getSettingsAuditStore() {
    return this.sqlite.getSettingsAuditStore();
  }

  /** #500: durable inbound call log. */
  getCallLogStore() {
    return this.sqlite.getCallLogStore();
  }

  /** #905: operator internal notes on conversations (never injected into prompts or sends). */
  getConversationNotesStore() {
    return this.sqlite.getConversationNotesStore();
  }

  getContactAgreementsStore() {
    return this.sqlite.getContactAgreementsStore();
  }

  /** #961: durable group anti-forward owner-review flags. */
  getGroupAntiForwardStore() {
    return this.sqlite.getGroupAntiForwardStore();
  }

  /** #501: durable group metadata + invite lifecycle store. */
  getGroupStore() {
    return this.sqlite.getGroupStore();
  }

  /** #579: durable media descriptors for lazy retrieval by message reference. */
  getMediaDescriptorStore() {
    return this.sqlite.getMediaDescriptorStore();
  }

  getMediaCache() {
    return this.sqlite.getMediaCache();
  }

  getMediaDescriptor(chatId: string, messageId: string) {
    return this.sqlite.getMediaDescriptor(chatId, messageId);
  }

  /** #579/#495: a deleted message's media becomes unretrievable. */
  revokeMediaDescriptor(chatId: string, messageId: string) {
    this.sqlite.revokeMediaDescriptor(chatId, messageId);
  }

  /** #493: durable onWhatsApp verification cache. */
  getWhatsAppVerificationStore() {
    return this.sqlite.getWhatsAppVerificationStore();
  }

  /** #493: whether this chat ever produced a stored inbound message. */
  hasInboundMessage(chatId: string): boolean {
    return this.sqlite.hasInboundMessage(chatId);
  }

  /**
   * #500: persists a call timeline entry. Unlike addMessage this skips entity
   * pre-resolution (a call marker is not customer text to mine) and tracks the
   * conversation lifecycle, so a missed call reopens a resolved thread.
   */
  addCallTimelineMessage(msg: ChatMessage): ChatMessage {
    this.sqlite.saveMessage(msg, true);
    return this.sqlite.getMessage(msg.chatId, msg.id) ?? msg;
  }

  updateCallTimelineText(chatId: string, messageId: string, text: string): boolean {
    return this.sqlite.updateCallMessageText(chatId, messageId, text);
  }

  queryReadOnly(sql: string, maxRows?: number) {
    return this.sqlite.queryReadOnly(sql, maxRows);
  }

  validateReadOnlyQuery(sql: string) {
    return this.sqlite.validateReadOnlyQuery(sql);
  }

  saveInboundMessageWithJob(msg: ChatMessage, options: InboundMessageOptions) {
    return this.sqlite.saveInboundMessageWithJob(msg, options);
  }

  /** #580: side-effect-free historical ingest (history sync / older fetch). */
  ingestHistoricalMessage(
    msg: ChatMessage,
    source: 'history' | 'fetch',
    options: { nameHint?: string; now?: number } = {}
  ) {
    return this.sqlite.ingestHistoricalMessage(msg, source, options);
  }

  getHistoryCoverage(chatId: string) {
    return this.sqlite.getHistoryCoverage(chatId);
  }

  getHistoryCoverageRollup(limit?: number) {
    return this.sqlite.getHistoryCoverageRollup(limit);
  }

  getOldestMessage(chatId: string) {
    return this.sqlite.getOldestMessage(chatId);
  }

  beginHistoryBackfill(chatId: string, now?: number) {
    return this.sqlite.beginHistoryBackfill(chatId, now);
  }

  recordHistoryBackfillBatch(chatId: string, batch: { received: number; exhausted: boolean; now?: number }) {
    return this.sqlite.recordHistoryBackfillBatch(chatId, batch);
  }

  interruptHistoryBackfill(chatId: string, reason: string, now?: number) {
    return this.sqlite.interruptHistoryBackfill(chatId, reason, now);
  }

  /** #504: fold a live-location update into the sender's anchor pin. */
  applyLiveLocationUpdate(msg: ChatMessage) {
    return this.sqlite.applyLiveLocationUpdate(msg);
  }

  // --- Owner live-share sessions (#504 remainder) --------------------------

  createLiveShareSession(session: LiveShareSession) {
    return this.sqlite.createLiveShareSession(session);
  }

  updateLiveShareSession(session: LiveShareSession) {
    return this.sqlite.updateLiveShareSession(session);
  }

  getLiveShareSession(id: string) {
    return this.sqlite.getLiveShareSession(id);
  }

  getActiveLiveShareSession(chatId: string) {
    return this.sqlite.getActiveLiveShareSession(chatId);
  }

  listActiveLiveShareSessions(limit?: number) {
    return this.sqlite.listActiveLiveShareSessions(limit);
  }

  deleteChat(chatId: string): boolean {
    return this.sqlite.deleteChat(chatId);
  }

  /** Fold a chat known only by its WhatsApp LID into the chat under the contact's number. */
  mergeChat(fromId: string, toId: string): boolean {
    return this.sqlite.mergeChat(fromId, toId);
  }

  /** Merge one contact identity into another with a pre-merged dossier (#414). */
  mergeContact(fromId: string, toId: string, mergedDossier: ContactDossier) {
    return this.sqlite.mergeContact(fromId, toId, mergedDossier);
  }

  countChatRecords(chatId: string) {
    return this.sqlite.countChatRecords(chatId);
  }

  clearChatMessages(chatId: string): boolean {
    return this.sqlite.clearChatMessages(chatId);
  }

  clearAllChats() {
    return this.sqlite.clearAllChats();
  }

  clearAllDrafts() {
    return this.sqlite.clearAllDrafts();
  }

  clearAllMemories() {
    return this.sqlite.clearAllMemories();
  }

  clearAllLearning() {
    return this.sqlite.clearAllLearning();
  }

  getStorageStats() {
    return this.sqlite.getStorageStats();
  }

  /** WA-011: real write-commit probe for doctor diagnostics. */
  verifyWriteCommit(): boolean {
    return this.sqlite.verifyWriteCommit();
  }

  checkpointAndVacuum() {
    this.sqlite.checkpointAndVacuum();
  }

  /** #452: per-table byte sizes with row counts and freelist share. */
  getTableSizeBreakdown() {
    return this.sqlite.getTableSizeBreakdown();
  }

  /** #452: one batched retention sweep over the operational ledgers. */
  runRetentionSweep(
    policy: Parameters<SqliteStore['runRetentionSweep']>[0],
    options?: Parameters<SqliteStore['runRetentionSweep']>[1],
  ) {
    return this.sqlite.runRetentionSweep(policy, options);
  }

  resetAll() {
    return this.sqlite.resetAll();
  }

  close() {
    this.sqlite.close();
  }
}
