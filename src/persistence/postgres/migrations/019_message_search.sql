-- Version 19. Cross-chat message search (#578): the Postgres mirror gets the
-- same Arabic-normalized retrieval the SQLite store runs over FTS5, so a
-- cutover keeps search working. Mirrors SQLite memory.core migration 16.
--
-- normalize_search_text is the SQL twin of the TypeScript pipeline
-- (src/domain/arabic-normalizer.ts normalizeForSearch): lowercase, alif
-- variants to bare alif, taa marbuta to haa, alif maksura to yaa, Arabic-Indic
-- digits to ASCII, tatweel and harakat stripped. Latin case folding follows
-- the database locale; the Arabic mappings are locale-independent. The
-- function is a single SELECT so the statement splitter in migrate.ts (which
-- forbids procedural blocks) keeps it whole.
CREATE OR REPLACE FUNCTION wa_agent.normalize_search_text(input text) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT regexp_replace(translate(lower(coalesce(input, '')), 'آأإٱةى٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹', 'ااااهي01234567890123456789'), E'[\u064B-\u065F\u0670\u0640]', '', 'g') $$;
-- The generated column re-derives on every insert and update (including the
-- importer's writes and later transcription updates), so the mirror never
-- carries a stale vector. to_tsvector('simple', ...) tokenizes the already
-- normalized text without a language stemmer double-guessing Arabic.
ALTER TABLE wa_agent.messages ADD COLUMN IF NOT EXISTS search_tsv tsvector GENERATED ALWAYS AS (to_tsvector('simple', wa_agent.normalize_search_text(coalesce(text, '') || ' ' || coalesce(transcription, '')))) STORED;
CREATE INDEX IF NOT EXISTS idx_wa_messages_search_tsv ON wa_agent.messages USING GIN (search_tsv);
-- Keyset paging and sender-filtered listing read in the same (timestamp, id)
-- total order the SQLite cursor uses.
CREATE INDEX IF NOT EXISTS idx_wa_messages_time_id ON wa_agent.messages (brand_id, timestamp DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_wa_messages_sender_time ON wa_agent.messages (brand_id, sender, timestamp DESC, id DESC);
