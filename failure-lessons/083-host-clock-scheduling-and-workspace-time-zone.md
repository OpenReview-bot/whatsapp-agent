# FL-083: Scheduling Against the Host Clock Instead of the Workspace Time Zone

## Context
Time-of-day behaviour in the executive assistant and the agenda: quiet hours, employee working hours and digest times in `src/agent/team-coordinator/executive/ceo-settings.ts` and `followup-autopilot.ts`, plus calendar availability in the agenda slice. Mined from PR #341 (closes #244, landed `2760ce5`) and PR #554 (landed `358e37e`).

## What happened
`formatLocalSlot()` read `getHours()` and `getDate()` from `new Date(nowMs)`, which uses the process time zone. `CeoExecutiveSettings` had no time zone field and the Docker image sets no `TZ`, so the process ran in UTC and a Cairo or Riyadh workspace got nudges two to three hours off, including during the owner's quiet hours at night.

The helper that replaced it makes the zone an explicit input rather than an ambient property:

```ts
+/** Wall-clock parts of an instant in one time zone. */
+export interface ZonedSlot {
+  /** `YYYY-MM-DD` in the zone. */
+  dateKey: string;
+  /** `HH:MM` (24-hour) in the zone. */
+  hhmm: string;
+  hour: number;
+  minute: number;
+}
+
+/** True when `timeZone` is an IANA zone this runtime can format. */
+export function isValidTimeZone(timeZone: string): boolean {
+  if (!timeZone.trim()) return false;
+  try {
+    return new Intl.DateTimeFormat('en-US', { timeZone }).resolvedOptions().timeZone.length > 0;
+```

The agenda slice carried the same assumption in another form: ambiguous local times and incomplete calendar coverage were treated as free, so an appointment could be offered in a window that did not exist or was never returned.

## Observable symptom
Nudges at 01:30 local time for a 22:30 quiet-hour boundary. Digests firing in the wrong part of the day and then repeating or skipping because the slot key was computed in the wrong zone. Availability that looks open because the provider answered in a different zone.

## Impact
The assistant messages employees and the owner at night, which is the fastest way to lose trust in an automation. On the agenda side, a booking offered in a window that does not exist is a commitment the business cannot keep.

## Incorrect assumption
That the server's clock is the user's clock. The container is UTC, the workspace is not, and nothing in the settings named the zone the hours belonged to.

## Root cause
Confirmed: wall-clock semantics were taken from the process instead of from configuration. No settings field carried the workspace zone, so every hour comparison silently used the host's.

## Why the architecture allowed it
The executive settings model was built around hour integers with no zone attached, and the comparison code was written on a machine whose local time matched the owner's. The Docker image inherits UTC by default, so the defect only appears in the deployed shape.

## Fix
1. `CeoExecutiveSettings` holds an IANA time zone, validated by `isValidTimeZone`, and `src/domain/zoned-time.ts` provides the conversions so every hour check and the digest slot key are computed in that zone.
2. Quiet hours, employee working hours and digest times resolve through the same helper, so one configured zone decides every comparison (`timeZone` defaults to `null`, in which case `zonedSlot` falls back to the process-local clock until an operator configures a workspace zone).
3. The agenda slice refuses rather than guesses: ambiguous local times are errors, missing requested-range coverage is an error, and Microsoft requests are made in UTC with the range bounded.

## Verification
- `bun test --parallel tests/team-coordinator/executive-time-zone.test.ts tests/agenda-calendar-contract.test.ts`
- Fail-first: with `TZ=UTC` and a Cairo workspace, 22:30 falls inside quiet hours on the fixed tree and outside them on the baseline.
- The agenda contract test asserts that an ambiguous local time and an uncovered range are both rejected instead of returning "free".

## Prevention rule
Every time-of-day decision must resolve through an explicit IANA zone stored with the workspace settings, never through the process clock; an ambiguous local time is an error, never a default.

## Reusable lesson
A container's clock is an implementation detail, and it is usually UTC. Any feature that says "at 22:30" needs to store whose 22:30 it means, and the same rule covers the calendar data that feature consults.

## Related code
- `src/domain/zoned-time.ts` (`ZonedSlot`, `isValidTimeZone`)
- `src/agent/team-coordinator/executive/ceo-settings.ts`
- `src/agent/team-coordinator/executive/followup-autopilot.ts`
- `src/server/team-coordinator-executive-routes.ts`

## Related tests
- `tests/team-coordinator/executive-time-zone.test.ts`
- `tests/agenda-calendar-contract.test.ts`

## Status
Resolved
