import { dirname, join } from 'node:path';
import type { AssignmentStore } from './assignment-store';
import { AssistantSettingsStore } from './assistant-settings-store';
import { SqliteStore } from './db';
import type { DraftOutcome } from './send-ledger';
import type { DraftDecisionRecord } from './draft-outcomes';
import { resolveDataDir } from './data-dir';
import type {
  AgentDraft,
  AgentMode,
  ChatListFilter,
  ChatListPage,
  ConversationLifecycleEvent,
  ConversationMetrics,
  DailyConversationActivity,
  ConversationStatus,
  GroupPolicy,
  ChatMessage,
  ConversationFold,
  ChatSummary,
  ContactDossier,
  ContactStage,
  SenderChatActivity,
  SenderNameEvidence,
  ClaimGateTrace,
  DecisionRuleTrace,
} from './types';
import type { AssignConversationResult, SetConversationStatusResult } from './db';
import type { ContactActivity } from './db-retrieval';
import { DATA_DIRECTORIES, DATA_FILES } from '../persistence/sqlite/data-files';
import type {
  MessageContextResult,
  MessageSearchFilters,
  MessageSearchPage,
} from './message-search';

export interface MemoryStoreOptions {
  dataDir?: string;
  maxHistoryPerChat?: number;
  dbPath?: string;
  brandId?: string;
}

/**
 * Messages, folds, chats, rule and claim traces, drafts and dossiers of the memory facade.
 * MemoryStore extends it with contact memory, enterprise memory and the remaining ledgers.
 */
export class MemoryStoreCore {
  private dataDir: string;
  protected sqlite: SqliteStore;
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
  /** #926: first-seen and last customer message times per one-to-one chat, a page at a time. */
  listContactActivity(afterChatId?: string, limit?: number): ContactActivity[] {
    return this.sqlite.listContactActivity(afterChatId, limit);
  }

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

  getDailyConversationActivity(range: { startMs: number; endMs: number }): DailyConversationActivity {
    return this.sqlite.getDailyConversationActivity(range);
  }

  /** #902: auto-assignment strategy settings, roster availability state, and blind pick-next queue. */
  getAssignmentStore(): AssignmentStore {
    return this.sqlite.getAssignmentStore();
  }

  getConversationSlaStore() {
    return this.sqlite.getConversationSlaStore();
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

  getSendLedger() {
    return this.sqlite.getSendLedger();
  }
}
