-- Version 9. Chat-list discovery (#585): normalized name sort key and
-- discovery search blob on chats, mirroring SQLite memory.core migration 8.
-- Values are maintained by the application (Arabic+Latin normalization is
-- not expressible portably in SQL); the backfill below only seeds the sort
-- key from the raw name so pre-existing rows stay pageable before their
-- next application write refreshes both columns.
ALTER TABLE wa_agent.chats ADD COLUMN IF NOT EXISTS name_sort TEXT NOT NULL DEFAULT '';
ALTER TABLE wa_agent.chats ADD COLUMN IF NOT EXISTS search_text TEXT NOT NULL DEFAULT '';
UPDATE wa_agent.chats SET name_sort = lower(name) WHERE name_sort = '';
CREATE INDEX IF NOT EXISTS idx_wa_chats_name_sort ON wa_agent.chats (brand_id, name_sort, id);
CREATE INDEX IF NOT EXISTS idx_wa_chats_unread_activity ON wa_agent.chats (brand_id, unread_count DESC, last_timestamp DESC, id);
CREATE INDEX IF NOT EXISTS idx_wa_chats_group_activity ON wa_agent.chats (brand_id, is_group, last_timestamp DESC, id);
