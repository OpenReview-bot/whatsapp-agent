-- Version 23. History coverage (#580): per-chat backfill watermark and
-- message ingest provenance. Mirrors SQLite memory.core migration 20 so a
-- cutover keeps coverage state and resumable backfill anchors.
-- Renumber note: sibling lanes #627 and #629 both claim version 9; this
-- lane takes 10 and renumbers to the next free version if they land first.
ALTER TABLE wa_agent.messages ADD COLUMN IF NOT EXISTS provenance TEXT;
CREATE TABLE IF NOT EXISTS wa_agent.history_coverage (
  brand_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  oldest_message_id TEXT,
  oldest_message_at BIGINT,
  newest_message_at BIGINT,
  message_count INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'unknown',
  last_sync_at BIGINT,
  last_source TEXT,
  backfill_status TEXT NOT NULL DEFAULT 'idle',
  backfill_anchor_id TEXT,
  backfill_anchor_at BIGINT,
  backfill_batches INTEGER NOT NULL DEFAULT 0,
  backfill_fetched INTEGER NOT NULL DEFAULT 0,
  backfill_updated_at BIGINT,
  backfill_error TEXT,
  PRIMARY KEY (brand_id, chat_id)
);
CREATE INDEX IF NOT EXISTS idx_wa_history_coverage_state ON wa_agent.history_coverage (brand_id, state);
