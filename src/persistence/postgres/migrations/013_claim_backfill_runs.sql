-- Version 13. Claim-gate backfill runs (#320): the audit ledger of the
-- historical claim-trace backfill (counts only, plus the resume cursor).
-- Mirrors SQLite memory.core migration 13 so a cutover keeps the record
-- of what the backfill paired, refused, and left unpaired.
CREATE TABLE IF NOT EXISTS wa_agent.claim_backfill_runs (
  brand_id TEXT NOT NULL,
  id TEXT NOT NULL,
  actor TEXT NOT NULL,
  dry_run INTEGER NOT NULL,
  started_at BIGINT NOT NULL,
  finished_at BIGINT NOT NULL,
  batch_size INTEGER NOT NULL,
  cursor TEXT,
  next_cursor TEXT,
  done INTEGER NOT NULL,
  counts_json TEXT NOT NULL,
  PRIMARY KEY (brand_id, id)
);
CREATE INDEX IF NOT EXISTS idx_wa_claim_backfill_runs_started ON wa_agent.claim_backfill_runs (brand_id, started_at DESC);
