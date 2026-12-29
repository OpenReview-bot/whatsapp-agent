-- Version 41. Owner-defined custom contact fields (#924): typed definitions
-- (archived, never deleted), per-contact values, and the before/after
-- timeline events, so field history survives a cutover. Mirrors SQLite
-- crm migration 5.
CREATE TABLE IF NOT EXISTS wa_agent.crm_custom_fields (
  brand_id TEXT NOT NULL,
  id TEXT NOT NULL,
  key TEXT NOT NULL,
  label TEXT NOT NULL,
  type TEXT NOT NULL,
  help_text TEXT,
  required BIGINT NOT NULL DEFAULT 0,
  options_json TEXT NOT NULL DEFAULT '[]',
  position BIGINT NOT NULL DEFAULT 0,
  archived_at BIGINT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (brand_id, id),
  UNIQUE (brand_id, key)
);
CREATE INDEX IF NOT EXISTS idx_wa_crm_custom_fields_brand
  ON wa_agent.crm_custom_fields (brand_id, archived_at, position, created_at);
CREATE TABLE IF NOT EXISTS wa_agent.crm_custom_field_values (
  brand_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  field_id TEXT NOT NULL,
  value_json TEXT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (brand_id, chat_id, field_id)
);
CREATE INDEX IF NOT EXISTS idx_wa_crm_custom_field_values_field
  ON wa_agent.crm_custom_field_values (brand_id, field_id);
CREATE TABLE IF NOT EXISTS wa_agent.crm_custom_field_events (
  brand_id TEXT NOT NULL,
  id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  field_id TEXT NOT NULL,
  field_key TEXT NOT NULL,
  before_json TEXT NOT NULL,
  after_json TEXT NOT NULL,
  actor TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (brand_id, id)
);
CREATE INDEX IF NOT EXISTS idx_wa_crm_custom_field_events_chat
  ON wa_agent.crm_custom_field_events (brand_id, chat_id, created_at);
