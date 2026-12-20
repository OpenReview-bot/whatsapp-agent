-- Version 11. Chatwoot bridge final remainders (#504): multi-inbox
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
