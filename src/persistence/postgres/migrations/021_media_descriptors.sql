-- Version 21. Media descriptors (#579): the durable per-message record that
-- makes lazy media retrieval by reference possible. Bytes live in the
-- content-hash cache, never in the database; retrieval_json carries the
-- transport retrieval material and is redacted from privacy exports.
-- Mirrors SQLite memory.core migration 18 so a cutover keeps re-download
-- possible for every stored message.
CREATE TABLE IF NOT EXISTS wa_agent.media_descriptors (
  brand_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  transport TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'available',
  mimetype TEXT,
  file_name TEXT,
  size_bytes BIGINT,
  width BIGINT,
  height BIGINT,
  duration_seconds BIGINT,
  sha256 TEXT,
  view_once BIGINT NOT NULL DEFAULT 0,
  unavailable_reason TEXT,
  thumbnail_sha256 TEXT,
  cached_sha256 TEXT,
  cached_bytes BIGINT,
  last_access_at BIGINT,
  retrieval_json TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (brand_id, chat_id, message_id)
);
CREATE INDEX IF NOT EXISTS idx_wa_media_descriptors_chat ON wa_agent.media_descriptors (brand_id, chat_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_wa_media_descriptors_cached ON wa_agent.media_descriptors (cached_sha256);
