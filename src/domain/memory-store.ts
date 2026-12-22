import { dirname, join } from 'node:path';
import { AssistantSettingsStore } from './assistant-settings-store';
import { SqliteStore } from './db';
import type { InboundMessageOptions } from './inbound-job-ledger';
import type { DraftOutcome } from './send-ledger';
import type { DraftDecisionRecord } from './draft-outcomes';
import { resolveDataDir } from './data-dir';
import type { EntityGraphStore, Bounded1HopContext, Bounded1HopOptions, PreResolvedContext } from './entity-graph';
import type { IntegrationDraftStore } from '../integrations/manifest-drafts';
import type { IntegrationLifecycleStore } from '../integrations/integration-lifecycle';
import { computePredictiveScore, type PredictiveChatScore, type PredictiveScoreStore } from '../sales/predictive-scorer';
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
import type {
  AgentDraft,
  AgentMode,
  ChatListFilter,
  ChatListPage,
  ConversationLifecycleEvent,
  ConversationMetrics,
  ConversationStatus,
  GroupPolicy,
  ChatMessage,
  ConversationFold,
  ChatSummary,
  ContactDossier,
  ContactStage,
  SenderChatActivity,
  SenderNameEvidence
, ClaimGateTrace, DecisionRuleTrace } from './types';
import type { AssignConversationResult, LiveShareSession, SetConversationStatusResult } from './db';

export type { LiveShareSession } from './db';
import { DATA_DIRECTORIES, DATA_FILES } from '../persistence/sqlite/data-files';
import type { MessageContextResult, MessageSearchFilters, MessageSearchPage } from './message-search';

export interface MemoryStoreOptions {
  dataDir?: string;
  maxHistoryPerChat?: number;
  dbPath?: string;
  brandId?: string;
}

export class MemoryStore {
  private dataDir: string;
  private sqlite: SqliteStore;
  private assistantSettings: AssistantSettingsStore;

  constructor(options: MemoryStoreOptions = {}) {
    this.dataDir = resolveDataDir(options.dataDir);

    const dbPath = options.dbPath ?? (
      this.dataDir === ':memory:'
        ? ':memory:'
        : join(this.dataDir, DATA_FILES.main.file)
    );

    this.assistantSettings = new AssistantSettingsStore(dbPath === ':memory:' ? undefined : join(dirname(dbPath),DATA_DIRECTORIES.assistantConfig.dir));
    this.sqlite = new SqliteStore({
      dbPath,
      brandId: options.brandId,
      legacyDataDir: this.dataDir !== ':memory:' ? this.dataDir : undefined
    });
  }

  addMessage(msg: ChatMessage): ChatMessage {
    this.sqlite.saveMessage(msg);
    try {
      const existingDossier = this.sqlite.getDossier(msg.chatId);
      this.sqlite.getEntityGraphStore().preResolveAtIngest({
        brandId: 'default',
        chatId: msg.chatId,
        senderName: msg.senderName,
        text: msg.text,
        timestamp: msg.timestamp,
        hotFacts: existingDossier?.facts
      });
    } catch {
      // Best-effort pre-resolution at ingest; never block message persistence
    }
    return this.sqlite.getMessage(msg.chatId, msg.id) ?? msg;
  }

  updateMessageStatus(chatId: string, messageId: string, status: NonNullable<ChatMessage['status']>): ChatMessage['status'] | undefined {
    return this.sqlite.updateMessageStatus(chatId, messageId, status);
  }

  /** #495: apply a sender edit (corrected text + audit); unknown ids buffer. */
  applyMessageEdit(chatId: string, messageId: string, input: { text: string; editedAt: number; actor?: string; fromMe?: boolean }) {
    return this.sqlite.applyMessageEdit(chatId, messageId, input);
  }

  /** #495: apply a sender delete (tombstone + audit); unknown ids buffer. */
  applyMessageDelete(chatId: string, messageId: string, input: { deletedAt: number; actor?: string; fromMe?: boolean }) {
    return this.sqlite.applyMessageDelete(chatId, messageId, input);
  }

  getMessageEditHistory(chatId: string, messageId: string) {
    return this.sqlite.getMessageEditHistory(chatId, messageId);
  }

  /** #495: expire pending drafts answering (or quoting) a corrected message. */
  expireDraftsForAnsweredMessage(chatId: string, messageId: string): string[] {
    return this.sqlite.expireDraftsForAnsweredMessage(chatId, messageId);
  }

  addReaction(chatId: string, messageId: string, emoji: string) {
    this.sqlite.addReaction(chatId, messageId, emoji);
  }

  getMessages(chatId: string, limit = 20, asOfTimestamp?: number): ChatMessage[] {
    return this.sqlite.getMessages(chatId, limit, asOfTimestamp);
  }

  getMessage(chatId: string, messageId: string): ChatMessage | undefined {
    return this.sqlite.getMessage(chatId, messageId);
  }

  /** #578: cross-chat message search with filters and keyset cursors. Read-only. */
  searchMessages(filters: MessageSearchFilters = {}): MessageSearchPage {
    return this.sqlite.searchMessages(filters);
  }

  /** #578: message-anchored context window by message id. Read-only. */
  getMessageContext(
    messageId: string,
    options: { chatId?: string; before?: number; after?: number } = {},
  ): MessageContextResult {
    return this.sqlite.getMessageContext(messageId, options);
  }

  /** #578: rebuilds the message search index from stored messages. */
  rebuildMessageSearchIndex(): number {
    return this.sqlite.rebuildMessageSearchIndex();
  }

  // --- Sender-indexed retrieval (#582) ---
  listSenderChatActivity(senders: readonly string[]): SenderChatActivity[] {
    return this.sqlite.listSenderChatActivity(senders);
  }

  getLatestMessageForContact(
    senders: readonly string[],
    directChatIds: readonly string[],
  ): ChatMessage | undefined {
    return this.sqlite.getLatestMessageForContact(senders, directChatIds);
  }

  listSenderNames(limit = 2000): SenderNameEvidence[] {
    return this.sqlite.listSenderNames(limit);
  }

  saveFold(fold: ConversationFold): void {
    this.sqlite.getFoldRepository().saveFold(fold);
  }

  getFold(id: string): ConversationFold | undefined {
    return this.sqlite.getFoldRepository().getFold(id);
  }

  getFolds(chatId: string, tier?: 1 | 2 | 3, limit = 500, asOfTimestamp?: number): ConversationFold[] {
    return this.sqlite.getFoldRepository().getFolds(chatId, tier, limit, asOfTimestamp);
  }

  getPendingTier1Folds(chatId: string, limit = 5): ConversationFold[] {
    return this.sqlite.getFoldRepository().getPendingTier1Folds(chatId, limit);
  }

  getPendingTier2Folds(chatId: string, limit = 5): ConversationFold[] {
    return this.sqlite.getFoldRepository().getPendingTier2Folds(chatId, limit);
  }

  getRecentFolds(chatId: string, tier: 1 | 2 | 3, limit = 20, asOfTimestamp?: number): ConversationFold[] {
    return this.sqlite.getFoldRepository().getRecentFolds(chatId, tier, limit, asOfTimestamp);
  }

  getFoldMessages(id: string): ChatMessage[] {
    return this.sqlite.getFoldRepository().getFoldMessages(id);
  }

  getMessageWindow(chatId: string, messageId: string, radius = 2): ChatMessage[] {
    return this.sqlite.getFoldRepository().getMessageWindow(chatId, messageId, radius);
  }

  getUnfoldedMessages(chatId: string, keepRecentCount = 10): ChatMessage[] {
    return this.sqlite.getFoldRepository().getUnfoldedMessages(chatId, keepRecentCount);
  }

  searchMemory(chatId: string, query: string, limit = 25) {
    return this.sqlite.getFoldRepository().searchMemory(chatId, query, limit);
  }

  saveChat(chat: ChatSummary): void {
    this.sqlite.saveChat(chat);
  }

  listChats(filter: ChatListFilter = {}): ChatSummary[] {
    return this.sqlite.listChats(filter);
  }

  /** #585: one page of chat-list discovery (query, keyset cursor, sort). */
  listChatsPage(filter: ChatListFilter = {}): ChatListPage {
    return this.sqlite.listChatsPage(filter);
  }

  // --- Conversation lifecycle (#419) ---

  setConversationStatus(chatId: string, status: ConversationStatus, actor: ConversationLifecycleEvent['actor'] = 'owner', now = Date.now()): SetConversationStatusResult {
    return this.sqlite.setConversationStatus(chatId, status, actor, now);
  }

  assignConversation(chatId: string, assignee: string | null, actor: ConversationLifecycleEvent['actor'] = 'owner', now = Date.now()): AssignConversationResult {
    return this.sqlite.assignConversation(chatId, assignee, actor, now);
  }

  recordFirstResponse(chatId: string, timestamp: number, kind: 'human' | 'agent'): { firstResponse: boolean; firstHumanResponse: boolean } {
    return this.sqlite.recordFirstResponse(chatId, timestamp, kind);
  }

  listLifecycleEvents(chatId: string, limit = 50): ConversationLifecycleEvent[] {
    return this.sqlite.listLifecycleEvents(chatId, limit);
  }

  getConversationMetrics(): ConversationMetrics {
    return this.sqlite.getConversationMetrics();
  }

  loadAssistantSettings(scope: string): unknown { return this.assistantSettings.load(scope); }
  saveAssistantSettings(scope: string, settings: unknown): void { this.assistantSettings.save(scope,settings); }

  getDataDir(): string {
    return this.dataDir;
  }

  getChat(chatId: string): ChatSummary | undefined {
    return this.sqlite.getChat(chatId);
  }

  setGroupPolicy(chatId: string, policy: GroupPolicy) {
    this.sqlite.setGroupPolicy(chatId, policy);
  }

  setChatMode(chatId: string, mode: AgentMode) {
    this.sqlite.setChatMode(chatId, mode);
  }

  markChatRead(chatId: string) {
    this.sqlite.markChatRead(chatId);
  }

  saveRuleTrace(record: { chatId: string; inboundMessageId: string; trace: DecisionRuleTrace; createdAt: number }) {
    this.sqlite.saveRuleTrace(record);
  }

  getRuleTraces(chatId: string, limit?: number): Map<string, DecisionRuleTrace> {
    return this.sqlite.getRuleTraces(chatId, limit);
  }

  saveClaimGateTrace(record: { chatId: string; inboundMessageId: string; trace: ClaimGateTrace; createdAt: number }) {
    this.sqlite.saveClaimGateTrace(record);
  }

  getClaimGateTraces(chatId: string, limit?: number): Map<string, ClaimGateTrace> {
    return this.sqlite.getClaimGateTraces(chatId, limit);
  }

  /** #320 backfill source: drafts still carrying a claim-gate record. */
  listClaimGateDrafts(chatId?: string) {
    return this.sqlite.listClaimGateDrafts(chatId);
  }

  recordClaimBackfillRun(record: Parameters<SqliteStore['recordClaimBackfillRun']>[0]) {
    this.sqlite.recordClaimBackfillRun(record);
  }

  getLatestClaimBackfillRun() {
    return this.sqlite.getLatestClaimBackfillRun();
  }

  listClaimBackfillRuns(limit?: number) {
    return this.sqlite.listClaimBackfillRuns(limit);
  }

  getRuleWindows(chatId: string): Map<string, { turnsRemaining: number; continuousTurns: number; lastFiredAt: number }> {
    return this.sqlite.getRuleWindows(chatId);
  }

  saveRuleWindows(
    chatId: string,
    windows: ReadonlyArray<{ ruleId: string; turnsRemaining: number; continuousTurns: number }>,
    now: number
  ) {
    this.sqlite.saveRuleWindows(chatId, windows, now);
  }

  saveDraft(draft: AgentDraft) {
    this.sqlite.saveDraft(draft);
  }

  getDraft(id: string): AgentDraft | undefined {
    return this.sqlite.getDraft(id);
  }

  getDraftOutcome(id: string): DraftOutcome {
    return this.getSendLedger().draftOutcome(id);
  }

  getPendingDrafts(chatId?: string): AgentDraft[] {
    return this.sqlite.getPendingDrafts(chatId);
  }

  updateDraftStatus(
    id: string,
    status: AgentDraft['status'],
    newReply?: string
  ): AgentDraft | undefined {
    return this.sqlite.updateDraftStatus(id, status, newReply);
  }

  /** #415: expire due held drafts; idempotent, returns ids expired by this call. */
  expirePendingDrafts(now: number = Date.now()): string[] {
    return this.sqlite.expirePendingDrafts(now);
  }

  setDraftHold(id: string, hold: AgentDraft['hold'], expiresAt?: number): AgentDraft | undefined {
    return this.sqlite.setDraftHold(id, hold, expiresAt);
  }

  expireHeldDraftsForChat(chatId: string, exceptId?: string, createdThrough?: number): string[] {
    return this.sqlite.expireHeldDraftsForChat(chatId, exceptId, createdThrough);
  }

  // --- Draft outcomes (#297) ---

  getDraftOutcomeStore() {
    return this.sqlite.getDraftOutcomeStore();
  }

  /** Records an autopilot auto-send decision (no draft is created for it). */
  recordDraftDecisionOutcome(record: DraftDecisionRecord): boolean {
    return this.sqlite.getDraftOutcomeStore().recordDecision(record);
  }

  getDraftCalibration(options: { brandId?: string; intent?: string; since?: number; until?: number; threshold?: number; now?: number } = {}) {
    return this.sqlite.getDraftOutcomeStore().calibration(options);
  }

  /** #297: shadow-calibrated threshold evaluation. Read-only; the calibrated gate applies it raise-only to owner-enabled intents. */
  getDraftShadowCalibration(options: { brandId?: string; intent?: string; since?: number; until?: number; targetErrorRate?: number; currentThreshold?: number; now?: number } = {}) {
    return this.sqlite.getDraftOutcomeStore().shadowCalibration(options);
  }

  getDraftOutcomeSummary(brandId?: string) {
    return this.sqlite.getDraftOutcomeStore().summary(brandId);
  }

  sweepDraftCustomerOutcomes(now: number = Date.now()) {
    return this.sqlite.getDraftOutcomeStore().sweepCustomerOutcomes(now);
  }

  // --- Entity Cognition & Dossier API ---
  getDossier(chatId: string, asOfTimestamp?: number): ContactDossier | undefined {
    return this.sqlite.getDossier(chatId, asOfTimestamp);
  }

  listDossiers(limit = 500, offset = 0): ContactDossier[] {
    return this.sqlite.listDossiers(limit, offset);
  }

  /** Every dossier, paged past the per-page cap (dedupe/backfill scans). */
  listAllDossiers(): ContactDossier[] {
    const all: ContactDossier[] = [];
    for (let offset = 0; ; offset += 500) {
      const page = this.sqlite.listDossiers(500, offset);
      all.push(...page);
      if (page.length < 500) return all;
    }
  }

  saveDossier(dossier: ContactDossier) {
    this.sqlite.saveDossier(dossier);
  }

  addFactToDossier(chatId: string, fact: string) {
    this.sqlite.addFactToDossier(chatId, fact);
  }

  addCommitmentToDossier(chatId: string, commitment: string) {
    this.sqlite.addCommitmentToDossier(chatId, commitment);
  }

  updateDossierExtracts(chatId: string, updates: {
    facts?: string[]; commitments?: string[]; stage?: ContactStage; sourceMessageIds?: string[];
  }) {
    this.sqlite.updateDossierExtracts(chatId, updates);
  }

  /** #625: apply a message edit/delete to dossier provenance (stale/retract/survive). */
  applyDossierCorrection(chatId: string, messageId: string, kind: 'edit' | 'delete', now = Date.now()) {
    return this.sqlite.applyDossierCorrection(chatId, messageId, kind, now);
  }

  /** #625: resolve stale dossier records against a fresh extraction. */
  resolveDossierReextraction(chatId: string, input: {
    facts: Array<{ text: string; sourceMessageIds?: string[] }>;
    commitments: Array<{ text: string; sourceMessageIds?: string[] }>;
    triggerMessageIds?: string[]; now?: number;
  }) {
    return this.sqlite.resolveDossierReextraction(chatId, input);
  }

  getDossierFactAudit(chatId: string, limit = 200) {
    return this.sqlite.getDossierFactAudit(chatId, limit);
  }

  recordDossierReextractionFailure(chatId: string, detail: { attempts: number; triggerMessageIds: string[] }, now = Date.now()) {
    this.sqlite.recordDossierReextractionFailure(chatId, detail, now);
  }

  /** #625: retract enterprise memories/relationships sourced from a corrected message. */
  retractEnterpriseMemoriesBySource(chatId: string, sourceMessageId: string, reason: string, now = Date.now()) {
    return this.sqlite.getEnterpriseMemoryStore().retractBySourceMessage({
      brandId: 'default', scope: 'contact', scopeId: chatId, sourceMessageId, reason, now,
    });
  }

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

  getSendLedger() {
    return this.sqlite.getSendLedger();
  }

  getOutboundBudgetStore() {
    return this.sqlite.getOutboundBudgetStore();
  }

  /** #497: durable native polls (definitions, secrets, votes). */
  getPollStore() {
    return this.sqlite.getPollStore();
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

  getCrmStore() {
    return this.sqlite.getCrmStore();
  }

  getChatwootStore() {
    return this.sqlite.getChatwootStore();
  }

  getIdempotencyReceipts() {
    return this.sqlite.getIdempotencyReceipts();
  }

  /** #500: durable inbound call log. */
  getCallLogStore() {
    return this.sqlite.getCallLogStore();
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

/**
 * Kumo-inspired Point-in-Time Memory View.
 * Enforces strict temporal isolation so replay/simulation never sees messages,
 * folds, dossiers, contact memories, or graph versions recorded after `asOfTimestamp`.
 */
export function createPointInTimeMemoryView(memory: MemoryStore, asOfTimestamp: number): MemoryStore {
  if (!Number.isFinite(asOfTimestamp)) {
    throw new Error('Invalid point-in-time cutoff timestamp');
  }
  return new Proxy(memory, {
    get(target, prop, receiver) {
      switch (prop) {
        case 'getMessages':
          return (chatId: string, limit = 20) => target.getMessages(chatId, limit, asOfTimestamp);
        case 'getFolds':
          return (chatId: string, tier?: 1 | 2 | 3, limit = 500) =>
            target.getFolds(chatId, tier, limit, asOfTimestamp);
        case 'getRecentFolds':
          return (chatId: string, tier: 1 | 2 | 3, limit = 20) =>
            target.getRecentFolds(chatId, tier, limit, asOfTimestamp);
        case 'getDossier':
          return (chatId: string) => target.getDossier(chatId, asOfTimestamp);
        case 'getContactMemories':
          return (brandId: string, jid: string) => target.getContactMemories(brandId, jid, asOfTimestamp);
        case 'getMemoryGraphNeighbors':
          return (brandId: string, scopeId: string, query: string, depth = 2, limit = 30, asOf?: number, knownAt?: number) => {
            if (asOf !== undefined && !Number.isFinite(asOf)) {
              throw new Error('Invalid asOf timestamp');
            }
            if (knownAt !== undefined && !Number.isFinite(knownAt)) {
              throw new Error('Invalid knownAt timestamp');
            }
            const effectiveAsOf = asOf !== undefined ? Math.min(asOf, asOfTimestamp) : asOfTimestamp;
            const effectiveKnownAt = knownAt !== undefined ? Math.min(knownAt, asOfTimestamp) : asOfTimestamp;
            return target.getMemoryGraphNeighbors(brandId, scopeId, query, depth, limit, effectiveAsOf, effectiveKnownAt);
          };
        default: {
          const value = Reflect.get(target, prop, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        }
      }
    }
  });
}
