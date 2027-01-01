# FL-106: Phone Numbers Embedded in CLI Chat IDs Defeated the No-Numbers Claim

- **Origin PR:** #1141
- **Merged commit:** `0132f9c`
- **Failure Class:** AppSec / Privacy & Identifier Leakage
- **Truth State:** Confirmed root cause
- **Enforcement Rung:** Check
- **Primary Source:** `src/cli-phone-mask.ts`

## Context
Operator CLI reads (`bun run cli chats list|search`, `messages search`), part of the offline-inspection work #1060. Source: PR #1141, "feat(cli): mask phone numbers in chats and messages output" (merged 2026-12-31). Labelled a feature; the body evidences a live privacy leak, so it is recorded as a failure lesson.

## What happened
The commands said they showed no phone numbers, but a person's chat id is their number (`201001234567@s.whatsapp.net`), and a chat with no saved name showed the number as its name. Full customer numbers were printed in both text and `--json` output.

## Observable symptom
A surface documented as number-free emits full phone numbers inside composite identifiers and fallback display names.

## Impact
Customer phone numbers leak into terminal scrollback, support transcripts, and any tooling consuming the CLI JSON — exactly the exposure the offline-inspection design (#1060) exists to bound. Compare FL-087 (unredacted identifiers in logs).

## Incorrect assumption
That omitting a dedicated phone field means no phone number is shown. The identifier itself embeds the number, and the display-name fallback re-derives it.

## Root cause
Confirmed by the PR: projections (`projectChat` / `projectMessage`) passed chat ids and names through unmasked; masking was designed at the field level while the PII lived inside an identifier and a fallback.

## Why the architecture allowed it
Chat ids are treated as opaque keys throughout the system, so no layer owned the question "what does this id reveal when printed?" The no-numbers claim was asserted in prose, never asserted in a test over the rendered output.

## Fix
List and search output keeps the last four digits and hides the rest (`••••••••4567@s.whatsapp.net`) in text and `--json`; a name that is only a number is masked the same way (`src/cli-phone-mask.ts`; `projectChat` / `projectMessage` take an optional `showPhones`). `--show-phones` is the explicit opt-in when the operator needs full numbers (e.g. to pass one to `--chat`). Group ids and `@lid` ids carry no number and are unchanged.

## Verification
- `bun test tests/cli-phone-mask.test.ts tests/cli-read-commands.test.ts tests/inspection-snapshot.test.ts` (existing inspection test now expects the masked id); full suite through the pre-push hook.

## Prevention rule
Mask at the projection boundary, including identifiers that embed the secret and fallback fields that can re-derive it; full values require an explicit opt-in flag (`--show-phones`). Any "shows no X" claim gets a test over the rendered output, text and JSON alike.

## Reusable lesson
PII hides inside composite identifiers and display fallbacks, not only in fields named after it. Audit what an identifier reveals when printed before claiming a surface is clean, and make unmasking an explicit, greppable opt-in.

## Related code
- `src/cli-phone-mask.ts`
- `src/cli-read-commands.ts` (`projectChat`, `projectMessage`)

## Related tests
- `tests/cli-phone-mask.test.ts`
- `tests/cli-read-commands.test.ts`, `tests/inspection-snapshot.test.ts`

## Status
Resolved
