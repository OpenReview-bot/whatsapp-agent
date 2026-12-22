-- Version 31. Chatwoot bridge final remainders (#504): multi-inbox
-- routing and group/LID/snooze toggles on settings, per-mapping inbox
-- custody and snooze expiry. Mirrors SQLite chatwoot migration 3 so a
-- cutover keeps routing and snooze state intact.
ALTER TABLE wa_agent.chatwoot_settings ADD COLUMN IF NOT EXISTS inbox_routes_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE wa_agent.chatwoot_settings ADD COLUMN IF NOT EXISTS group_mirror BIGINT NOT NULL DEFAULT 0;
ALTER TABLE wa_agent.chatwoot_settings ADD COLUMN IF NOT EXISTS lid_mirror BIGINT NOT NULL DEFAULT 1;
ALTER TABLE wa_agent.chatwoot_settings ADD COLUMN IF NOT EXISTS snooze_sync BIGINT NOT NULL DEFAULT 1;
ALTER TABLE wa_agent.chatwoot_mappings ADD COLUMN IF NOT EXISTS inbox_id BIGINT;
ALTER TABLE wa_agent.chatwoot_mappings ADD COLUMN IF NOT EXISTS snooze_until BIGINT;
CREATE INDEX IF NOT EXISTS idx_wa_chatwoot_mappings_snooze ON wa_agent.chatwoot_mappings (brand_id, snooze_until);
-- Media metadata parity (#584): voice/file sends keep kind, mimetype, file
-- name, size, duration and waveform presence on the message record; bytes
-- stay out. Mirrors SQLite memory.core migration 11 so a cutover keeps
-- media bubbles intact.
ALTER TABLE wa_agent.messages ADD COLUMN IF NOT EXISTS media_kind TEXT;
ALTER TABLE wa_agent.messages ADD COLUMN IF NOT EXISTS media_mimetype TEXT;
ALTER TABLE wa_agent.messages ADD COLUMN IF NOT EXISTS media_file_name TEXT;
ALTER TABLE wa_agent.messages ADD COLUMN IF NOT EXISTS media_size_bytes BIGINT;
ALTER TABLE wa_agent.messages ADD COLUMN IF NOT EXISTS duration_seconds DOUBLE PRECISION;
ALTER TABLE wa_agent.messages ADD COLUMN IF NOT EXISTS waveform_present BIGINT;
