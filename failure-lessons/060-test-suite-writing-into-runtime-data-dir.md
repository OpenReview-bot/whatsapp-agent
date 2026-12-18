# Failure Lesson: FL-060: Test Suite Writing Into the Runtime Data Folder

## Context

The backend test suite (`bun test`) and the runtime data folder resolved by `src/domain/data-dir.ts`. Tracked as issue #255 (WA-AUDIT-14).

Additional evidence: #325 `0a3fbb84` isolated `DATA_DIR` through `bunfig.toml` and `tests/setup/isolate-data-dir.ts` so `bun test` stops writing into `./data`, and #310 `21709217` kept the `changelog-site` tests out of the root run through `bunfig.toml` and `lint-gate.yml` so a clean clone no longer ends with one failure and one error.

## Observable symptom

After `bun test` in a working checkout, `./data` held dozens of `test-*` and `test_learning_*` folders plus a `learning` folder, next to the real `data/session` WhatsApp credentials. Fixed folder names such as `./data/test-memory-1` were reused across runs, so one run's state could leak into the next.

## Root cause

**Confirmed**. `resolveDataDir()` falls back to `./data` when `DATA_DIR` is unset, and nothing set `DATA_DIR` for tests. Seventeen test files also hard-coded `./data/...` paths, and stores that default to `resolveDataPath(...)` wrote there too.

## Fix

1. `bunfig.toml` preloads `tests/setup/isolate-data-dir.ts`, which points `DATA_DIR` at a fresh temp folder for the whole run and removes it in a global `afterAll`.
2. `tests/helpers/test-data-dir.ts` (`testDataDir(name)`) gives each test its own empty folder under that root; every hard-coded `./data/...` path now uses it.
3. CI fails if `./data` exists after the backend suite.

## Prevention rule

- **Rule**: "Tests never use relative `./data` paths: call `testDataDir(name)` or `:memory:`, and rely on the preload for any default path."
- **Enforcement Level**: `tests/test-data-isolation.test.ts` fails on a `./data/` literal under `tests/` or when `DATA_DIR` is not a temp folder; the CI step fails if `./data` appears.

## Related tests

- `tests/test-data-isolation.test.ts`
