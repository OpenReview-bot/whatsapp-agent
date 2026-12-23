import type { Database } from 'bun:sqlite';
import { addColumnIfMissing, runMigrations } from '../../persistence/sqlite/migrations';

/**
 * #270: the chatwoot bridge migrations (settings, bridge state, mappings and the rest), split out
 * of chatwoot-store.ts.
 */
export function migrateChatwootSchema(db: Database): void {
  runMigrations(db, 'chatwoot', [
    {
      version: 1,
      name: 'chatwoot-bridge-baseline',
      up: (database) => {
        database.run(`
          CREATE TABLE IF NOT EXISTS chatwoot_settings (
            brand_id TEXT PRIMARY KEY,
            enabled INTEGER NOT NULL DEFAULT 0,
            base_url TEXT NOT NULL DEFAULT '',
            account_id INTEGER NOT NULL DEFAULT 0,
            inbox_id INTEGER NOT NULL DEFAULT 0,
            updated_at INTEGER NOT NULL
          );
          CREATE TABLE IF NOT EXISTS chatwoot_bridge_state (
            brand_id TEXT PRIMARY KEY,
            paused_reason TEXT,
            paused_at INTEGER,
            last_error TEXT,
            last_sync_at INTEGER,
            bot_sender_id INTEGER,
            updated_at INTEGER NOT NULL
          );
          CREATE TABLE IF NOT EXISTS chatwoot_mappings (
            brand_id TEXT NOT NULL,
            chat_id TEXT NOT NULL,
            contact_id INTEGER,
            conversation_id INTEGER,
            last_status TEXT,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY(brand_id, chat_id)
          );
          CREATE INDEX IF NOT EXISTS idx_chatwoot_mappings_conversation
            ON chatwoot_mappings(brand_id, conversation_id);
          CREATE TABLE IF NOT EXISTS chatwoot_message_map (
            brand_id TEXT NOT NULL,
            wa_message_id TEXT NOT NULL,
            chatwoot_message_id INTEGER NOT NULL,
            chat_id TEXT NOT NULL,
            origin TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            PRIMARY KEY(brand_id, wa_message_id)
          );
          CREATE UNIQUE INDEX IF NOT EXISTS idx_chatwoot_message_map_cw
            ON chatwoot_message_map(brand_id, chatwoot_message_id);
          CREATE TABLE IF NOT EXISTS chatwoot_outbox (
            id TEXT PRIMARY KEY,
            brand_id TEXT NOT NULL,
            idempotency_key TEXT NOT NULL,
            event TEXT NOT NULL,
            chat_id TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            state TEXT NOT NULL DEFAULT 'pending',
            attempt_count INTEGER NOT NULL DEFAULT 0,
            next_attempt_at INTEGER,
            claim_token TEXT,
            claim_until INTEGER,
            last_error TEXT,
            enqueued_at INTEGER NOT NULL,
            delivered_at INTEGER,
            updated_at INTEGER NOT NULL
          );
          CREATE UNIQUE INDEX IF NOT EXISTS idx_chatwoot_outbox_key
            ON chatwoot_outbox(brand_id, idempotency_key);
          CREATE INDEX IF NOT EXISTS idx_chatwoot_outbox_due
            ON chatwoot_outbox(brand_id, state, next_attempt_at);
          CREATE TABLE IF NOT EXISTS chatwoot_inbound (
            id TEXT PRIMARY KEY,
            brand_id TEXT NOT NULL,
            delivery_key TEXT NOT NULL,
            event TEXT,
            conversation_id INTEGER,
            chatwoot_message_id INTEGER,
            state TEXT NOT NULL DEFAULT 'received',
            detail TEXT,
            body_json TEXT,
            received_at INTEGER NOT NULL,
            processed_at INTEGER
          );
          CREATE UNIQUE INDEX IF NOT EXISTS idx_chatwoot_inbound_delivery
            ON chatwoot_inbound(brand_id, delivery_key);
        `);
      },
    },
    {
      // #504 depth: sync settings, per-mapping sync state (the loop
      // prevention ledger for labels/assignment/status), inbound media
      // staging (bytes live only until the mirror delivers or expires),
      // and the sync audit trail.
      version: 2,
      name: 'chatwoot-depth-sync',
      up: (database) => {
        database.run(`
          ALTER TABLE chatwoot_settings ADD COLUMN default_agent_id INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE chatwoot_settings ADD COLUMN agent_map_json TEXT NOT NULL DEFAULT '{}';
          ALTER TABLE chatwoot_settings ADD COLUMN media_mirror INTEGER NOT NULL DEFAULT 1;
          ALTER TABLE chatwoot_settings ADD COLUMN labels_sync INTEGER NOT NULL DEFAULT 1;
          ALTER TABLE chatwoot_settings ADD COLUMN assignment_sync INTEGER NOT NULL DEFAULT 1;
          ALTER TABLE chatwoot_settings ADD COLUMN status_sync INTEGER NOT NULL DEFAULT 1;
          ALTER TABLE chatwoot_mappings ADD COLUMN labels_json TEXT;
          ALTER TABLE chatwoot_mappings ADD COLUMN labels_origin TEXT;
          ALTER TABLE chatwoot_mappings ADD COLUMN assignee_local TEXT;
          ALTER TABLE chatwoot_mappings ADD COLUMN assignee_origin TEXT;
          ALTER TABLE chatwoot_mappings ADD COLUMN status_origin TEXT;
          CREATE TABLE IF NOT EXISTS chatwoot_media_stage (
            id TEXT PRIMARY KEY,
            brand_id TEXT NOT NULL,
            chat_id TEXT NOT NULL,
            wa_message_id TEXT NOT NULL,
            kind TEXT NOT NULL,
            mime_type TEXT NOT NULL,
            file_name TEXT NOT NULL,
            bytes BLOB NOT NULL,
            byte_size INTEGER NOT NULL,
            created_at INTEGER NOT NULL,
            expires_at INTEGER NOT NULL
          );
          CREATE UNIQUE INDEX IF NOT EXISTS idx_chatwoot_media_stage_message
            ON chatwoot_media_stage(brand_id, wa_message_id);
          CREATE INDEX IF NOT EXISTS idx_chatwoot_media_stage_chat
            ON chatwoot_media_stage(brand_id, chat_id);
          CREATE TABLE IF NOT EXISTS chatwoot_sync_audit (
            id TEXT PRIMARY KEY,
            brand_id TEXT NOT NULL,
            chat_id TEXT NOT NULL,
            kind TEXT NOT NULL,
            origin TEXT NOT NULL,
            detail TEXT NOT NULL,
            created_at INTEGER NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_chatwoot_sync_audit_recent
            ON chatwoot_sync_audit(brand_id, created_at DESC);
        `);
      },
    },
    {
      // #504 final: multi-inbox routing + group/LID/snooze toggles on
      // settings; per-mapping inbox custody and snooze expiry.
      version: 3,
      name: 'chatwoot-final-remainders',
      up: (database) => {
        database.run(`
          ALTER TABLE chatwoot_settings ADD COLUMN inbox_routes_json TEXT NOT NULL DEFAULT '[]';
          ALTER TABLE chatwoot_settings ADD COLUMN group_mirror INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE chatwoot_settings ADD COLUMN lid_mirror INTEGER NOT NULL DEFAULT 1;
          ALTER TABLE chatwoot_settings ADD COLUMN snooze_sync INTEGER NOT NULL DEFAULT 1;
          ALTER TABLE chatwoot_mappings ADD COLUMN inbox_id INTEGER;
          ALTER TABLE chatwoot_mappings ADD COLUMN snooze_until INTEGER;
          CREATE INDEX IF NOT EXISTS idx_chatwoot_mappings_snooze
            ON chatwoot_mappings(brand_id, snooze_until);
        `);
      },
    },
    {
      // #504 remainder: live-location mirror sessions — sequence
      // ordering, the bounded update rate, and end-of-live settlement
      // survive restarts instead of resetting per process.
      version: 4,
      name: 'chatwoot-live-sessions',
      up: (database) => {
        database.run(`
          CREATE TABLE IF NOT EXISTS chatwoot_live_sessions (
            brand_id TEXT NOT NULL,
            chat_id TEXT NOT NULL,
            sender_id TEXT NOT NULL,
            sender_name TEXT,
            anchor_wa_message_id TEXT NOT NULL,
            last_sequence INTEGER NOT NULL,
            mirrored_latitude REAL NOT NULL,
            mirrored_longitude REAL NOT NULL,
            last_latitude REAL NOT NULL,
            last_longitude REAL NOT NULL,
            last_mirrored_at INTEGER NOT NULL,
            last_update_at INTEGER NOT NULL,
            started_at INTEGER NOT NULL,
            expires_at INTEGER,
            ended_at INTEGER,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY(brand_id, chat_id, sender_id)
          );
          CREATE INDEX IF NOT EXISTS idx_chatwoot_live_sessions_due
            ON chatwoot_live_sessions(brand_id, ended_at, expires_at);
        `);
      },
    },
    {
      // #504 remainder: owner live shares mirror as outgoing sessions
      // beside the incoming customer ones; direction survives restarts
      // so the settlement sweep renders the right side.
      version: 5,
      name: 'chatwoot-live-session-direction',
      up: (database) => {
        addColumnIfMissing(database, 'chatwoot_live_sessions', 'direction', "direction TEXT NOT NULL DEFAULT 'incoming'");
      },
    },
  ]);
}


