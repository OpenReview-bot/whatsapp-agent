# FL-092: Retrieval Scoped to One Chat, and Derived Indexes That Drift

## Context
The external read surface over stored messages: `whatsapp_get_messages` (one chat, limit only), `whatsapp_search_chat_memory` (one chat, per-chat `MemoryStore.searchMemory`), and the enterprise search over consolidated memories. Mined from issue #578 (Day 4 of the whatsapp-agent inspiration program, against `lharries/whatsapp-mcp` `list_messages`/`get_message_context`).

## What happened
No surface could answer the most common retrieval an assistant is asked for — "find every message mentioning X across all chats last week, with context". Raw-message search required naming the chat first; there was no cursor, no sender/date/type filter, and no way to expand a hit into its surrounding conversation except a fold-scoped ±2 window. The only cross-chat search covered consolidated memories and folds, not verbatim messages with provenance, so an external agent either guessed the chat or gave up.

The fix builds one search core (`src/domain/message-search.ts`) over an FTS5 index maintained by the store, and the index discipline is the part worth recording: a derived index over customer text drifts in three directions at once unless each is closed — writes that bypass it, deletes that orphan it, and erasures that cannot address it.

```ts
// saveMessage is the single text write path, so it owns index maintenance,
// including a transcription merged in by the conflict update.
const stored = this.db.query('SELECT rowid, text, transcription FROM messages WHERE id = ?;').get(msg.id);
if (stored) this.indexMessageSearchRow(stored.rowid, msg.chatId, stored.text, stored.transcription ?? undefined);
```

```sql
-- Deletes need no cooperation from the deleter: the trigger fires for clear,
-- delete-chat, workspace reset, and data-subject erasure alike.
CREATE TRIGGER messages_search_fts_ad AFTER DELETE ON messages BEGIN
  DELETE FROM message_search_fts WHERE rowid = old.rowid;
END;
```

## Observable symptom
An external agent asked "what did customers say about the new product?" answers from one chat or from summarized memory, silently incomplete. Nothing errors; the retrieval just cannot see most of the store, and the owner cannot tell a complete answer from a lucky one.

## Impact
Cross-chat verbatim retrieval is the read an owner delegates most; without it every downstream answer (support triage, sales follow-up, dispute evidence) is built on whichever chat happened to be named. A derived index added carelessly would make it worse in the other direction: search that misses rows written before the index existed, keeps returning erased text, or pages by offset so concurrent inserts duplicate and skip hits.

## Incorrect assumption
That search is a per-chat feature because the conversation view is per-chat, and that an index is a read-side concern that can be bolted on without owning its write, delete, and erasure paths.

## Root cause
Confirmed: retrieval surfaces grew from the conversation UI's shape (open one chat, read its tail), so the store had no cross-chat query, no total order suitable for stable paging, and no indexed text column. The one existing search (`searchMemory`) fetched a bounded per-chat candidate set and ranked it in memory, a shape that cannot generalize across chats without an index.

## Why the architecture allowed it
Per-chat reads were sufficient for the coordinator's own context assembly, which is the consumer the store was built for. The external MCP surface inherited those same per-chat tools, so the missing cross-chat read only showed up when an outside agent — not the coordinator — asked the question.

## Fix
1. One search core with Arabic-normalized, stemmed tokens (the enterprise pipeline, so query behavior matches memory search), filters (chat, sender JID/phone, date range, direction, type, has-media), and keyset cursors over `(timestamp, id)` bound to their filter set by fingerprint — pages cannot drift under inserts or be replayed against other filters.
2. The FTS5 index is maintained at the single write path (`saveMessage`, including transcription merges), backfilled by migration, repaired on open for rows written by releases without it (the `knowledge_fts` pattern), and kept in step with deletions by an `AFTER DELETE` trigger. It carries `chat_id` unindexed so data-subject erasure addresses rows by contact, and it is inventoried as contact data, not exempted as bookkeeping.
3. Message-anchored context resolves by message id alone over the same `(timestamp, id)` total order, with typed not-found/ambiguous errors; the Postgres mirror reproduces the order and the normalization (migration 009, generated `search_tsv` + GIN).
4. Results are referenceable and provenance-tagged on every surface (MCP framed per #444/#581, REST verbatim for the owner's dashboard, dashboard search UI), and no read marks a chat read.

## Verification
- `bun test tests/message-search.test.ts tests/message-search-mcp.test.ts tests/message-search-api.test.ts tests/message-search-pg.test.ts`
- Fail-first: cross-chat queries, cursor paging, and context-by-id had no surface to call on the baseline; the suites pin filter composition, cursor stability under concurrent inserts, context edges, Arabic fixture pairs, operator-literal queries, index repair after an unindexed write, delete-trigger removal, and measured latency on a seeded corpus.
- PGlite parity: the same Arabic fixture pairs match through migration 009's normalized vector, and keyset order agrees with SQLite.

## Prevention rule
A derived index over contact data is maintained at the data's single write path, removed by trigger on every delete path, repaired for rows that predate it, and inventoried for erasure by a contact key it carries itself; retrieval paging uses a keyset cursor over a total order the mirror store can reproduce, never offsets.

## Reusable lesson
When a read surface mirrors the UI's shape, the questions the UI never asks become unanswerable everywhere. Scope retrieval by the question ("across all chats, last week, with context"), and treat any index built to answer it as contact data with a full lifecycle, not as a cache.

## Related code
- `src/domain/message-search.ts` (filter/cursor/anchor core, hit shaping, framing seam)
- `src/domain/db.ts` (migration 8 `message_search_index`, `searchMessages`, `getMessageContext`)
- `src/mcp/tools/message-search.ts`, `src/server/api.ts` (`/api/messages/search`, `/api/messages/:id/context`)
- `src/persistence/postgres/migrations/009_message_search.sql`
- `src/persistence/data-subject/inventory.ts` (`message_search_fts` contact entry)

## Related tests
- `tests/message-search.test.ts`
- `tests/message-search-mcp.test.ts`
- `tests/message-search-api.test.ts`
- `tests/message-search-pg.test.ts`
- `ui/tests/message-search-ui.test.mjs`

## Status
Resolved
