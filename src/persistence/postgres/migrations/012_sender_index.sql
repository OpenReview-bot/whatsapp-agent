-- Version 12. Sender index (#582): contact-centric retrieval reads messages
-- by sender (group participation, last interaction). Mirrors SQLite
-- memory.core migration 12 so a cutover keeps the sender queries indexed.
CREATE INDEX IF NOT EXISTS idx_wa_messages_sender_time ON wa_agent.messages (brand_id, sender, timestamp DESC, id DESC);
