# File size policy

Runtime source files in `src/` and `ui/src/` stay small enough to review and change safely. This is the rule for every PR, written for people and for coding agents.

## Limits

| What | Limit | Effect |
|---|---|---|
| A runtime file | 400 code lines | Target. Over it, `check:file-size` prints a warning. |
| A runtime file | 600 code lines | Maximum. Over it, the required "TypeScript, Oxlint & UI Gate" check fails. |
| A function or method | 80 code lines | Target. `bun run check:file-size -- --verbose` lists the ones over it. |

A code line is a line that is not blank and not only a comment. The count comes from oxlint's `max-lines` and `max-lines-per-function` with `skipBlankLines` and `skipComments`, so it matches the linter.

## What is exempt

- Tests (`*.test.ts`, `*.spec.ts`, and anything under a `tests/` or `__tests__/` folder).
- Declaration files (`*.d.ts`).
- Database migrations (anything under a `migrations/` folder).
- Generated files: the first lines say so, for example "Do not edit by hand" or `@generated`.
- Type-only files: every top-level statement is an interface, a type alias, or a type-only import or export.

## Files that were already too big

When the policy landed, 64 runtime files were over 600 code lines. They are listed in `scripts/file-size-baseline.json` with the count they had then. Each of them:

- may shrink, and should, as issue #270 splits them by responsibility;
- may not grow: a PR that adds even one code line to a baselined file fails the check.

After a PR shrinks a baselined file, run `bun run check:file-size -- --update-baseline` and commit the lowered baseline in the same PR, so the new size becomes the new ceiling. The script only lowers or removes entries; it never raises one, and a new file is never added to the baseline. A file that needs more room gets split.

## How to split a file

Split along responsibilities, one concern per module, and keep the old module's public exports working (re-export or delegate) so callers don't change in the same PR. Move code verbatim first, in its own commit, and fix anything found during the move in a separate commit or PR. Each commit should build and pass tests on its own.

## Commands

```sh
bun run check:file-size                         # the CI check
bun run check:file-size -- --verbose            # also list functions over 80 lines
bun run check:file-size -- --update-baseline    # lower baseline entries that shrank
```
