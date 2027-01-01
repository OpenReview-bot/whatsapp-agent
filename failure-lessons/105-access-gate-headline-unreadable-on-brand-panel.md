# FL-105: A Global Heading Rule Left the Access Gate Headline at 3.1:1 Contrast

- **Origin PR:** #1053
- **Merged commit:** `2771580`
- **Failure Class:** Visual Accessibility / Token Discipline
- **Truth State:** Confirmed root cause
- **Enforcement Rung:** Test
- **Primary Source:** `ui/src/components/owner-access.css`

## Context
The owner access gate shows a large headline on the green brand panel, in English and Arabic. The UI has a design-token set (`--fy-*`) that carries the panel's own colours.

## What happened
A global `:where(h1)` rule set headings to the dark foreground, which overrode the panel's own colour. The headline rendered near-black `#18181B` on `#047857`, about 3.1:1, while the rest of the panel's text was light. The rule's low specificity was the point, yet it still beat the component because the component never set the colour at all.

## Observable symptom
One dark headline on an otherwise light-text green panel, in both locales, failing the contrast the rest of the panel meets.

## Impact
The first thing an owner sees when they sign in is the least readable text on the screen, and it fails contrast in the direction that matters most: large text that is supposed to carry the page.

## Incorrect assumption
That a low-specificity global rule is harmless. `:where()` removes specificity, but it still applies to any property the component leaves unset.

## Root cause
Confirmed: the headline inherited the global heading colour because `owner-access.css` set no colour of its own for it, and the panel's token was never applied.

## Why the architecture allowed it
The panel's text colour lived in tokens that the component used for body copy but not for the heading. Nothing tied a heading inside a coloured panel to that panel's on-colour token.

## Fix
1. The headline uses `var(--fy-on-primary)`, which is white on `#047857`, about 5.7:1, and matches the panel.
2. `ui/tests/fernly-tokens.test.mjs` gains 11 lines asserting the headline's colour, so the token can no longer be dropped silently.

## Verification
The PR records the new check failing on main (6 pass, 1 fail) and passing with the fix (7/7), `bun run build` ok, and a Chromium check of the cockpit fixture at 1440×900 in English and Arabic.

## Prevention rule
A heading inside a coloured surface sets its own colour from that surface's on-colour token, and the token test asserts it, because a global heading rule will otherwise reach it.

## Reusable lesson
A global reset with low specificity still wins wherever a component is silent. When text sits on a brand surface, the component must name its colour, and the test that protects it is a token assertion rather than a screenshot.

## Related code
- `ui/src/components/owner-access.css`

## Related tests
- `ui/tests/fernly-tokens.test.mjs`

## Status
Resolved
