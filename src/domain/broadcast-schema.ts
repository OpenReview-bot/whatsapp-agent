import type { Database } from 'bun:sqlite';
import { runMigrations } from '../persistence/sqlite/migrations';

/** #270: the broadcast campaign, recipient and opt-out tables, split out of broadcast-store.ts. */
export function migrateBroadcastSchema(db: Database): void {
  runMigrations(db, 'memory.broadcasts', [{ version: 1, name: 'baseline', up: () => createBroadcastTables(db) }]);
}

function createBroadcastTables(db: Database): void {
  db.run(`
    CREATE TABLE IF NOT EXISTS broadcast_campaigns (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      goal TEXT NOT NULL,
      transport TEXT NOT NULL,
      approval_mode TEXT NOT NULL,
      status TEXT NOT NULL,
      audience_filter_json TEXT NOT NULL,
      rich_content_json TEXT NOT NULL,
      follow_up_json TEXT NOT NULL,
      pacing_json TEXT NOT NULL,
      created_by TEXT NOT NULL DEFAULT 'owner',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      started_at INTEGER,
      completed_at INTEGER
    );
  `);
  db.run(`CREATE INDEX IF NOT EXISTS idx_broadcast_campaigns_status ON broadcast_campaigns(status, created_at DESC);`);

  db.run(`
    CREATE TABLE IF NOT EXISTS broadcast_recipients (
      id TEXT PRIMARY KEY,
      campaign_id TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      contact_name TEXT NOT NULL,
      phone_number TEXT,
      transport_used TEXT,
      personalized_text TEXT NOT NULL,
      rich_content_json TEXT NOT NULL,
      status TEXT NOT NULL,
      provider_message_id TEXT,
      sent_at INTEGER,
      delivered_at INTEGER,
      read_at INTEGER,
      replied_at INTEGER,
      follow_up_count INTEGER NOT NULL DEFAULT 0,
      next_follow_up_at INTEGER,
      error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(campaign_id, chat_id)
    );
  `);
  db.run(`CREATE INDEX IF NOT EXISTS idx_broadcast_recipients_campaign ON broadcast_recipients(campaign_id, status);`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_broadcast_recipients_provider ON broadcast_recipients(provider_message_id);`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_broadcast_recipients_followup ON broadcast_recipients(next_follow_up_at);`);

  db.run(`
    CREATE TABLE IF NOT EXISTS broadcast_opt_outs (
      chat_id TEXT PRIMARY KEY,
      reason TEXT,
      opted_out_at INTEGER NOT NULL
    );
  `);
}
