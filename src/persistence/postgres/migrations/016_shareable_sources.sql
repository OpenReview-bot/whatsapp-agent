-- Version 16. Shareable sources (#622): share drafts keep their configured
-- source id, and inbound location pins / contact cards keep their typed
-- payloads beside the summary text. Mirrors SQLite memory.core migration 12
-- so a cutover keeps draft approvals and cockpit bubbles intact.
ALTER TABLE wa_agent.drafts ADD COLUMN IF NOT EXISTS share_selection TEXT;
ALTER TABLE wa_agent.messages ADD COLUMN IF NOT EXISTS location_json TEXT;
ALTER TABLE wa_agent.messages ADD COLUMN IF NOT EXISTS contact_json TEXT;
