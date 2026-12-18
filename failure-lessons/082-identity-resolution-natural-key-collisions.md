# FL-082: Identity Resolution on Non-Unique or Unreachable Natural Keys

## Context
Two identity systems: the executive follow-up threads table in `src/agent/team-coordinator/executive/ceo-settings.ts`, and CRM contact identity in `src/crm/phone-normalization.ts`, `src/crm/crm-routes.ts`, `src/crm/csv.ts` and `src/identity/contact-directory.ts`. Mined from closed PRs #397 (closes #250), #514 (closes #414, plus #448 L3), #530, #561, #562, and #424.

## What happened
1. `ceo_followup_threads` used `chat_id` as its SQLite primary key. When the CEO delegated a second task to the same employee, `upsertFollowUpThread` overwrote the existing row, silently losing active tasks, task summaries, nudge counters and timeline tracking.
2. A contact filed before the CRM work under the unreachable `010...@s.whatsapp.net` id the old importer produced could not be found by a later import of the same person, so the import created a second dossier. `POST /api/v1/contacts` had the same blind spot: it looked up by canonical chatId only, so a legacy row got a second dossier beside it.
3. `normalizePhoneToChatId` took any string containing `@` as the contact id verbatim, so an import row of `bob@evil.example` filed a dossier that no send could ever reach.
4. Typed phones in Arabic-Indic, Persian or full-width digits were not normalised, and a malformed calling-code configuration silently fell back to the Egypt default rather than refusing the destination.

## Observable symptom
A second task to the same employee erased the first. The same person appearing twice in the CRM, with messages split across two dossiers. A contact row that exists in the UI but is unreachable by any send. A local number sent to the wrong country.

## Impact
Data loss on the executive side, and on the CRM side the worst kind of messaging error: the same customer treated as two people, or a message routed to a destination the owner never intended. Both are silent until someone compares records.

## Incorrect assumption
That a natural key is unique, and that a stored identifier is reachable. `chat_id` is not unique per task, an internal id can outlive its address, and a string with an `@` is not necessarily a WhatsApp JID.

## Root cause
Confirmed: identity was inferred from whichever key happened to be at hand. A non-unique attribute became a primary key, a legacy address became the lookup key, and address syntax was accepted without validating the server component.

## Why the architecture allowed it
The executive tables were created inline with `CREATE TABLE IF NOT EXISTS` around a per-chat model, so `chat_id` was the obvious key until multiple tasks per chat existed. The CRM importer was written before canonicalisation existed and kept its own lookup, so two code paths resolved the same person differently.

## Fix
1. Migration v5 `stable_task_identity`: `id TEXT PRIMARY KEY`, `task_key TEXT NOT NULL UNIQUE`, indexed `chat_id`, with a migration that copies existing rows and generates keys (#397). `createFollowUpTask` isolates tasks per delegation.
2. `findDuplicate` and the create route match on the normalised phone number, not only on the stored id, so a legacy dossier is found instead of duplicated (#514).
3. `normalizePhoneToChatId` canonicalises only direct phone numbers and phone JIDs and keeps group and LID addresses opaque. A legacy identity conflict is surfaced rather than written under a stale address or silently merged (#530).
4. Localized digits are normalised, an explicitly malformed calling-code configuration refuses local destinations instead of assuming a default, and international optional-trunk notation is refused rather than silently corrected (#561).
5. Duplicate candidates are shown to a verified owner read-only, with candidates clearly distinguished from proof and no merge, link or backfill (#562).

## Verification
- `bun test --parallel tests/team-coordinator/ceo-multi-task-isolation.test.ts tests/crm/phone-normalization.test.ts tests/crm/crm-store-and-routes.test.ts tests/owner-identity-review.test.ts`
- Fail-first: delegating two tasks to one employee lost the first before the migration; importing the same person twice under a legacy id produced two dossiers; `bob@evil.example` was accepted.
- The upgrade path is covered by `tests/migration-matrix.test.ts`, which builds a store at every earlier version and asserts it reaches the current schema.

## Prevention rule
Never key a table on an attribute that is not unique to the entity, never resolve a person by a stored identifier without also matching the canonicalised address, and validate the server component of an address before accepting it as a destination.

## Reusable lesson
Identity is a resolution problem, not a column type. Decide the canonical key for a person once, make every path use it, and treat a legacy identifier as a conflict to surface rather than a synonym to assume.

## Related code
- `src/agent/team-coordinator/executive/ceo-settings.ts`
- `src/crm/phone-normalization.ts`
- `src/crm/crm-routes.ts`
- `src/crm/csv.ts`
- `src/identity/contact-directory.ts`

## Related tests
- `tests/team-coordinator/ceo-multi-task-isolation.test.ts`
- `tests/crm/phone-normalization.test.ts`
- `tests/crm/crm-store-and-routes.test.ts`
- `tests/owner-identity-review.test.ts`

## Status
Resolved
