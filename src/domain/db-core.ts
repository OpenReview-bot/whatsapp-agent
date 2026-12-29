import type { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { TransportHealthStore } from '../transport/transport-health-store';
import { SendLedger } from './send-ledger';
import { OutboundBudgetStore } from './outbound-budget';
import { FastDecisionStore } from '../ai/fast-decision/observation-store';
import { DecisionEnvelopeStore } from '../ai/decision-envelope';
import { AiUsageLedger } from '../ai/usage-ledger';
import { BudgetPolicyStore } from '../ai/budget-policy-store';
import { WebhookArchiveStore } from './webhook-archive';
import { FoldRepository } from './fold-repository';
import { EntityGraphStore } from './entity-graph';
import { PredictiveScoreStore } from '../sales/predictive-scorer';
import { IntegrationDraftStore } from '../integrations/manifest-drafts';
import { IntegrationLifecycleStore } from '../integrations/integration-lifecycle';
import { EnterpriseMemoryStore } from './enterprise-memory';
import { AspectMemoryStore } from './aspect-memory';
import { ExperienceEvolutionLedger } from './experience-ledger';
import { MetadataChangeLogBus } from '../agent/mcl-pipeline';
import { InboundJobLedger } from './inbound-job-ledger';
import { BroadcastStore } from './broadcast-store';
import { StatusStore } from './status-store';
import { MetaTemplateStore } from './meta-template-lifecycle';
import { MetaFlowStore } from './meta-flow-store';
import { MetaAnalyticsCache } from './meta-analytics-cache';
import { CrmStore } from '../crm/crm-store';
import { ChatwootStore } from '../integrations/chatwoot/chatwoot-store';
import { McpConnectionStore } from '../mcp/mcp-connection-store';
import { resolveMcpSecretBox } from '../mcp/mcp-secret-box';
import { InboundWebhookStore } from '../webhooks/inbound-webhook-store';
import { IdempotencyReceiptStore } from './idempotency-receipts';
import { SettingsAuditStore } from '../observability/settings-audit-store';
import { CallLogStore } from './call-log-store';
import { GroupStore } from './group-store';
import { migrateMemoryCore } from './db-schema';
import { DraftOutcomeStore } from './draft-outcomes';
import { MediaCache } from './media-cache';
import { MediaDescriptorStore } from './media-descriptor-store';
import { WhatsAppVerificationStore } from './whatsapp-verification-store';
import { PollStore } from './poll-store';
import { NoticeStore } from '../observability/notices';
import { DossierStore } from './dossier-store';
import { DraftStore } from './draft-store';
import { HistoryCoverageStore } from './history-coverage-store';
import { AssignmentStore } from './assignment-store';
import { ConversationLifecycleStore } from './conversation-lifecycle-store';
import { ContactAgreementsStore } from './contact-agreements-store';
import { ConversationNotesStore } from './conversation-notes-store';
import { ConversationSlaStore } from './conversation-sla-store';
import { GroupAntiForwardStore } from './group-anti-forward-store';
import { MessageCorrectionStore } from './message-correction-store';
import { StoreMaintenance, countRows } from './store-maintenance';
import { ChatMergeStore } from './chat-merge-store';
import { DecisionTraceStore } from './decision-trace-store';
import { RuleWindowStore } from './rule-window-store';
import { ContactMemoryStore } from './contact-memory-store';
import { LearningStateStore } from './learning-state-store';
import { LiveShareSessionStore } from './live-share-store';
import {
  messageSearchBody,
} from './message-search';
import type {
  ChatMessage,
  ChatSummary,
  ContactDossier,
  ContactStage,
  MessageIngestProvenance,
} from './types';
import { logEvent } from '../observability/safe-log';
import { openDatabase } from '../persistence/sqlite/datastore';
import { DATA_DIRECTORIES, dataFilePath } from '../persistence/sqlite/data-files';

import {
  decodeLegacyChat,
  type DossierCorrectionOutcome,
  type DossierReextractionOutcome,
  type DossierFactAuditEntry,
  type DossierExtractInput,
} from './db-decoders';

export interface SqliteStoreOptions {
  dbPath?: string;
  legacyDataDir?: string;
  brandId?: string;
}

/**
 * The SQLite store's database, sub-stores, search index upkeep, legacy import and
 * contact dossiers. The chat, message and retrieval layers build on it.
 */
export abstract class SqliteStoreCore {
  protected db: Database;
  protected dbPath: string;
  protected sendLedger: SendLedger;
  protected webhookArchive: WebhookArchiveStore;
  protected inboundJobLedger: InboundJobLedger;
  protected transportHealth: TransportHealthStore;
  protected foldRepository: FoldRepository;
  protected enterpriseMemory: EnterpriseMemoryStore;
  protected entityGraph: EntityGraphStore;
  protected predictiveScores: PredictiveScoreStore;
  protected integrationDrafts: IntegrationDraftStore;
  protected integrationLifecycle: IntegrationLifecycleStore;
  protected mclBus: MetadataChangeLogBus;
  protected aspectMemory: AspectMemoryStore;
  protected experienceLedger: ExperienceEvolutionLedger;
  protected broadcastStore: BroadcastStore;
  protected statusStore: StatusStore;
  protected metaTemplateStore: MetaTemplateStore;
  protected metaFlowStore: MetaFlowStore;
  protected metaAnalyticsCache: MetaAnalyticsCache;
  protected crmStore: CrmStore;
  protected chatwootStore: ChatwootStore;
  protected mcpConnectionStore: McpConnectionStore;
  protected inboundWebhookStore: InboundWebhookStore;
  protected fastDecisionStore: FastDecisionStore;
  protected decisionEnvelopeStore: DecisionEnvelopeStore;
  protected usageLedger: AiUsageLedger;
  protected budgetPolicyStore: BudgetPolicyStore;
  protected idempotencyReceipts: IdempotencyReceiptStore;
  protected settingsAuditStore: SettingsAuditStore;
  protected callLogStore: CallLogStore;
  protected groupStore: GroupStore;
  protected draftOutcomeStore: DraftOutcomeStore;
  protected brandId: string;
  protected mediaDescriptors: MediaDescriptorStore;
  protected mediaCache?: MediaCache;
  protected outboundBudgetStore: OutboundBudgetStore;
  protected whatsappVerificationStore: WhatsAppVerificationStore;
  protected pollStore: PollStore;
  protected noticeStore: NoticeStore;
  protected dossierStore: DossierStore;
  protected draftStore: DraftStore;
  protected historyCoverageStore: HistoryCoverageStore;
  protected assignmentStore: AssignmentStore;
  protected conversationLifecycleStore: ConversationLifecycleStore;
  protected conversationNotesStore: ConversationNotesStore;
  protected contactAgreementsStore: ContactAgreementsStore;
  protected conversationSlaStore: ConversationSlaStore;
  protected groupAntiForwardStore: GroupAntiForwardStore;
  protected messageCorrectionStore: MessageCorrectionStore;
  protected chatMergeStore: ChatMergeStore;
  protected maintenanceStore: StoreMaintenance;
  protected decisionTraces: DecisionTraceStore;
  protected ruleWindows: RuleWindowStore;
  protected contactMemories: ContactMemoryStore;
  protected learningStates: LearningStateStore;
  protected liveShareSessions: LiveShareSessionStore;
  protected pendingStatuses = new Map<string, NonNullable<ChatMessage['status']>>();
  /** #495: edits/deletes that arrived before their original message (bounded like pendingStatuses). */

  constructor(options: SqliteStoreOptions = {}) {
    this.dbPath = options.dbPath ?? dataFilePath('main');
    if (this.dbPath !== ':memory:') {
      const dir = dirname(this.dbPath);
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true });
      }
    }

    this.db = openDatabase(this.dbPath);
    try {
      this.init();
      this.sendLedger = new SendLedger(this.db);
      this.webhookArchive = new WebhookArchiveStore(this.db);
      this.inboundJobLedger = new InboundJobLedger(this.db);
      this.transportHealth = new TransportHealthStore(this.db);
      this.foldRepository = new FoldRepository(this.db);
      this.enterpriseMemory = new EnterpriseMemoryStore(this.db);
      this.entityGraph = new EntityGraphStore(this.db);
      this.predictiveScores = new PredictiveScoreStore(this.db);
      this.integrationDrafts = new IntegrationDraftStore(this.db);
      this.integrationLifecycle = new IntegrationLifecycleStore(this.db, this.integrationDrafts);
      this.mclBus = new MetadataChangeLogBus();
      this.aspectMemory = new AspectMemoryStore(this.db, { mclBus: this.mclBus });
      this.experienceLedger = new ExperienceEvolutionLedger(this.db);
      this.broadcastStore = new BroadcastStore(this.db, options.brandId);
      this.statusStore = new StatusStore(this.db);
      this.metaTemplateStore = new MetaTemplateStore(this.db);
      this.metaFlowStore = new MetaFlowStore(this.db);
      this.metaAnalyticsCache = new MetaAnalyticsCache(this.db);
      this.crmStore = new CrmStore(this.db, options.brandId);
      this.chatwootStore = new ChatwootStore(this.db, options.brandId);
      const mcpVaultDir = this.dbPath === ':memory:' ? undefined : dirname(this.dbPath);
      const sharedSecretBox = resolveMcpSecretBox({ dataDir: mcpVaultDir });
      this.mcpConnectionStore = new McpConnectionStore(this.db, sharedSecretBox);
      this.inboundWebhookStore = new InboundWebhookStore(this.db, sharedSecretBox);
      this.fastDecisionStore = new FastDecisionStore(this.db);
      this.decisionEnvelopeStore = new DecisionEnvelopeStore(this.db);
      this.usageLedger = new AiUsageLedger(undefined, { db: this.db });
      this.budgetPolicyStore = new BudgetPolicyStore({ db: this.db });
      this.idempotencyReceipts = new IdempotencyReceiptStore(this.db);
      this.settingsAuditStore = new SettingsAuditStore(this.db);
      this.callLogStore = new CallLogStore(this.db);
      this.groupStore = new GroupStore(this.db);
      this.draftOutcomeStore = new DraftOutcomeStore(this.db);
      this.brandId = options.brandId ?? 'default';
      this.mediaDescriptors = new MediaDescriptorStore(this.db);
      // #579: cached media bytes live beside the database; an in-memory
      // store keeps no byte cache (descriptors still persist in SQLite).
      if (this.dbPath !== ':memory:') {
        this.mediaCache = new MediaCache(join(dirname(this.dbPath), DATA_DIRECTORIES.mediaCache.dir));
      }
      this.outboundBudgetStore = new OutboundBudgetStore(this.db);
      this.whatsappVerificationStore = new WhatsAppVerificationStore(this.db);
      this.pollStore = new PollStore(this.db);
      this.noticeStore = new NoticeStore(this.db);
      this.messageCorrectionStore = new MessageCorrectionStore(
        this.db,
        (chatId, messageId) => this.getMessage(chatId, messageId),
        (chatId, messageId) => this.reindexMessageSearchRow(chatId, messageId),
      );
      this.conversationLifecycleStore = new ConversationLifecycleStore(this.db, this.crmStore, (chatId) => this.getChat(chatId));
      this.conversationNotesStore = new ConversationNotesStore(this.db, (chatId) => this.getChat(chatId));
      this.contactAgreementsStore = new ContactAgreementsStore(this.db, (chatId) => this.getChat(chatId));
      this.groupAntiForwardStore = new GroupAntiForwardStore(this.db);
      this.assignmentStore = new AssignmentStore(this.db, this.crmStore, (chatId) => this.getChat(chatId));
      this.conversationSlaStore = new ConversationSlaStore(this.db);
      this.historyCoverageStore = new HistoryCoverageStore(this.db, (chatId) => this.getChat(chatId) !== undefined);
      // After historyCoverageStore: a chat merge recomputes the survivor's coverage.
      this.maintenanceStore = new StoreMaintenance(this.db, this.dbPath, this.mediaDescriptors, this.mediaCache);
      this.chatMergeStore = new ChatMergeStore(this.db, this.historyCoverageStore, (dossier) => this.saveDossier(dossier));
      this.draftStore = new DraftStore(this.db, this.brandId, this.draftOutcomeStore);
      this.dossierStore = new DossierStore(this.db, (chatId) => this.refreshChatSearchText(chatId));
      this.decisionTraces = new DecisionTraceStore(this.db);
      this.ruleWindows = new RuleWindowStore(this.db);
      this.contactMemories = new ContactMemoryStore(this.db);
      this.learningStates = new LearningStateStore(this.db);
      this.liveShareSessions = new LiveShareSessionStore(this.db);
    } catch (error) {
      // A refused or failed schema upgrade must not keep the data file open.
      this.db.close();
      throw error;
    }

    if (options.legacyDataDir) {
      this.importLegacyJson(options.legacyDataDir);
    }
  }

  protected init() {
    migrateMemoryCore(this.db);
    this.repairMessageSearchIndex();
  }

  /** Indexes one stored message row for cross-chat search (#578). */
  protected indexMessageSearchRow(rowid: number, chatId: string, text: string, transcription?: string) {
    this.db.run('DELETE FROM message_search_fts WHERE rowid = ?;', [rowid]);
    this.db.run('INSERT INTO message_search_fts(rowid, body, chat_id) VALUES (?, ?, ?);', [
      rowid, messageSearchBody(text, transcription), chatId,
    ]);
  }

  /**
   * #495 × #578: a correction rewrites the stored text in place, so the FTS
   * row must follow it in the same transaction — otherwise search keeps
   * matching superseded (or deleted) text the live row no longer carries.
   */
  protected reindexMessageSearchRow(chatId: string, messageId: string) {
    const stored = this.db.query<{ rowid: number; text: string; transcription: string | null }, [string, string]>(
      'SELECT rowid, text, transcription FROM messages WHERE chat_id = ? AND id = ?;',
    ).get(chatId, messageId);
    if (stored) this.indexMessageSearchRow(stored.rowid, chatId, stored.text, stored.transcription ?? undefined);
  }

  /**
   * A repair, so it runs on every open (the knowledge_fts pattern): messages
   * written by a release without the search index — or one rolled back to —
   * are indexed without touching the messages themselves. Bounded per open so
   * startup stays fast on a large store; the next open continues the repair.
   */
  protected repairMessageSearchIndex() {
    const batchSize = 2000;
    const cap = 20000;
    let repaired = 0;
    while (repaired < cap) {
      const rows = this.db.query<{ rowid: number; chat_id: string; text: string; transcription: string | null }, [number]>(`
        SELECT m.rowid AS rowid, m.chat_id AS chat_id, m.text AS text, m.transcription AS transcription
        FROM messages m LEFT JOIN message_search_fts f ON f.rowid = m.rowid
        WHERE f.rowid IS NULL LIMIT ?;
      `).all(batchSize);
      if (rows.length === 0) return;
      for (const row of rows) {
        this.indexMessageSearchRow(row.rowid, row.chat_id, row.text, row.transcription ?? undefined);
      }
      repaired += rows.length;
      if (rows.length < batchSize) return;
    }
    logEvent('warn', 'message_search_index_repair_capped', { repaired });
  }

  /** Rebuilds the whole search index from stored messages; returns rows indexed. */
  rebuildMessageSearchIndex(): number {
    let indexed = 0;
    const rebuild = this.db.transaction(() => {
      this.db.run('DELETE FROM message_search_fts;');
      const rows = this.db.query<{ rowid: number; chat_id: string; text: string; transcription: string | null }, []>(
        'SELECT rowid, chat_id, text, transcription FROM messages;',
      ).all();
      for (const row of rows) {
        this.db.run('INSERT INTO message_search_fts(rowid, body, chat_id) VALUES (?, ?, ?);', [
          row.rowid, messageSearchBody(row.text, row.transcription ?? undefined), row.chat_id,
        ]);
        indexed += 1;
      }
    });
    rebuild();
    return indexed;
  }

  protected countRows(sql: string): number {
    return countRows(this.db, sql);
  }

  /**
   * Imports legacy JSON files if they exist and DB is empty
   */
  protected importLegacyJson(dir: string) {
    try {
      const chatsCount = this.countRows('SELECT COUNT(*) AS c FROM chats;');
      if (chatsCount === 0) {
        try {
          const raw: unknown = JSON.parse(readFileSync(`${dir}/chats.json`, 'utf-8'));
          if (Array.isArray(raw)) {
            for (const item of raw) {
              const chat = decodeLegacyChat(item);
              if (chat) this.saveChat(chat);
              else logEvent('warn', 'sqlite_legacy_chat_skipped');
            }
          }
        } catch {
          // File missing or unparseable
        }
      }

      const msgsCount = this.countRows('SELECT COUNT(*) AS c FROM messages;');
      if (msgsCount === 0) {
        try {
          const raw = JSON.parse(readFileSync(`${dir}/messages.json`, 'utf-8'));
          if (typeof raw === 'object' && raw !== null) {
            for (const msgs of Object.values(raw)) {
              if (Array.isArray(msgs)) {
                for (const m of msgs) {
                  this.saveMessage(m);
                }
              }
            }
          }
        } catch {
          // File missing or unparseable
        }
      }
    } catch {
      // Non-fatal legacy migration
    }
  }

  // --- Contact Dossier (Entity Memory) ---
  saveDossier(dossier: ContactDossier) {
    return this.dossierStore.saveDossier(dossier);
  }

  getDossierFactAudit(chatId: string, limit = 200): DossierFactAuditEntry[] {
    return this.dossierStore.getDossierFactAudit(chatId, limit);
  }

  getDossier(chatId: string, asOfTimestamp?: number): ContactDossier | undefined {
    return this.dossierStore.getDossier(chatId, asOfTimestamp);
  }

  listDossiers(limit = 500, offset = 0): ContactDossier[] {
    return this.dossierStore.listDossiers(limit, offset);
  }

  addFactToDossier(chatId: string, fact: string) {
    return this.dossierStore.addFactToDossier(chatId, fact);
  }

  addCommitmentToDossier(chatId: string, commitment: string) {
    return this.dossierStore.addCommitmentToDossier(chatId, commitment);
  }

  updateDossierExtracts(chatId: string, updates: {
    facts?: string[]; commitments?: string[]; stage?: ContactStage;
    /** #625: messages that fed this extraction; stamped onto new records as support. */
    sourceMessageIds?: string[];
  }) {
    return this.dossierStore.updateDossierExtracts(chatId, updates);
  }

  applyDossierCorrection(
    chatId: string, messageId: string, kind: 'edit' | 'delete', now = Date.now(),
  ): DossierCorrectionOutcome {
    return this.dossierStore.applyDossierCorrection(chatId, messageId, kind, now);
  }

  resolveDossierReextraction(chatId: string, input: {
    facts: DossierExtractInput[]; commitments: DossierExtractInput[];
    triggerMessageIds?: string[]; now?: number;
  }): DossierReextractionOutcome {
    return this.dossierStore.resolveDossierReextraction(chatId, input);
  }

  recordDossierReextractionFailure(chatId: string, detail: { attempts: number; triggerMessageIds: string[] }, now = Date.now()): void {
    return this.dossierStore.recordDossierReextractionFailure(chatId, detail, now);
  }

  // Implemented by the layers above; the constructor's legacy import and the
  // dossier store's refresh callback reach them through the prototype chain.
  abstract saveChat(chat: ChatSummary): void;
  abstract getChat(id: string): ChatSummary | undefined;
  protected abstract refreshChatSearchText(chatId: string): void;
  abstract saveMessage(
    msg: ChatMessage,
    trackLifecycle?: boolean,
    provenance?: MessageIngestProvenance
  ): {
    reopened: boolean; firstInboundClaimed: boolean;
    correction?: { kind: 'edit' | 'delete'; message: ChatMessage; previousText?: string };
  };
  abstract getMessage(chatId: string, messageId: string): ChatMessage | undefined;
}
