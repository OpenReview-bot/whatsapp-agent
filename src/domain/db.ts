import { OwnerAgenda } from '../agenda/owner-agenda';
import { isInteractiveSelection } from './interactive-message';
import { readSchemaVersions, type SchemaVersion } from '../persistence/sqlite/migrations';
import type { TransportHealthStore } from '../transport/transport-health-store';
import type { SendLedger } from './send-ledger';
import type { OutboundBudgetStore } from './outbound-budget';
import type { FastDecisionStore } from '../ai/fast-decision/observation-store';
import type { DecisionEnvelopeStore } from '../ai/decision-envelope';
import type { AiUsageLedger } from '../ai/usage-ledger';
import type { BudgetPolicyStore } from '../ai/budget-policy-store';
import type { WebhookArchiveStore } from './webhook-archive';
import type { FoldRepository } from './fold-repository';
import type { EntityGraphStore } from './entity-graph';
import type { PredictiveScoreStore } from '../sales/predictive-scorer';
import type { IntegrationDraftStore } from '../integrations/manifest-drafts';
import type { IntegrationLifecycleStore } from '../integrations/integration-lifecycle';
import type { EnterpriseMemoryStore } from './enterprise-memory';
import type { AspectMemoryStore } from './aspect-memory';
import type { ExperienceEvolutionLedger } from './experience-ledger';
import type { MetadataChangeLogBus } from '../agent/mcl-pipeline';
import {
  type InboundJobLedger,
  type InboundJob,
  type InboundMessageOptions,
} from './inbound-job-ledger';
import type { BroadcastStore } from './broadcast-store';
import type { StatusStore } from './status-store';
import type { MetaTemplateStore } from './meta-template-lifecycle';
import type { MetaFlowStore } from './meta-flow-store';
import type { MetaAnalyticsCache } from './meta-analytics-cache';
import type { CrmStore } from '../crm/crm-store';
import type { ChatwootStore } from '../integrations/chatwoot/chatwoot-store';
import type { McpConnectionStore } from '../mcp/mcp-connection-store';
import type { InboundWebhookStore } from '../webhooks/inbound-webhook-store';
import type { IdempotencyReceiptStore } from './idempotency-receipts';
import type { SettingsAuditStore } from '../observability/settings-audit-store';
import type { CallLogStore } from './call-log-store';
import type { ContactAgreementsStore } from './contact-agreements-store';
import type { ConversationNotesStore } from './conversation-notes-store';
import type { GroupAntiForwardStore } from './group-anti-forward-store';
import type { GroupStore } from './group-store';
import type { WhatsAppVerificationStore } from './whatsapp-verification-store';
import type { PollStore } from './poll-store';
import type { NoticeStore } from '../observability/notices';
import type { StoreMaintenance } from './store-maintenance';
export { ConversationWorkPendingError } from './store-maintenance';
import { type ChatRecordCounts, type ContactMergeMoveCounts } from './chat-merge-store';
export type { ChatRecordCounts, ContactMergeMoveCounts } from './chat-merge-store';
import type { LearningStateStore } from './learning-state-store';
import type {
  ChatMessage,
  ContactDossier,
  HistoryCoverage,
} from './types';
import type { ResolvedRetentionPolicy } from '../persistence/retention-policy';
import type {
  RetentionSweepOptions,
  RetentionSweepReport,
  StorageSizes,
} from '../persistence/retention-sweep';

export {
  DELETED_MESSAGE_PREVIEW,
  normalizeDossierFactText,
  decodeClaimGate,
  decodeClaimBackfillRun,
  decodeRuleTrace,
} from './db-decoders';
export type { LiveShareSession } from './live-share-store';
export type {
  SetConversationStatusResult,
  AssignConversationResult,
  MessageEditRecord,
  MessageCorrectionResult,
  DossierRecordKind,
  DossierCorrectionOutcome,
  DossierReextractionOutcome,
  DossierFactAuditEntry,
  DossierExtractInput,
} from './db-decoders';

export type { SqliteStoreOptions } from './db-core';
import { SqliteStoreRetrieval } from './db-retrieval';

export class SqliteStore extends SqliteStoreRetrieval {
  // --- Learning States & Reflections ---

  saveLearningState(brandId: string, stateType: 'workbook' | 'notebook', content: string): void {
    return this.learningStates.saveLearningState(brandId, stateType, content);
  }

  getLearningState(brandId: string, stateType: 'workbook' | 'notebook'): { content: string; version: number; updatedAt: number } | undefined {
    return this.learningStates.getLearningState(brandId, stateType);
  }

  saveReflectionRun(record: {
    id?: string;
    brandId?: string;
    chatId: string;
    triggerReason: string;
    inputMessageCount: number;
    selfCorrectionsCount?: number;
    rulesAdded?: number;
    factsAdded?: number;
    summary?: string;
  }): void {
    return this.learningStates.saveReflectionRun(record);
  }

  getReflectionRuns(chatId?: string, limit = 20): ReturnType<LearningStateStore['getReflectionRuns']> {
    return this.learningStates.getReflectionRuns(chatId, limit);
  }

  getFoldRepository(): FoldRepository {
    return this.foldRepository;
  }

  getEnterpriseMemoryStore(): EnterpriseMemoryStore {
    return this.enterpriseMemory;
  }

  getEntityGraphStore(): EntityGraphStore {
    return this.entityGraph;
  }

  getPredictiveScoreStore(): PredictiveScoreStore {
    return this.predictiveScores;
  }

  /** #221 slice 2: imported integration manifest drafts. */
  getIntegrationDraftStore(): IntegrationDraftStore {
    return this.integrationDrafts;
  }

  /** #223: approval, activation, revocation and rollback of exact integration revisions. */
  getIntegrationLifecycleStore(): IntegrationLifecycleStore {
    return this.integrationLifecycle;
  }

  getMclBus(): MetadataChangeLogBus {
    return this.mclBus;
  }

  getAspectMemoryStore(): AspectMemoryStore {
    return this.aspectMemory;
  }

  getExperienceLedger(): ExperienceEvolutionLedger {
    return this.experienceLedger;
  }

  createOwnerAgenda(brand: string, isKnownContact: (chatId: string) => boolean,
    deps?: ConstructorParameters<typeof OwnerAgenda>[4]): OwnerAgenda {
    return new OwnerAgenda(this.db, brand, isKnownContact, Date.now, deps);
  }

  getSendLedger(): SendLedger {
    return this.sendLedger;
  }

  getOutboundBudgetStore(): OutboundBudgetStore {
    return this.outboundBudgetStore;
  }

  getWebhookArchive(): WebhookArchiveStore {
    return this.webhookArchive;
  }

  getInboundJobLedger(): InboundJobLedger {
    return this.inboundJobLedger;
  }

  getTransportHealthStore(): TransportHealthStore {
    return this.transportHealth;
  }

  /**
   * #451: a real liveness probe — an actual round-trip query plus the
   * recorded schema versions. Throws when the database cannot answer; the
   * caller classifies the failure. A database that answers but records no
   * schema version was never migrated by this app.
   */
  probeDatabase(): { schemaVersions: SchemaVersion[] } {
    this.db.query('SELECT 1').get();
    return { schemaVersions: readSchemaVersions(this.db) };
  }

  getBroadcastStore(): BroadcastStore {
    return this.broadcastStore;
  }

  /** #499: durable WhatsApp Status posts. */
  getStatusStore(): StatusStore {
    return this.statusStore;
  }

  getMetaTemplateStore(): MetaTemplateStore {
    return this.metaTemplateStore;
  }

  getMetaFlowStore(): MetaFlowStore {
    return this.metaFlowStore;
  }

  getMetaAnalyticsCache(): MetaAnalyticsCache {
    return this.metaAnalyticsCache;
  }

  getCrmStore(): CrmStore {
    return this.crmStore;
  }

  /** #504: Chatwoot bridge state on the shared connection (durable-sink atomicity). */
  getChatwootStore(): ChatwootStore {
    return this.chatwootStore;
  }

  /** Persistent owner-managed external MCP connections, sealed secrets, and chat tool overrides. */
  getMcpConnectionStore(): McpConnectionStore {
    return this.mcpConnectionStore;
  }

  /** Persistent inbound commerce webhook endpoints and anti-ban outbound trigger queue. */
  getInboundWebhookStore(): InboundWebhookStore {
    return this.inboundWebhookStore;
  }

  /** #456: Jev fast-decision observations + lifecycle state. */
  getFastDecisionStore(): FastDecisionStore {
    return this.fastDecisionStore;
  }

  /** #214: insert-only decision envelopes captured at decision time. */
  getDecisionEnvelopeStore(): DecisionEnvelopeStore {
    return this.decisionEnvelopeStore;
  }

  /** #215: the durable AI usage ledger; spend survives restarts and is never evicted. */
  getUsageLedger(): AiUsageLedger {
    return this.usageLedger;
  }

  /** #215: durable budget policies and incidents, shared by admission and the owner routes. */
  getBudgetPolicyStore(): BudgetPolicyStore {
    return this.budgetPolicyStore;
  }

  getIdempotencyReceipts(): IdempotencyReceiptStore {
    return this.idempotencyReceipts;
  }

  /** #903: append-only unified audit diffs for settings and operator resources. */
  getSettingsAuditStore(): SettingsAuditStore {
    return this.settingsAuditStore;
  }

  /** #500: durable inbound call log. */
  getCallLogStore(): CallLogStore {
    return this.callLogStore;
  }

  /** #905: operator internal notes on conversations (never injected into prompts or sends). */
  getConversationNotesStore(): ConversationNotesStore {
    return this.conversationNotesStore;
  }

  getContactAgreementsStore(): ContactAgreementsStore {
    return this.contactAgreementsStore;
  }

  /** #961: durable group anti-forward owner-review flags. */
  getGroupAntiForwardStore(): GroupAntiForwardStore {
    return this.groupAntiForwardStore;
  }

  /** #501: durable group metadata + invite lifecycle store. */
  getGroupStore(): GroupStore {
    return this.groupStore;
  }

  /** #493: durable onWhatsApp verification cache. */
  getWhatsAppVerificationStore(): WhatsAppVerificationStore {
    return this.whatsappVerificationStore;
  }

  /** #493: whether this chat ever produced a stored inbound message (registration proof). */
  hasInboundMessage(chatId: string): boolean {
    const row = this.db.prepare(
      'SELECT 1 AS found FROM messages WHERE chat_id = ? AND is_from_me = 0 LIMIT 1',
    ).get(chatId);
    return row !== null;
  }

  /** #497: durable native polls (definitions, secrets, votes). */
  getPollStore(): PollStore {
    return this.pollStore;
  }

  /** #925: deduped per-person operator notice center. */
  getNoticeStore(): NoticeStore {
    return this.noticeStore;
  }

  /**
   * #500: a call timeline entry's text tracks the call outcome (ringing →
   * missed/rejected/answered). Only call rows are rewritable this way; chat
   * message text stays immutable outside the edit flows. The chat list's
   * last-message preview follows when the call entry is still the latest.
   */
  updateCallMessageText(chatId: string, messageId: string, text: string): boolean {
    const updated = this.db.prepare(
      "UPDATE messages SET text = ? WHERE chat_id = ? AND id = ? AND type = 'call'"
    ).run(text, chatId, messageId);
    if (updated.changes === 0) return false;
    const message = this.getMessage(chatId, messageId);
    if (message) {
      this.db.prepare(
        'UPDATE chats SET last_message = ? WHERE id = ? AND COALESCE(last_timestamp, 0) <= ?'
      ).run(text, chatId, message.timestamp);
    }
    return true;
  }

  /** Read-side handle for the durable inbound work ledger. */
  get inboundJobs(): InboundJobLedger {
    return this.inboundJobLedger;
  }

  /**
   * WA-005: persist an inbound message and, when eligible, its response job
   * in ONE transaction. A crash after this call can no longer leave the
   * message stored with its work lost: the pending job survives and a
   * recovery pass re-drives it exactly once.
   */
  saveInboundMessageWithJob(
    msg: ChatMessage,
    options: InboundMessageOptions,
    now = Date.now()
  ): {
    message?: ChatMessage; job?: InboundJob; created: boolean; isNew: boolean; reopened: boolean; firstInboundClaimed: boolean;
    correction?: { kind: 'edit' | 'delete'; message: ChatMessage; previousText?: string };
    coverage?: HistoryCoverage; coverageChanged?: boolean;
  } {
    // #580: historical deliveries never enter the live persist path, whose
    // unread bump and last-message overwrite corrupt backfilled chats.
    if (options.historical) {
      const ingested = this.ingestHistoricalMessage(msg, options.historical, { nameHint: options.nameHint, now });
      return {
        message: ingested.message, created: false, isNew: ingested.isNew,
        reopened: false, firstInboundClaimed: false,
        coverage: ingested.coverage, coverageChanged: ingested.coverageChanged,
      };
    }
    const persist = () => {
      // A replayed delivery must not re-run saveMessage (it would bump the
      // chat unread counter and broadcast state the original delivery set).
      const existing = this.getMessage(msg.chatId, msg.id);
      // #580: a live re-delivery of a history-first row merges provenance
      // to live without re-running the live side effects.
      if (existing && existing.ingestProvenance !== 'live') {
        this.db.run("UPDATE messages SET provenance = 'live' WHERE chat_id = ? AND id = ?;", [msg.chatId, msg.id]);
        this.historyCoverageStore.refreshHistoryCoverage(msg.chatId, 'live', now);
      }
      const lifecycle = existing ? { reopened: false, firstInboundClaimed: false } : this.saveMessage(msg, options.trackLifecycle === true && msg.nativeChoice === undefined);
      const message = this.getMessage(msg.chatId, msg.id);
      if (!message) return { message: undefined, created: false, isNew: false, ...lifecycle };
      if (!options.createJob || message.nativeChoice) return { message, created: false, isNew: !existing, ...lifecycle };
      // #461: a booking tap's selection is not a stored column; carry it into
      // the job payload so a recovered job still resolves deterministically.
      if (msg.interactiveSelection && isInteractiveSelection(msg.interactiveSelection)) {
        message.interactiveSelection = msg.interactiveSelection;
      }
      const { job, created } = this.inboundJobLedger.createJobInTransaction(message, now, options.provenance);
      return { message, job, created, isNew: !existing, ...lifecycle };
    };
    // Older Bun type declarations omit the return value of immediate().
    let result: ReturnType<typeof persist> | undefined;
    this.db.transaction(() => {
      result = persist();
    }).immediate();
    if (result === undefined) throw new Error('Inbound message transaction did not run');
    return result;
  }

  closeForTesting(): void {
    this.db.close();
  }

  deleteChat(chatId: string): boolean {
    return this.maintenanceStore.deleteChat(chatId);
  }

  mergeChat(fromId: string, toId: string): boolean {
    return this.chatMergeStore.mergeChat(fromId, toId);
  }

  countChatRecords(chatId: string): ChatRecordCounts {
    return this.chatMergeStore.countChatRecords(chatId);
  }

  mergeContact(fromId: string, toId: string, mergedDossier: ContactDossier): ContactMergeMoveCounts | null {
    return this.chatMergeStore.mergeContact(fromId, toId, mergedDossier);
  }

  clearChatMessages(chatId: string): boolean {
    return this.maintenanceStore.clearChatMessages(chatId);
  }

  clearAllChats(): { deletedChats: number; deletedMessages: number } {
    return this.maintenanceStore.clearAllChats();
  }

  clearAllDrafts(): number {
    return this.maintenanceStore.clearAllDrafts();
  }

  clearAllMemories(): { deletedDossiers: number; deletedMemories: number } {
    return this.maintenanceStore.clearAllMemories();
  }

  clearAllLearning(): { deletedStates: number; deletedReflections: number } {
    return this.maintenanceStore.clearAllLearning();
  }

  getStorageStats(): ReturnType<StoreMaintenance['getStorageStats']> {
    return this.maintenanceStore.getStorageStats();
  }

  verifyWriteCommit(): boolean {
    return this.maintenanceStore.verifyWriteCommit();
  }

  checkpointAndVacuum(): void {
    return this.maintenanceStore.checkpointAndVacuum();
  }

  getTableSizeBreakdown(): StorageSizes {
    return this.maintenanceStore.getTableSizeBreakdown();
  }

  runRetentionSweep(policy: ResolvedRetentionPolicy, options: RetentionSweepOptions = {}): RetentionSweepReport {
    return this.maintenanceStore.runRetentionSweep(policy, options);
  }

  resetAll(): { success: boolean; clearedTables: string[] } {
    return this.maintenanceStore.resetAll();
  }

  validateReadOnlyQuery(sql: string): { valid: boolean; error?: string } {
    return this.maintenanceStore.validateReadOnlyQuery(sql);
  }

  queryReadOnly(
    sql: string,
    maxRows: number = 50,
  ): { valid: boolean; sql: string; rows: Array<Record<string, unknown>>; error?: string } {
    return this.maintenanceStore.queryReadOnly(sql, maxRows);
  }

  close() {
    this.enterpriseMemory.close();
    try {
      if (this.dbPath !== ':memory:') {
        this.db.run('PRAGMA wal_checkpoint(TRUNCATE);');
      }
    } catch {
      // Ignore checkpoint error during teardown
    }
    this.db.close();
  }
}
