-- Version 41. Auto-assignment strategies for roster handoffs (#902):
-- per-scope strategy settings (default 'manual'), roster rotation/opt-out
-- state, and opaque blind FIFO pick-next queue tickets. Mirrors the SQLite
-- memory.assignment migration.
CREATE TABLE IF NOT EXISTS wa_agent.assignment_settings (
  scope TEXT PRIMARY KEY,
  strategy TEXT NOT NULL DEFAULT 'manual',
  updated_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS wa_agent.assignment_roster_state (
  member_id TEXT PRIMARY KEY,
  last_assigned_at BIGINT,
  opted_out INTEGER NOT NULL DEFAULT 0,
  updated_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS wa_agent.assignment_queue_tickets (
  chat_id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL UNIQUE,
  created_at BIGINT NOT NULL
);
