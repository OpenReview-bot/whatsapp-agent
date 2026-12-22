-- Version 26. WhatsApp Status posts (#499): scheduled segment-audience posts
-- and their per-viewer delivery/view receipts. Mirrors SQLite
-- memory.status_posts migration 1 so a cutover keeps post history, the
-- claim lease state and the 24h visibility statistics.
CREATE TABLE IF NOT EXISTS wa_agent.status_posts (
  brand_id TEXT NOT NULL,
  id TEXT NOT NULL,
  kind TEXT NOT NULL,
  text TEXT NOT NULL,
  media_url TEXT,
  background_color TEXT,
  font BIGINT,
  audience_filter_json TEXT NOT NULL,
  status TEXT NOT NULL,
  scheduled_at BIGINT NOT NULL,
  posted_at BIGINT,
  expires_at BIGINT,
  native_message_id TEXT,
  audience_count BIGINT,
  failure_reason TEXT,
  revision BIGINT NOT NULL,
  claim_owner TEXT,
  claim_expires_at BIGINT,
  dispatch_started_at BIGINT,
  intent_id TEXT,
  created_by TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (brand_id, id)
);
CREATE INDEX IF NOT EXISTS idx_wa_status_posts_due ON wa_agent.status_posts (brand_id, status, scheduled_at);
CREATE INDEX IF NOT EXISTS idx_wa_status_posts_expiry ON wa_agent.status_posts (brand_id, status, expires_at);
CREATE INDEX IF NOT EXISTS idx_wa_status_posts_native ON wa_agent.status_posts (brand_id, native_message_id);
CREATE TABLE IF NOT EXISTS wa_agent.status_post_views (
  brand_id TEXT NOT NULL,
  post_id TEXT NOT NULL,
  viewer_jid TEXT NOT NULL,
  delivered_at BIGINT,
  viewed_at BIGINT,
  PRIMARY KEY (brand_id, post_id, viewer_jid)
);
CREATE INDEX IF NOT EXISTS idx_wa_status_post_views_post ON wa_agent.status_post_views (brand_id, post_id);
