-- Version 5. Silent-dead session watchdog state (#451): durable transport
-- liveness timestamps, the bounded socket-recycle attempt log and the
-- operator alert state, migrated with the rest of the main store.
CREATE SCHEMA IF NOT EXISTS wa_agent;

CREATE TABLE IF NOT EXISTS wa_agent.transport_health (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  state TEXT NOT NULL DEFAULT 'disconnected',
  state_changed_at BIGINT NOT NULL DEFAULT 0,
  last_inbound_at BIGINT,
  last_receipt_at BIGINT,
  alert_active_since BIGINT,
  alert_episode_started_at BIGINT
);

CREATE TABLE IF NOT EXISTS wa_agent.transport_recycle_attempts (
  id TEXT PRIMARY KEY,
  attempted_at BIGINT NOT NULL,
  reason TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_wa_transport_recycle_attempted
  ON wa_agent.transport_recycle_attempts (attempted_at);
