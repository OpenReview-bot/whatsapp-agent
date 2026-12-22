-- Version 20. Sender index (#582): contact-centric retrieval reads messages
-- by sender (group participation, last interaction). Mirrors SQLite
-- memory.core migration 17 so a cutover keeps the sender queries indexed.
CREATE INDEX IF NOT EXISTS idx_wa_messages_sender_time ON wa_agent.messages (brand_id, sender, timestamp DESC, id DESC);
