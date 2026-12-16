-- Version 3. Idempotency receipts (#454): route-level write receipts that
-- replay stored responses across retries for 24h, so a cutover keeps the
-- replay window instead of re-executing writes clients already made.
CREATE SCHEMA IF NOT EXISTS wa_agent;

CREATE TABLE IF NOT EXISTS wa_agent.idempotency_receipts (
  scope TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('reserved', 'completed')),
  status_code INTEGER,
  response_json TEXT,
  chat_id TEXT,
  reserved_at BIGINT NOT NULL,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  PRIMARY KEY (scope, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_wa_idempotency_receipts_expires
  ON wa_agent.idempotency_receipts (expires_at);
