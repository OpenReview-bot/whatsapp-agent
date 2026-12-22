-- Version 25. WhatsApp verification cache (#493): proven onWhatsApp verdicts
-- per canonical phone number, with positive/negative TTL expiries and the
-- captured LID. Mirrors SQLite whatsapp.verification migration 1 so a
-- cutover keeps the cache instead of re-verifying every contact.
CREATE TABLE IF NOT EXISTS wa_agent.whatsapp_verification (
  brand_id TEXT NOT NULL,
  phone_digits TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  status TEXT NOT NULL,
  lid_jid TEXT,
  source TEXT NOT NULL,
  checked_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  check_count INTEGER NOT NULL DEFAULT 0,
  last_attempt_at BIGINT,
  last_error_class TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (brand_id, phone_digits)
);
CREATE INDEX IF NOT EXISTS idx_wa_whatsapp_verification_chat ON wa_agent.whatsapp_verification (brand_id, chat_id);
CREATE INDEX IF NOT EXISTS idx_wa_whatsapp_verification_status_expiry ON wa_agent.whatsapp_verification (brand_id, status, expires_at);
CREATE INDEX IF NOT EXISTS idx_wa_whatsapp_verification_lid ON wa_agent.whatsapp_verification (brand_id, lid_jid);
