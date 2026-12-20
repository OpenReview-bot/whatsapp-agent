-- Version 12. Group join-request queue (#501 slice 3): the durable pending
-- approval queue with its generation fence and decision claims. Mirrors
-- SQLite groups.admin migration 3 so a cutover keeps pending requests and
-- any in-flight decision claim.
CREATE TABLE IF NOT EXISTS wa_agent.group_join_requests (
  brand_id TEXT NOT NULL,
  group_id TEXT NOT NULL,
  participant_jid TEXT NOT NULL,
  participant_lid TEXT,
  method TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  source TEXT NOT NULL DEFAULT 'poll',
  generation BIGINT NOT NULL DEFAULT 1,
  requested_at BIGINT NOT NULL,
  first_seen_at BIGINT NOT NULL,
  last_seen_at BIGINT NOT NULL,
  decided_at BIGINT,
  decision_action TEXT,
  last_error TEXT,
  claim_action TEXT,
  claim_generation BIGINT,
  claimed_at BIGINT,
  PRIMARY KEY (brand_id, group_id, participant_jid)
);
CREATE INDEX IF NOT EXISTS idx_wa_group_join_requests_group ON wa_agent.group_join_requests (brand_id, group_id, status, requested_at);
