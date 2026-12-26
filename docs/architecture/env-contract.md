# Operator environment contract

`.env.example` is the surface an operator works from when the product is installed for a customer. Every variable it publishes that the static consumption scan finds in `src/` or `ui/src/` has to be named somewhere a human can read: `README.md` or any markdown file under `docs/`. This page is the rule; `tests/env-contract.test.ts` is the gate that runs with the normal suite.

## What the check does

`bun run env:contract` reads `.env.example`, collects every published name (an assignment line, whether active or commented out, because the template's commented entries are the optional knobs an operator turns on), filters to names found by the static scan of `src/` and `ui/src/`, and looks for each name as a whole word across the README and `docs/`.

- A consumed published name that appears in a document passes.
- A consumed published name that appears nowhere fails unless it is already recorded in the baseline.
- Published names with no static reference in `src/` or `ui/src/` are reported as advice only and do not fail the gate.
- Matching is by whole word (`[A-Za-z0-9_]`), so a longer identifier never satisfies a shorter name.
- Variables the source reads but the template does not publish are internal and out of scope.
- The check reads the code as text, so a name built at runtime is invisible to it. The retention module builds `WA_RETENTION_<TABLE>_DELETE_DAYS` and its siblings from the table name (`src/persistence/retention-policy.ts`), so those published entries are reported as advice, never as gaps.

## The baseline

`docs/architecture/env-contract-baseline.json` records the published variables that are not documented yet. It may only shrink.

- A new published variable that the code reads and no document names fails the check. Document it before merging; `--update-baseline` refuses to add new gaps.
- A baselined variable that becomes documented fails the check until it is removed from the baseline, so the baseline cannot go stale.
- A baselined variable the template no longer publishes fails the check until the dead entry is removed.

After documenting a baselined variable, run `bun run env:contract -- --update-baseline` and commit the smaller baseline in the same PR.

## How to fix a gap

1. Read the code that consumes the variable to get its default, its valid range and what happens when it is unset. The template comment is not enough on its own.
2. Describe it where an operator will look: the endpoint and environment page for a server knob, or the feature page that owns it.
3. Name a secret and its purpose, never a value.
4. Run `bun run env:contract -- --update-baseline` and then `bun test tests/env-contract.test.ts`.

## Out of scope

- Variables that the source reads but the template does not publish.
- Secret values.
- A variable the UI build reads is documented with the UI build, still somewhere under `docs/`; the contract does not care which page.
