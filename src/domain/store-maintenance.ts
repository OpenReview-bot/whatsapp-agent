/**
 * Data maintenance for SqliteStore, moved out of db.ts (#270) with no behavior change: deleting a
 * chat or its messages, the owner's clear-all actions, storage statistics, write verification,
 * checkpoint and vacuum, retention, the full reset and the read-only query console.
 */
import type { Database } from 'bun:sqlite';
import { statSync } from 'node:fs';
import { numberColumn, sqliteRow } from './db-decoders';
import type { MediaCache } from './media-cache';
import type { MediaDescriptorStore } from './media-descriptor-store';
import { isRecord } from './sqlite-values';
import { validateReadOnlySql } from './sql-guardrail';
import { describeErrorDetail, logEvent } from '../observability/safe-log';
import type { ResolvedRetentionPolicy } from '../persistence/retention-policy';
import {
  collectStorageSizes,
  runRetentionSweep as runRetentionSweepOnDb,
  type RetentionSweepOptions,
  type RetentionSweepReport,
  type StorageSizes,
} from '../persistence/retention-sweep';

/** A clear-all refused while a conversation reply is still being produced. */
export class ConversationWorkPendingError extends Error {
  constructor() {
    super('A conversation reply is pending; try clearing after it finishes.');
    this.name = 'ConversationWorkPendingError';
  }
}

/** Tables the read-only query console may read. */
const READ_ONLY_TABLES = new Set([
  'chats',
  'messages',
  'drafts',
  'conversation_folds',
  'contact_dossiers',
  'contact_memories',
  'crm_quick_replies',
  'crm_tags',
  'crm_contact_tags',
  'crm_automations',
  'crm_custom_fields',
]);

/** One COUNT(*) AS c query, read as a number. */
export function countRows(db: Database, sql: string): number {
  const row = db.query(sql).get();
  return row === null ? 0 : numberColumn(sqliteRow(row), 'c');
}

export class StoreMaintenance {
  constructor(
    private readonly db: Database,
    /** The main database file, for size reports and vacuum; ':memory:' in tests. */
    private readonly dbPath: string,
    private readonly mediaDescriptors: MediaDescriptorStore,
    private readonly mediaCache: MediaCache | undefined,
  ) {}

  /** Removes cache files a descriptor deletion orphaned (content-hash dedupe aware). */
  private removeOrphanedMediaBytes(hashes: readonly string[]): void {
    if (!this.mediaCache) return;
    for (const sha of hashes) {
      if (!this.mediaDescriptors.isReferenced(sha)) this.mediaCache.remove(sha);
    }
  }

  private deleteAgendaReservations(chatId?: string): boolean {
    if (!this.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agenda_reservations'").get()) return false;
    if (chatId === undefined) this.db.run('DELETE FROM agenda_reservations');
    else this.db.run('DELETE FROM agenda_reservations WHERE contact_id=?', [chatId]);
    if (this.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agenda_waitlist'").get()) {
      if (chatId === undefined) this.db.run('DELETE FROM agenda_waitlist');
      else this.db.run('DELETE FROM agenda_waitlist WHERE contact_id=?', [chatId]);
    }
    if (this.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agenda_payments'").get()) {
      if (chatId === undefined) this.db.run('DELETE FROM agenda_payments');
      else this.db.run('DELETE FROM agenda_payments WHERE contact_id=?', [chatId]);
    }
    // #461 public waitlist: visitor rows key on a pub: hash, so a per-chat
    // erasure matches by phone digits (the WhatsApp number they joined with)
    // and offer deliveries by their chat id.
    if (this.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agenda_public_waitlist'").get()) {
      if (chatId === undefined) this.db.run('DELETE FROM agenda_public_waitlist');
      else {
        const digits = (chatId.split('@')[0] ?? '').replace(/\D/g, '');
        this.db.run("DELETE FROM agenda_public_waitlist WHERE replace(replace(phone,'+',''),' ','')=?", [digits]);
      }
    }
    if (this.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agenda_public_offer_deliveries'").get()) {
      if (chatId === undefined) this.db.run('DELETE FROM agenda_public_offer_deliveries');
      else this.db.run('DELETE FROM agenda_public_offer_deliveries WHERE chat_id=?', [chatId]);
    }
    // #461 template fallback: outbound reminder/offer rows key on chat id.
    if (this.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agenda_outbound'").get()) {
      if (chatId === undefined) this.db.run('DELETE FROM agenda_outbound');
      else this.db.run('DELETE FROM agenda_outbound WHERE chat_id=?', [chatId]);
    }
    // #461 booking lane: in-chat booking offers key on chat id.
    if (this.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agenda_booking_offers'").get()) {
      if (chatId === undefined) this.db.run('DELETE FROM agenda_booking_offers');
      else this.db.run('DELETE FROM agenda_booking_offers WHERE chat_id=?', [chatId]);
    }
    return true;
  }

  /**
   * Deletes a single chat and all associated data (messages, folds, drafts, dossier, memories, intents)
   */
  deleteChat(chatId: string): boolean {
    const orphaned = this.mediaDescriptors.deleteForChat(chatId);
    const transaction = this.db.transaction(() => {
      this.deleteAgendaReservations(chatId);
      this.db.prepare('DELETE FROM messages WHERE chat_id = ?').run(chatId);
      this.db.prepare('DELETE FROM message_edits WHERE chat_id = ?').run(chatId);
      this.db.prepare('DELETE FROM conversation_folds WHERE chat_id = ?').run(chatId);
      this.db.prepare('DELETE FROM drafts WHERE chat_id = ?').run(chatId);
      this.db.prepare('DELETE FROM draft_outcomes WHERE chat_id = ?').run(chatId);
      this.db.prepare('DELETE FROM contact_dossiers WHERE chat_id = ?').run(chatId);
      this.db.prepare('DELETE FROM dossier_fact_audit WHERE chat_id = ?').run(chatId);
      this.db.prepare('DELETE FROM contact_memories WHERE jid = ?').run(chatId);
      this.db.prepare('DELETE FROM learning_reflections WHERE chat_id = ?').run(chatId);
      this.db.prepare('DELETE FROM send_intents WHERE chat_id = ?').run(chatId);
      this.db.prepare('DELETE FROM conversation_lifecycle_events WHERE chat_id = ?').run(chatId);
      this.db.prepare('DELETE FROM conversation_notes WHERE chat_id = ?').run(chatId);
      this.db.prepare('DELETE FROM contact_agreements WHERE chat_id = ?').run(chatId);
      this.db.prepare('DELETE FROM group_anti_forward_flags WHERE chat_id = ?').run(chatId);
      this.db.prepare('DELETE FROM assignment_queue_tickets WHERE chat_id = ?').run(chatId);
      this.db.prepare('DELETE FROM conversation_sla_state WHERE chat_id = ?').run(chatId);
      this.db.prepare('DELETE FROM conversation_sla_notifications WHERE chat_id = ?').run(chatId);
      this.db.prepare('DELETE FROM rule_traces WHERE chat_id = ?').run(chatId);
      this.db.prepare('DELETE FROM claim_gate_traces WHERE chat_id = ?').run(chatId);
      this.db.prepare('DELETE FROM history_coverage WHERE chat_id = ?').run(chatId);
      const res = this.db.prepare('DELETE FROM chats WHERE id = ?').run(chatId);
      return res.changes > 0;
    });
    const deleted = transaction();
    this.removeOrphanedMediaBytes(orphaned);
    return deleted;
  }

  /**
   * Clears messages and folds for a chat without removing the contact dossier or chat entry
   */
  clearChatMessages(chatId: string): boolean {
    let cleared = false;
    let orphaned: string[] = [];
    const transaction = this.db.transaction(() => {
      if (this.db.query("SELECT 1 FROM inbound_jobs WHERE chat_id = ? AND state IN ('pending', 'claimed') LIMIT 1").get(chatId)) {
        throw new ConversationWorkPendingError();
      }
      orphaned = this.mediaDescriptors.deleteForChat(chatId);
      this.db.prepare('DELETE FROM messages WHERE chat_id = ?').run(chatId);
      this.db.prepare('DELETE FROM message_edits WHERE chat_id = ?').run(chatId);
      this.db.prepare('DELETE FROM conversation_folds WHERE chat_id = ?').run(chatId);
      // #580: cleared history proves nothing; coverage restarts unknown.
      this.db.prepare('DELETE FROM history_coverage WHERE chat_id = ?').run(chatId);
      // #419: a cleared thread starts a fresh lifecycle measurement; mode and assignee stay.
      this.db.prepare('DELETE FROM conversation_lifecycle_events WHERE chat_id = ?').run(chatId);
      this.db.prepare('DELETE FROM conversation_sla_state WHERE chat_id = ?').run(chatId);
      this.db.prepare('DELETE FROM conversation_sla_notifications WHERE chat_id = ?').run(chatId);
      this.db.prepare('DELETE FROM rule_traces WHERE chat_id = ?').run(chatId);
      this.db.prepare('DELETE FROM claim_gate_traces WHERE chat_id = ?').run(chatId);
      this.db.prepare(
        `UPDATE chats SET last_message = '', last_timestamp = ?, unread_count = 0,
           conversation_status = 'open', status_changed_at = NULL, resolved_at = NULL, reopened_at = NULL,
           reopen_count = 0, lifecycle_version = lifecycle_version + 1,
           first_inbound_at = NULL, first_response_at = NULL, first_response_kind = NULL, first_human_response_at = NULL
         WHERE id = ?`,
      ).run(Date.now(), chatId);
      cleared = true;
    });
    transaction.immediate();
    this.removeOrphanedMediaBytes(orphaned);
    return cleared;
  }

  /**
   * Purges all chats, messages, and conversation folds
   */
  clearAllChats(): { deletedChats: number; deletedMessages: number } {
    let result: { deletedChats: number; deletedMessages: number } | undefined;
    const transaction = this.db.transaction(() => {
      if (this.db.query("SELECT 1 FROM inbound_jobs WHERE state IN ('pending', 'claimed') LIMIT 1").get()) {
        throw new ConversationWorkPendingError();
      }
      this.db.prepare('DELETE FROM message_edits').run();
      const msgRes = this.db.prepare('DELETE FROM messages').run();
      this.db.prepare('DELETE FROM media_descriptors').run();
      this.db.prepare('DELETE FROM conversation_folds').run();
      this.db.prepare('DELETE FROM conversation_lifecycle_events').run();
      this.db.prepare('DELETE FROM conversation_notes').run();
      this.db.prepare('DELETE FROM contact_agreements').run();
      this.db.prepare('DELETE FROM group_anti_forward_flags').run();
      this.db.prepare('DELETE FROM assignment_queue_tickets').run();
      this.db.prepare('DELETE FROM conversation_sla_state').run();
      this.db.prepare('DELETE FROM conversation_sla_notifications').run();
      const chatRes = this.db.prepare('DELETE FROM chats').run();
      result = { deletedChats: chatRes.changes, deletedMessages: msgRes.changes };
    });
    transaction.immediate();
    if (!result) throw new Error('Conversation purge transaction did not run');
    return result;
  }

  /**
   * Purges all drafts across all chats
   */
  clearAllDrafts(): number {
    const res = this.db.prepare('DELETE FROM drafts').run();
    this.db.prepare('DELETE FROM draft_outcomes').run();
    return res.changes;
  }

  /**
   * Purges all contact dossiers and contact memories
   */
  clearAllMemories(): { deletedDossiers: number; deletedMemories: number } {
    const transaction = this.db.transaction(() => {
      const memRes = this.db.prepare('DELETE FROM contact_memories').run();
      const dosRes = this.db.prepare('DELETE FROM contact_dossiers').run();
      this.db.prepare('DELETE FROM dossier_fact_audit').run();
      return { deletedDossiers: dosRes.changes, deletedMemories: memRes.changes };
    });
    return transaction();
  }

  /**
   * Clears learning states and reflection logs from database
   */
  clearAllLearning(): { deletedStates: number; deletedReflections: number } {
    const transaction = this.db.transaction(() => {
      const stateRes = this.db.prepare('DELETE FROM learning_states').run();
      const refRes = this.db.prepare('DELETE FROM learning_reflections').run();
      return { deletedStates: stateRes.changes, deletedReflections: refRes.changes };
    });
    return transaction();
  }

  /**
   * Computes counts across stored tables and database file size on disk
   */
  getStorageStats(): {
    chatsCount: number;
    messagesCount: number;
    draftsCount: number;
    memoriesCount: number;
    foldsCount: number;
    dbSizeBytes: number;
  } {
    const chats = countRows(this.db, 'SELECT COUNT(*) AS c FROM chats;');
    const messages = countRows(this.db, 'SELECT COUNT(*) AS c FROM messages;');
    const drafts = countRows(this.db, 'SELECT COUNT(*) AS c FROM drafts;');
    const memories = countRows(this.db, 'SELECT COUNT(*) AS c FROM contact_memories;');
    const folds = countRows(this.db, 'SELECT COUNT(*) AS c FROM conversation_folds;');

    let dbSizeBytes = 0;
    try {
      if (this.dbPath !== ':memory:') {
        const stats = statSync(this.dbPath);
        dbSizeBytes = stats.size;
      }
    } catch (err: unknown) {
      if (!isRecord(err) || err.code !== 'ENOENT') {
        logEvent('warn', 'sqlite_size_check_failed', { error: describeErrorDetail(err) });
      }
    }

    return {
      chatsCount: chats,
      messagesCount: messages,
      draftsCount: drafts,
      memoriesCount: memories,
      foldsCount: folds,
      dbSizeBytes
    };
  }

  /**
   * Flushes WAL journals to disk, truncates them, and reclaims fragmented SQLite pages
   */
  /**
   * WA-011: prove the store can actually commit a write, not merely open.
   * Uses a temp table so no application data is touched.
   */
  verifyWriteCommit(): boolean {
    this.db.run('CREATE TEMP TABLE IF NOT EXISTS doctor_write_probe (id INTEGER PRIMARY KEY, probe TEXT);');
    try {
      this.db.run('DELETE FROM doctor_write_probe;');
      this.db.run('INSERT INTO doctor_write_probe (probe) VALUES (?);', [String(Date.now())]);
      return countRows(this.db, 'SELECT COUNT(*) AS c FROM doctor_write_probe;') === 1;
    } finally {
      this.db.run('DROP TABLE IF EXISTS doctor_write_probe;');
    }
  }

  checkpointAndVacuum(): void {
    if (this.dbPath === ':memory:') return;
    try {
      this.db.run('PRAGMA wal_checkpoint(TRUNCATE);');
      this.db.run('VACUUM;');
    } catch (err: unknown) {
      if (!isRecord(err) || err.code !== 'SQLITE_IOERR_VNODE') {
        logEvent('warn', 'sqlite_vacuum_failed', { error: describeErrorDetail(err) });
      }
    }
  }

  /** #452: per-table byte sizes (dbstat, indexes folded in) with row counts and freelist share. */
  getTableSizeBreakdown(): StorageSizes {
    return collectStorageSizes(this.db);
  }

  /** #452: one batched retention sweep over the operational ledgers. */
  runRetentionSweep(policy: ResolvedRetentionPolicy, options: RetentionSweepOptions = {}): RetentionSweepReport {
    return runRetentionSweepOnDb(this.db, policy, options);
  }

  /**
   * Wipes all persisted application tables and reclaims disk space
   */
  /**
   * Clears conversation data. AI spend records and budget policies (#215) are kept on purpose:
   * they are billing history and owner settings, and clearing spend would let a reset lift a
   * budget limit that the owner set.
   */
  resetAll(): { success: boolean; clearedTables: string[] } {
    const clearedTables = [
      'messages',
      'media_descriptors',
      'conversation_folds',
      'drafts',
      'draft_outcomes',
      'contact_dossiers',
      'contact_memories',
      'learning_states',
      'learning_reflections',
      'send_intents',
      'entity_aspects',
      'conversation_notes',
      'contact_agreements',
      'group_anti_forward_flags',
      'chats'
    ];

    const transaction = this.db.transaction(() => {
      if (this.deleteAgendaReservations()) clearedTables.push('agenda_reservations');
      this.db.prepare('DELETE FROM message_edits;').run();
      this.db.prepare('DELETE FROM messages;').run();
      this.db.prepare('DELETE FROM media_descriptors;').run();
      this.db.prepare('DELETE FROM conversation_folds;').run();
      this.db.prepare('DELETE FROM drafts;').run();
      this.db.prepare('DELETE FROM draft_outcomes;').run();
      this.db.prepare('DELETE FROM contact_dossiers;').run();
      this.db.prepare('DELETE FROM dossier_fact_audit;').run();
      this.db.prepare('DELETE FROM contact_memories;').run();
      this.db.prepare('DELETE FROM learning_states;').run();
      this.db.prepare('DELETE FROM learning_reflections;').run();
      this.db.prepare('DELETE FROM send_intents;').run();
      this.db.prepare('DELETE FROM entity_aspects;').run();
      this.db.prepare('DELETE FROM conversation_notes;').run();
      this.db.prepare('DELETE FROM contact_agreements;').run();
      this.db.prepare('DELETE FROM group_anti_forward_flags;').run();
      this.db.prepare('DELETE FROM chats;').run();
      return true;
    });

    transaction();
    this.checkpointAndVacuum();
    return { success: true, clearedTables };
  }

  /**
   * Executes a guardrailed, single-statement read-only SELECT query against allowlisted tables.
   */
  /** #581: validation-only twin of queryReadOnly so gates can reject invalid SQL before holding a call. */
  validateReadOnlyQuery(sql: string): { valid: boolean; error?: string } {
    const check = validateReadOnlySql(sql, READ_ONLY_TABLES);
    return check.valid ? { valid: true } : { valid: false, error: check.reason };
  }

  queryReadOnly(
    sql: string,
    maxRows: number = 50,
  ): { valid: boolean; sql: string; rows: Array<Record<string, unknown>>; error?: string } {
    const check = validateReadOnlySql(sql, READ_ONLY_TABLES);
    if (!check.valid) {
      return { valid: false, sql: check.normalizedSql, rows: [], error: check.reason };
    }
    const cappedLimit = Math.min(100, Math.max(1, Math.floor(maxRows)));
    const hasLimit = /\blimit\s+\d+/i.test(check.normalizedSql);
    const boundedSql = hasLimit ? check.normalizedSql : `${check.normalizedSql} LIMIT ${cappedLimit}`;
    const rawRows = this.db.prepare(boundedSql).all();
    const rows = rawRows
      .filter((row): row is Record<string, unknown> => isRecord(row))
      .slice(0, cappedLimit);
    return {
      valid: true,
      sql: boundedSql,
      rows,
    };
  }
}
