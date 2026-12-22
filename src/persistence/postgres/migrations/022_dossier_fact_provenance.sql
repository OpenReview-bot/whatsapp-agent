-- Version 22. Dossier fact provenance (#625): per-record source messages and
-- a stale/retracted lifecycle so facts extracted from a message the customer
-- later edits or deletes (#495) stop asserting retracted content.
-- facts_json/commitments_json stay the active-only projection; the full
-- records live in the meta columns and every transition in the audit table
-- (ids/reasons only, never fact text). Mirrors SQLite memory.core migration 19.
-- Merge-order note: #627 also claims PG 009 (message_edit_delete); renumber
-- this file to the next free slot at merge. All statements are idempotent.
ALTER TABLE wa_agent.contact_dossiers ADD COLUMN IF NOT EXISTS facts_meta_json TEXT;
ALTER TABLE wa_agent.contact_dossiers ADD COLUMN IF NOT EXISTS commitments_meta_json TEXT;
CREATE TABLE IF NOT EXISTS wa_agent.dossier_fact_audit (
  brand_id TEXT NOT NULL,
  id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  record_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  action TEXT NOT NULL,
  detail_json TEXT NOT NULL DEFAULT '{}',
  created_at BIGINT NOT NULL,
  PRIMARY KEY (brand_id, id)
);
CREATE INDEX IF NOT EXISTS idx_wa_dossier_fact_audit_chat ON wa_agent.dossier_fact_audit (brand_id, chat_id, created_at);
