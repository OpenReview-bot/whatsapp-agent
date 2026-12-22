-- Version 28. WhatsApp label to CRM tag links (#502): the durable identity
-- between a phone label and a CRM tag, with last-synced name snapshots so
-- rename divergence survives a cutover. Mirrors SQLite crm migration 4.
CREATE TABLE IF NOT EXISTS wa_agent.crm_label_links (
  brand_id TEXT NOT NULL,
  label_id TEXT NOT NULL,
  tag_id TEXT NOT NULL,
  label_name TEXT NOT NULL,
  tag_name TEXT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (brand_id, label_id)
);
CREATE INDEX IF NOT EXISTS idx_wa_crm_label_links_tag ON wa_agent.crm_label_links (brand_id, tag_id);
