-- Version 48. Operator notice center (#925): deduped born-once notices and
-- their per-person read state. Mirrors SQLite operator-notices migration 1
-- so a cutover keeps the inbox, its dedup keys and read state intact.
-- Notices hold metadata only; phone-like text is refused at write time.
CREATE TABLE IF NOT EXISTS wa_agent.operator_notices (
  brand_id TEXT NOT NULL,
  id TEXT NOT NULL,
  dedup_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('info', 'warning', 'critical')),
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  resolved_at BIGINT,
  PRIMARY KEY (brand_id, id),
  UNIQUE (brand_id, dedup_key)
);
CREATE INDEX IF NOT EXISTS idx_wa_operator_notices_active
  ON wa_agent.operator_notices (brand_id, resolved_at, expires_at, created_at DESC);
CREATE TABLE IF NOT EXISTS wa_agent.operator_notice_recipients (
  brand_id TEXT NOT NULL,
  notice_id TEXT NOT NULL,
  person_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('responsible', 'subscriber')),
  read_at BIGINT,
  PRIMARY KEY (brand_id, notice_id, person_id)
);
CREATE INDEX IF NOT EXISTS idx_wa_operator_notice_recipients_person
  ON wa_agent.operator_notice_recipients (brand_id, person_id, read_at);
