# FL-142: A Paging Benchmark That Measured a Cursor Nobody Used

- **Origin PR:** #745
- **Merged commit:** `bde9dfc`
- **Failure Class:** Measurement Fidelity / Test Harness
- **Truth State:** Confirmed root cause
- **Enforcement Rung:** Test
- **Primary Source:** `scripts/discovery-baseline.ts`

## Context
The #207 harness measures MCP discovery paging against a no-regression bar, and `MCP_TOOLS_PAGE_SIZE` needs a recorded default decision.

## What happened
The harness simulated flat paging over the advertised order. It did not measure #206's real cursors, so the numbers described a paging scheme the server does not implement, and the default page size had no recorded decision behind it.

## Observable symptom
A benchmark that passes while the real cursor contract is untested, and a configuration default nobody can justify.

## Impact
The measurement is the evidence for a performance claim. Measuring a simulation means the claim is about the simulation, and a regression in the real cursor path would show up nowhere until a customer hit it.

## Incorrect assumption
That paging over the advertised order is the same operation as paging with the server's cursors. A scope-bound cursor decides what the next page is, and its cost is the thing worth measuring.

## Root cause
Confirmed: the harness paged a simulated list rather than the server's own cursors, and the page-size default had no recorded decision.

## Why the architecture allowed it
The harness predated the cursor implementation, so it kept the flat model it was built on while the server moved to scope-bound cursors.

## Fix
1. The harness pages the 12 task fixtures through the server's own scope-bound cursors: full, read-only and reader scopes at page sizes 5, 10, 20 and 50.
2. It measures calls, bytes and per-page latency over the wire, checks the safety clauses of the no-regression bar (pick 4A) against the live server, and writes an AC-12 verdict.
3. `docs/architecture/discovery-baseline-207.json` and `.md` are regenerated from the measurement, and `src/mcp/discovery-cursor.ts` carries the page-size decision.

## Verification
`tests/discovery-baseline.test.ts` changes 51/4 against the new contract, and the baseline documents are regenerated.

## Prevention rule
A benchmark measures the contract the server actually implements, over the wire, and a default it depends on is recorded with the measurement.

## Reusable lesson
A harness that simulates the thing under test measures the simulation. When the implementation moves, the harness has to move with it, or it becomes a green light for a path nobody exercises.

## Related code
- `scripts/discovery-baseline.ts`
- `src/mcp/discovery-cursor.ts`

## Related tests
- `tests/discovery-baseline.test.ts`

## Status
Resolved
