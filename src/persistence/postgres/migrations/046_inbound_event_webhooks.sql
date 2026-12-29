-- Version 42. Inbound commerce event webhook endpoints and persistent
-- anti-ban outbound trigger queue. Mirrors SQLite inbound_event_webhooks.
CREATE TABLE IF NOT EXISTS wa_agent.webhook_endpoints (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  source_type TEXT NOT NULL,
  secret_token TEXT NOT NULL UNIQUE,
  hmac_secret_enc TEXT,
  event_rules_json TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS wa_agent.outbound_event_queue (
  id TEXT PRIMARY KEY,
  endpoint_id TEXT NOT NULL REFERENCES wa_agent.webhook_endpoints(id) ON DELETE CASCADE,
  idempotency_key TEXT NOT NULL UNIQUE,
  phone_e164 TEXT NOT NULL,
  event_type TEXT NOT NULL,
  normalized_payload_json TEXT NOT NULL,
  rendered_message TEXT,
  scheduled_at BIGINT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at BIGINT NOT NULL,
  sent_at BIGINT
);
CREATE INDEX IF NOT EXISTS idx_wa_outbound_event_queue_due ON wa_agent.outbound_event_queue (status, scheduled_at);
CREATE INDEX IF NOT EXISTS idx_wa_outbound_event_queue_phone_type ON wa_agent.outbound_event_queue (phone_e164, event_type, status);
CREATE INDEX IF NOT EXISTS idx_wa_outbound_event_queue_endpoint ON wa_agent.outbound_event_queue (endpoint_id, created_at DESC);
