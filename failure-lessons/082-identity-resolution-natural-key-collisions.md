# FL-082: Identity Resolution on Non-Unique or Unreachable Natural Keys

## Context
Two identity systems: the executive follow-up threads table in `src/agent/team-coordinator/executive/ceo-settings.ts`, and CRM contact identity in `src/crm/phone-normalization.ts`, `src/crm/crm-routes.ts`, `src/crm/csv.ts` and `src/identity/contact-directory.ts`. Mined from PR #397 (closes #250, landed `8860b06`), PR #514 (closes #414 and #448 L3), PR #530 (landed `56af5c7`), PR #561 (landed `11b6858`), PR #562 (landed `4cf9ff4`) and PR #424 (landed `10ce9e7`).

## What happened
`ceo_followup_threads` used `chat_id` as its SQLite primary key. When the CEO delegated a second task to the same employee, the upsert overwrote the existing row and silently lost active tasks, task summaries, nudge counters and timeline tracking. The migration that fixed it makes the key explicit:

```sql
+      CREATE TABLE IF NOT EXISTS ceo_followup_threads_v5 (
+        id TEXT PRIMARY KEY,
+        task_key TEXT NOT NULL UNIQUE,
```

with a backfill that generates `legacy-${chatId}-${createdAt}` keys for rows that had none.

On the CRM side, a contact filed before the work under the unreachable `010...@s.whatsapp.net` id could not be found by a later import of the same person, so the import created a second dossier; `POST /api/v1/contacts` looked up by canonical chatId only, so a legacy row got a second dossier beside it; and `normalizePhoneToChatId` took any string containing `@` as the contact id verbatim, so an import row of `bob@evil.example` filed a dossier no send could reach. Typed phones in Arabic-Indic, Persian or full-width digits were not normalised, and a malformed calling-code configuration silently fell back to the Egypt default.

## Observable symptom
A second task to the same employee erased the first. The same person appearing twice in the CRM with messages split across two dossiers. A contact row that exists in the UI but is unreachable by any send. A local number sent to the wrong country.

## Impact
Data loss on the executive side, and on the CRM side the worst kind of messaging error: the same customer treated as two people, or a message routed to a destination the owner never intended. Both stay silent until someone compares records.

## Incorrect assumption
That a natural key is unique, and that a stored identifier is reachable. `chat_id` is not unique per task, an internal id can outlive its address, and a string with an `@` is not necessarily a WhatsApp JID.

## Root cause
Confirmed: identity was inferred from whichever key happened to be at hand. A non-unique attribute became a primary key, a legacy address became the lookup key, and address syntax was accepted without validating the server component.

## Why the architecture allowed it
The executive tables were created inline around a per-chat model, so `chat_id` was the obvious key until multiple tasks per chat existed. The CRM importer was written before canonicalisation and kept its own lookup, so two code paths resolved the same person differently.

## Fix
1. Migration v5 `stable_task_identity`: `id TEXT PRIMARY KEY`, `task_key TEXT NOT NULL UNIQUE`, indexed `chat_id`, with a backfill that generates keys for existing rows; `createFollowUpTask` isolates tasks per delegation.
2. Contact lookup matches the normalised phone number in addition to the stored id, so a legacy dossier is found instead of duplicated.
3. `normalizePhoneToChatId` canonicalises only direct phone numbers and phone JIDs and keeps group and LID addresses opaque; a legacy identity conflict is surfaced rather than written under a stale address or silently merged.
4. Localized digits are normalised, an explicitly malformed calling-code configuration refuses local destinations instead of assuming a default, and international optional-trunk notation is refused rather than silently corrected.
5. Duplicate candidates are shown to a verified owner read-only, distinguished from proof, with no merge, link or backfill.

## Verification
- `bun test --parallel tests/team-coordinator/ceo-multi-task-isolation.test.ts tests/crm/phone-normalization.test.ts tests/crm/crm-store-and-routes.test.ts tests/owner-identity-review.test.ts`
- Fail-first: delegating two tasks to one employee lost the first before the migration; importing the same person twice under a legacy id produced two dossiers; `bob@evil.example` was accepted as a contact id.
- The upgrade path is covered by `tests/migration-matrix.test.ts`, which builds a store at every earlier version and asserts it reaches the current schema.

## Prevention rule
Never key a table on an attribute that is not unique to the entity, never resolve a person by a stored identifier without also matching the canonicalised address, and validate the server component of an address before accepting it as a destination.

## Reusable lesson
Identity is a resolution problem, not a column type. Decide the canonical key for a person once, make every path use it, and treat a legacy identifier as a conflict to surface rather than a synonym to assume.

## Related code
- `src/agent/team-coordinator/executive/ceo-settings.ts` (`ceo_followup_threads_v5`, `task_key`)
- `src/crm/phone-normalization.ts`
- `src/crm/crm-routes.ts`
- `src/crm/csv.ts`
- `src/identity/contact-directory.ts`

## Related tests
- `tests/team-coordinator/ceo-multi-task-isolation.test.ts`
- `tests/crm/phone-normalization.test.ts`
- `tests/crm/crm-store-and-routes.test.ts`
- `tests/owner-identity-review.test.ts`
- `tests/migration-matrix.test.ts`

## Status
Resolved
