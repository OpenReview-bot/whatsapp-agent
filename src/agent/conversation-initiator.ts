import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { migrateOwnedDatabase } from '../persistence/sqlite/migrations';
import { openDatabase } from '../persistence/sqlite/datastore';
import { dataFilePath } from '../persistence/sqlite/data-files';

export type InitiationPurpose =
  | 'sales_outreach'
  | 'team_delegation'
  | 'follow_up'
  | 'conflict_check'
  | 'vip_checkin'
  | 'custom';

export type InitiationStatus = 'queued' | 'sent' | 'replied' | 'resolved' | 'skipped_cooldown' | 'failed';

export interface InitiatedConversationRecord {
  id: string;
  brandId: string;
  chatId: string;
  recipientName: string | null;
  purpose: InitiationPurpose;
  goal: string;
  initialMessage: string;
  expectedReplyType: string | null;
  linkedTaskId: string | null;
  status: InitiationStatus;
  replyText: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface InitiateConversationInput {
  brandId?: string;
  chatId: string;
  recipientName?: string;
  purpose: InitiationPurpose;
  goal: string;
  initialMessage: string;
  expectedReplyType?: string;
  linkedTaskId?: string;
  cooldownMs?: number;
  now?: number;
}

interface InitiationRow {
  id: string;
  brand_id: string;
  chat_id: string;
  recipient_name: string | null;
  purpose: InitiationPurpose;
  goal: string;
  initial_message: string;
  expected_reply_type: string | null;
  linked_task_id: string | null;
  status: InitiationStatus;
  reply_text: string | null;
  created_at: number;
  updated_at: number;
}

function toRecord(row: InitiationRow): InitiatedConversationRecord {
  return {
    id: row.id,
    brandId: row.brand_id,
    chatId: row.chat_id,
    recipientName: row.recipient_name,
    purpose: row.purpose,
    goal: row.goal,
    initialMessage: row.initial_message,
    expectedReplyType: row.expected_reply_type,
    linkedTaskId: row.linked_task_id,
    status: row.status,
    replyText: row.reply_text,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * #246: sends the opening message under the initiation's id. Resolves 'sent' once WhatsApp
 * accepted it, 'pending' when the outcome is not known yet, and throws when it was refused.
 */
export type InitiationSender = (chatId: string, text: string, initiationId: string) => Promise<'sent' | 'pending'>;

/**
 * ConversationInitiator (Ruflo MessageBus + QueenCoordinator inspired)
 * Proactively opens outbound WhatsApp conversations with anti-spam cooldowns,
 * goal tracking, and automatic inbound reply correlation.
 */
export class ConversationInitiator {
  private readonly db: Database;
  private readonly sendDirectMessage: InitiationSender;

  constructor(deps: {
    dbPath?: string;
    sendDirectMessage: InitiationSender;
  }) {
    const dbPath = deps.dbPath ?? dataFilePath('initiatedConversations');
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.sendDirectMessage = deps.sendDirectMessage;
    this.db = openDatabase(dbPath);
    migrateOwnedDatabase(this.db, 'agent.initiations', [{ version: 1, name: 'baseline', up: (db) => {
      db.run(`
        CREATE TABLE IF NOT EXISTS initiated_conversations (
          id TEXT PRIMARY KEY,
          brand_id TEXT NOT NULL,
          chat_id TEXT NOT NULL,
          recipient_name TEXT,
          purpose TEXT NOT NULL,
          goal TEXT NOT NULL,
          initial_message TEXT NOT NULL,
          expected_reply_type TEXT,
          linked_task_id TEXT,
          status TEXT NOT NULL,
          reply_text TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )
      `);
      db.run('CREATE INDEX IF NOT EXISTS idx_init_chat_purpose ON initiated_conversations(chat_id, purpose, created_at)');
    } }]);
  }

  close(): void {
    this.db.close();
  }

  async initiate(input: InitiateConversationInput): Promise<InitiatedConversationRecord> {
    const brandId = input.brandId ?? 'default';
    const chatId = input.chatId.trim();
    const message = input.initialMessage.trim();
    const goal = input.goal.trim();
    if (!chatId || !message || !goal) {
      throw new Error('chatId, goal, and initialMessage are required');
    }

    const now = input.now ?? Date.now();
    const cooldownMs = input.cooldownMs ?? 60 * 60 * 1000;

    // Anti-spam / idempotency cooldown check for same chatId + purpose
    const recent = this.db.query<InitiationRow, [string, string, number]>(
      `SELECT * FROM initiated_conversations
       WHERE chat_id = ? AND purpose = ? AND status IN ('sent', 'queued') AND created_at >= ?
       ORDER BY created_at DESC LIMIT 1`
    ).get(chatId, input.purpose, now - cooldownMs);

    if (recent) {
      return { ...toRecord(recent), status: 'skipped_cooldown' };
    }

    const id = `init-${randomUUID().slice(0, 8)}`;
    this.db.query(`
      INSERT INTO initiated_conversations (
        id, brand_id, chat_id, recipient_name, purpose, goal, initial_message,
        expected_reply_type, linked_task_id, status, reply_text, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', NULL, ?, ?)
    `).run(
      id,
      brandId,
      chatId,
      input.recipientName ?? null,
      input.purpose,
      goal,
      message,
      input.expectedReplyType ?? null,
      input.linkedTaskId ?? null,
      now,
      now
    );

    try {
      // A pending send stays 'queued', so the cooldown keeps a retry from opening the chat twice.
      if (await this.sendDirectMessage(chatId, message, id) === 'sent') {
        this.db.query('UPDATE initiated_conversations SET status = ?, updated_at = ? WHERE id = ?')
          .run('sent', Date.now(), id);
      }
    } catch (err) {
      this.db.query('UPDATE initiated_conversations SET status = ?, updated_at = ? WHERE id = ?')
        .run('failed', Date.now(), id);
      throw err;
    }

    const created = this.getById(id);
    if (!created) throw new Error(`Failed to load initiated conversation: ${id}`);
    return created;
  }

  /**
   * Correlate an inbound reply from `chatId` to the most recent open initiated conversation.
   */
  correlateInboundReply(chatId: string, replyText: string, now = Date.now()): InitiatedConversationRecord | null {
    const open = this.db.query<InitiationRow, [string]>(
      `SELECT * FROM initiated_conversations
       WHERE chat_id = ? AND status IN ('sent', 'queued')
       ORDER BY created_at DESC LIMIT 1`
    ).get(chatId.trim());

    if (!open) return null;
    this.db.query('UPDATE initiated_conversations SET status = ?, reply_text = ?, updated_at = ? WHERE id = ?')
      .run('replied', replyText.trim(), now, open.id);
    return this.getById(open.id);
  }

  resolveInitiation(id: string, now = Date.now()): InitiatedConversationRecord | null {
    const existing = this.getById(id);
    if (!existing) return null;
    this.db.query('UPDATE initiated_conversations SET status = ?, updated_at = ? WHERE id = ?')
      .run('resolved', now, id);
    return this.getById(id);
  }

  getById(id: string): InitiatedConversationRecord | null {
    const row = this.db.query<InitiationRow, [string]>(
      'SELECT * FROM initiated_conversations WHERE id = ? LIMIT 1'
    ).get(id);
    return row ? toRecord(row) : null;
  }

  list(filters: { chatId?: string; status?: InitiationStatus; limit?: number } = {}): InitiatedConversationRecord[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filters.chatId) { clauses.push('chat_id = ?'); params.push(filters.chatId); }
    if (filters.status) { clauses.push('status = ?'); params.push(filters.status); }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(100, filters.limit ?? 30));
    params.push(limit);

    const rows = this.db.query<InitiationRow, Array<string | number>>(
      `SELECT * FROM initiated_conversations ${where} ORDER BY created_at DESC LIMIT ?`
    ).all(...params);
    return rows.map(toRecord);
  }
}
