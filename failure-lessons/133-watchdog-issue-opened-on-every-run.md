# FL-133: A Watchdog That Opened "Action Required" for an Up-to-Date Dependency

- **Origin PR:** #831
- **Merged commit:** `74f4bbe`
- **Failure Class:** Alerting / False Positive
- **Truth State:** Confirmed root cause
- **Enforcement Rung:** Check
- **Primary Source:** `scripts/baileys-watchdog.ts`

## Context
A scheduled watchdog watches upstream Baileys and opens an "Action Required" issue when the pinned version falls behind.

## What happened
The watchdog opened an issue whenever upstream master had any commit, even when the pinned version already equalled the latest npm release. `determineUpdateKind` returns `commits_ahead` whenever the ten fetched master commits are non-empty, which is nearly always, and `isAhead` was `updateKind !== 'none'`. So after each issue was closed, the next scheduled run opened a new one: #400, #753, #774 and #830, all for 7.3.0, which was already pinned and installed.

## Observable symptom
A recurring "Action Required" issue for a dependency that needs no action, recreated after every close.

## Impact
The alert is wrong every time, so the label stops meaning anything, and closing the issue is the only way to silence it until the next run. A real upstream change would arrive in the same stream as noise the owner has learned to dismiss.

## Incorrect assumption
That upstream having commits means the pin is behind. Upstream moves continuously; the question the watchdog exists to answer is whether a newer release exists than the one pinned.

## Root cause
Confirmed: `isAhead` was derived from `updateKind !== 'none'`, and `updateKind` is `commits_ahead` whenever the fetched commit list is non-empty, which does not imply a release.

## Why the architecture allowed it
The watchdog compared the pin against commits rather than against the published version, and nothing checked the latest npm release before opening an issue.

## Fix
1. The watchdog opens an issue only for a newer npm release than the pinned version (4 lines in `scripts/baileys-watchdog.ts`).
2. `tests/baileys-watchdog.test.ts` gains 35 lines covering the up-to-date case and the newer-release case.

## Verification
`tests/baileys-watchdog.test.ts` covers both directions.

## Prevention rule
An alert fires on the condition the owner would act on, checked against the source that decides it, and a scheduled alert re-derives its condition every run rather than from a proxy that is almost always true.

## Reusable lesson
An alert that fires on every run is worse than no alert: it trains the owner to dismiss the one that matters. Compare against the thing that would change the decision, not against a proxy that is always non-empty.

## Related code
- `scripts/baileys-watchdog.ts`

## Related tests
- `tests/baileys-watchdog.test.ts`

## Status
Resolved
