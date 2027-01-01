# FL-103: A Feature That Is Simply Not Turned On Shown as a Red API Error

- **Origin PR:** #1068
- **Merged commit:** `684ad84`
- **Failure Class:** Error Presentation / Setup State
- **Truth State:** Confirmed root cause
- **Enforcement Rung:** Check
- **Primary Source:** `ui/src/components/AgendaPage.tsx`

## Context
The owner's cockpit ships in more than one profile, and `CORE_MINIMAL` does not include the agenda routes. Agenda is still reachable in the UI.

## What happened
Opening Agenda on such an install produced a red "API endpoint not found" banner and then an empty state instructing the owner to "Publish working hours through the agenda API to start booking." The owner was told, in error styling, that something was broken, and then given an instruction they cannot carry out.

## Observable symptom
A red banner reading like a fault, followed by an empty state that tells a non-technical owner to call an API.

## Impact
The owner reads a working install as broken and goes looking for a fault that does not exist. The advice is worse than silence: it describes an action that is not available to them.

## Incorrect assumption
That a 404 from the first load means a fault. In a product with profiles, a 404 on a feature route means the feature is off in this setup, which is a normal state.

## Root cause
Confirmed: `AgendaPage` treated every load failure the same, and the empty state was written for an install where the agenda is on but empty.

## Why the architecture allowed it
The page had one error path and one empty state. Nothing in the UI knew which profile it was running under, so the only signal available was the status code itself.

## Fix
1. `AgendaPage` keeps an `unavailable` flag set only when the initial load fails with `ApiError` status 404, and renders a calm notice instead of the error banner: the agenda is not turned on in this setup, and bookings and working hours appear once it is on.
2. The Arabic string says the same thing in the owner's language.
3. The empty state for an agenda that is on but has no services yet now tells the owner working hours are added during setup, so ask whoever set the app up.
4. Every other load error still shows as before.

## Verification
`ui/tests/browser/states.browser.ts` gains 13 lines covering the not-turned-on notice, and `ui/src/components/agenda.css` carries the styling for it.

## Prevention rule
A feature route that can be absent by configuration treats a 404 on its first load as a setup state with its own calm copy, and every other status stays an error.

## Reusable lesson
An owner cannot tell "not enabled" from "broken" unless the product says which. Copy that asks a non-technical owner to call an API is a sign the state was never designed, only the error was.

## Related code
- `ui/src/components/AgendaPage.tsx`
- `ui/src/components/agenda.css`

## Related tests
- `ui/tests/browser/states.browser.ts`

## Status
Resolved
