import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { isRecord } from '../../../domain/sqlite-values';

/**
 * Things the CEO said they would come back to ("بكرة نفكر في كذا", "فكرني يوم الخميس بكذا").
 * At the due time the assistant opens the conversation itself with the CEO, quoting what was said,
 * instead of waiting for the CEO to remember. Rows live in the executive database.
 */
export const CEO_REMINDERS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS ceo_reminders (
    id TEXT PRIMARY KEY,
    ceo_chat_id TEXT NOT NULL,
    topic TEXT NOT NULL,
    message TEXT NOT NULL,
    due_at INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'sent', 'cancelled')),
    source_message_id TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    sent_at INTEGER,
    UNIQUE (ceo_chat_id, source_message_id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_ceo_reminders_due ON ceo_reminders(due_at) WHERE status = 'pending';
`;

export type CeoReminderStatus = 'pending' | 'sent' | 'cancelled';

export interface CeoReminder {
  id: string;
  ceoChatId: string;
  /** Short label of what the CEO wants to come back to. */
  topic: string;
  /** The ready-to-send message that opens the conversation at the due time. */
  message: string;
  dueAt: number;
  status: CeoReminderStatus;
  sourceMessageId: string;
  attempts: number;
  createdAt: number;
  sentAt: number | null;
}

export const MAX_REMINDER_TOPIC = 200;
export const MAX_REMINDER_MESSAGE = 1000;
/** A reminder is never set further out than this. */
export const MAX_REMINDER_HORIZON_MS = 180 * 24 * 60 * 60_000;
/** Open reminders the CEO may hold at once, so a runaway loop cannot fill the queue. */
export const MAX_PENDING_REMINDERS = 50;
/** A reminder that cannot be delivered is given up after this many tries. */
export const MAX_REMINDER_ATTEMPTS = 5;

const STATUSES: readonly CeoReminderStatus[] = ['pending', 'sent', 'cancelled'];

function toReminder(row: unknown): CeoReminder | null {
  if (!isRecord(row)) return null;
  const status = STATUSES.find((value) => value === row.status);
  if (!status || typeof row.id !== 'string' || typeof row.ceo_chat_id !== 'string' || typeof row.topic !== 'string'
    || typeof row.message !== 'string' || typeof row.due_at !== 'number' || typeof row.source_message_id !== 'string'
    || typeof row.created_at !== 'number' || typeof row.attempts !== 'number') return null;
  return {
    id: row.id,
    ceoChatId: row.ceo_chat_id,
    topic: row.topic,
    message: row.message,
    dueAt: row.due_at,
    status,
    sourceMessageId: row.source_message_id,
    attempts: row.attempts,
    createdAt: row.created_at,
    sentAt: typeof row.sent_at === 'number' ? row.sent_at : null,
  };
}

export class CeoReminderStore {
  constructor(private readonly db: Database) {}

  /**
   * Records one reminder per CEO message: a retried turn for the same message returns the
   * reminder it already made instead of adding a second one.
   */
  add(input: { ceoChatId: string; topic: string; message: string; dueAt: number; sourceMessageId: string }, now = Date.now()): CeoReminder {
    const topic = input.topic.trim().slice(0, MAX_REMINDER_TOPIC);
    const message = input.message.trim().slice(0, MAX_REMINDER_MESSAGE);
    if (!topic || !message) throw new Error('A reminder needs a topic and a message');
    if (!Number.isFinite(input.dueAt) || input.dueAt <= now) throw new Error('A reminder must be due in the future');
    if (input.dueAt > now + MAX_REMINDER_HORIZON_MS) throw new Error('A reminder cannot be set more than 180 days ahead');
    const existing = this.db.prepare('SELECT * FROM ceo_reminders WHERE ceo_chat_id=? AND source_message_id=?')
      .get(input.ceoChatId, input.sourceMessageId);
    const found = toReminder(existing);
    if (found) return found;
    const pending = this.db.prepare(`SELECT COUNT(*) AS count FROM ceo_reminders WHERE status='pending'`).get();
    if (isRecord(pending) && typeof pending.count === 'number' && pending.count >= MAX_PENDING_REMINDERS) {
      throw new Error('Too many open reminders');
    }
    const id = randomUUID();
    this.db.prepare(`
      INSERT INTO ceo_reminders (id, ceo_chat_id, topic, message, due_at, status, source_message_id, attempts, created_at)
      VALUES (?, ?, ?, ?, ?, 'pending', ?, 0, ?)
    `).run(id, input.ceoChatId, topic, message, Math.round(input.dueAt), input.sourceMessageId, now);
    const created = this.get(id);
    if (!created) throw new Error('Reminder was not saved');
    return created;
  }

  get(id: string): CeoReminder | undefined {
    return toReminder(this.db.prepare('SELECT * FROM ceo_reminders WHERE id=?').get(id)) ?? undefined;
  }

  listPending(limit = MAX_PENDING_REMINDERS): CeoReminder[] {
    return this.db.prepare(`SELECT * FROM ceo_reminders WHERE status='pending' ORDER BY due_at ASC LIMIT ?`)
      .all(limit).map(toReminder).filter((item): item is CeoReminder => item !== null);
  }

  listDue(now: number, limit = 10): CeoReminder[] {
    return this.db.prepare(`SELECT * FROM ceo_reminders WHERE status='pending' AND due_at<=? ORDER BY due_at ASC LIMIT ?`)
      .all(now, limit).map(toReminder).filter((item): item is CeoReminder => item !== null);
  }

  markSent(id: string, now = Date.now()): boolean {
    return this.db.prepare(`UPDATE ceo_reminders SET status='sent', sent_at=? WHERE id=? AND status='pending'`).run(now, id).changes === 1;
  }

  /** Counts a failed delivery; past the limit the reminder is closed so it is not retried forever. */
  recordFailedAttempt(id: string): CeoReminder | undefined {
    this.db.prepare(`
      UPDATE ceo_reminders SET attempts = attempts + 1,
        status = CASE WHEN attempts + 1 >= ? THEN 'cancelled' ELSE status END
      WHERE id=? AND status='pending'
    `).run(MAX_REMINDER_ATTEMPTS, id);
    return this.get(id);
  }

  cancel(id: string): boolean {
    return this.db.prepare(`UPDATE ceo_reminders SET status='cancelled' WHERE id=? AND status='pending'`).run(id).changes === 1;
  }
}
