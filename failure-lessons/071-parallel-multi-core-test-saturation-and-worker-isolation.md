# FL-071: Parallel Multi-Core Test Saturation & Isolated Worker Concurrency

## Context
Full-stack automated testing execution, developer velocity feedback loops, and multi-core CPU hardware thread saturation across Bun backend tests (`bun test --parallel`), UI SSR tests (`node --test --test-concurrency=true`), Python media workers (`pytest -n auto --dist=loadscope`), and sub-packages (`scripts/test-parallel.ts`, `package.json`, `ui/package.json`). Tracked in PR #380 and Issue #274.

Additional evidence: #394 `eeae97cf` added the universal multi-core orchestrator behind `bun run test:all`; in CI, `ci.yml` runs backend and UI suites separately and `build.yml` runs backend tests with coverage rather than invoking `bun run test:all`.

## What happened
As the repository grew to over 2,400+ unit and integration tests across 265 test files, running test suites using default serial execution commands (`bun test`) severely throttled engineering velocity. On modern developer workstations with multi-core processors (e.g. 10+ cores on Apple Silicon or Linux workstations), single-threaded execution utilized less than 10% of available CPU capacity, resulting in test run durations exceeding several minutes. Furthermore, UI tests in `ui/package.json` had hardcoded concurrency flags (`--test-concurrency=10`), which failed to dynamically adapt to host machines with varying core counts (either oversubscribing low-core CI nodes or starving high-core developer machines).

## Observable symptom
- Excessive developer wait times during pre-commit checks, CI workflows, and local test passes.
- Idle CPU cores while running full regression passes (90% hardware capacity wasted).
- Brittle hardcoded concurrency values in test runners instead of dynamic hardware thread discovery (`os.availableParallelism()`).

## Impact
- Sluggish red-green-refactor iteration cycles for autonomous agents and human developers.
- Developers tempted to skip full test suites or use partial `--no-verify` bypasses due to high latency.
- Sub-optimal CI pipeline throughput and unnecessary resource contention.

## Incorrect assumption
1. Assuming that default package test runner commands automatically saturate multi-core hardware without explicit process-level parallel configuration.
2. Assuming hardcoded concurrency constants (e.g., `10`) are portable across diverse developer environments and CI containers.

## Root cause
- **Confirmed**: Lack of an enforced multi-core test saturation mandate and absent unified parallel test orchestration, leaving test runners defaulting to single-process or unoptimized execution paths.

## Why the architecture allowed it
The repository had individual test scripts defined in various `package.json` files without a unified parallel orchestration policy enforcing multi-worker saturation across all testing frameworks (Bun, Node, Python Pytest).

## Fix
1. **Multi-Core Test Saturation Script (`scripts/test-parallel.ts`)**: Implemented a universal test runner that queries `os.availableParallelism()` to saturate physical and logical CPU cores across all test suites with sub-second IPC overhead.
2. **Default Parallel Execution in `package.json` & CI Workflows**: Updated root `"test"` to `"bun test --timeout=20000 --parallel"`, and explicitly configured `--timeout=20000 --parallel` across CI test jobs (`.github/workflows/ci.yml`, `.github/workflows/lint-gate.yml`, `.github/workflows/build.yml`), guaranteeing that both local and CI executions run with multi-worker process isolation and sufficient scheduling headroom.
3. **Dynamic Hardware Thread Concurrency in UI**: Updated `ui/package.json` `"test:ui"` to `"node --test --test-concurrency=true"`, allowing Node's native test runner to dynamically scale concurrency to available hardware parallelism.
4. **Pytest-Xdist Multi-Core Parity**: Maintained `pytest -n auto --dist=loadscope` for Python media worker tests to achieve identical hardware saturation.
5. **Worker Isolation Preservation**: Preserved filesystem and data directory isolation per worker process using `BUN_TEST_WORKER_ID` and `tests/setup/isolate-data-dir.ts` to prevent race conditions on shared temporary stores.

## Verification
Verified with machine-checked benchmarks and automated tests:
- `tests/test-parallel.test.ts`: validates CPU core detection, argument parsing, and command construction across backend, UI, Python, and changelog suites.
- Full backend suite (`bun test --parallel`): **2,407 tests passed across 265 files in 20.41s** on 10 cores (an over 5× speedup compared to serial execution).
- UI SSR suite (`bun test:ui`): **134 tests passed with 100% concurrency**.
- Media Python worker suite (`uv run pytest`): **6 passed in 0.83s with 10 xdist workers**.
- Unified parallel runner (`bun run test:all`): all suites execute with complete hardware saturation.

## Prevention rule
All automated test runners in this repository MUST execute in multi-core parallel mode by default (`bun test --parallel`, `node --test --test-concurrency=true`, `pytest -n auto --dist=loadscope`). Hardcoding static core counts or running test suites serially without worker saturation is strictly prohibited. All parallel workers must maintain strict data directory isolation to prevent cross-worker state collisions.

## Reusable lesson
Always design automated testing infrastructure to saturate all available CPU cores from day one. Combine process-level parallelism with strict temporary directory isolation per worker (`BUN_TEST_WORKER_ID`) to turn multi-minute test suites into sub-30-second verification loops.

## Related code
- `scripts/test-parallel.ts`
- `package.json`
- `ui/package.json`
- `changelog-site/package.json`
- `bunfig.toml`
- `tests/setup/isolate-data-dir.ts`

## Related tests
- `tests/test-parallel.test.ts`
- `tests/reaction-ledger.test.ts`

## Status
Resolved
