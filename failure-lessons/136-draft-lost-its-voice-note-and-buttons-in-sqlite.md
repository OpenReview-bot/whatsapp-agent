# FL-136: The Owner Approved a Voice Note and the Customer Got Text

- **Origin PR:** #816
- **Merged commit:** `3a647d6`
- **Failure Class:** Persistence Gap / Silent Downgrade
- **Truth State:** Confirmed root cause
- **Enforcement Rung:** Test
- **Primary Source:** `src/domain/draft-store.ts`

## Context
The moderator drafts replies. For a voice-note reply it sets `sendAsVoiceNote: true`, and it may attach an `interactive` prompt with buttons or a list. The owner approves the draft, and the approve route uses `Boolean(draft.sendAsVoiceNote)` when the request does not say `asVoice`.

## What happened
The `drafts` table had no column for either field. After the draft was read back from SQLite, both were gone, so the approve route read `sendAsVoiceNote` as false and the customer received plain text. The interactive buttons or list the moderator chose were dropped the same way.

## Observable symptom
An approved voice-note draft delivered as text, and buttons or a list missing from a reply the moderator designed.

## Impact
The owner approves one thing and the customer receives another. The loss is silent at every step: the draft looks right before it is stored, the approve route has no reason to suspect a missing field, and the customer just gets a different message.

## Incorrect assumption
That adding a field to the draft object persists it. A field with no column survives until the first read-back, which is after the owner has already reviewed it.

## Root cause
Confirmed: `drafts` had no `sendAsVoiceNote` and no `interactive` column, and the decoders did not carry them.

## Why the architecture allowed it
The draft store maps columns to fields by hand in two places, write and decode, and nothing checks that a field on the model has a column.

## Fix
1. `src/domain/db.ts` adds the two columns, and `src/domain/db-decoders.ts` and `src/domain/draft-store.ts` read and write them.
2. `tests/draft-voice-interactive-persistence.test.ts` (new, 80 lines) round-trips a draft with both fields set, and the existing tests that assert draft shapes are updated.

## Verification
`tests/draft-voice-interactive-persistence.test.ts` covers the round trip, and `tests/upgrade-from-v1.7.0.test.ts` covers the column addition on an existing database.

## Prevention rule
Every field on a persisted model has a column and a decoder, and a round-trip test covers the fields that change how the message is delivered rather than how it reads.

## Reusable lesson
A hand-written column map is a place where a new field disappears quietly. The test that catches it is the one that stores and reads back, not the one that builds the object.

## Related code
- `src/domain/draft-store.ts`
- `src/domain/db.ts`
- `src/domain/db-decoders.ts`

## Related tests
- `tests/draft-voice-interactive-persistence.test.ts`
- `tests/upgrade-from-v1.7.0.test.ts`

## Status
Resolved
