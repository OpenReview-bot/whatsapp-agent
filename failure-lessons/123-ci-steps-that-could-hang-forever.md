# FL-123: A CI Step That Could Hang, With No Timeout Above It

- **Origin PR:** #967
- **Merged commit:** `8e1a121`
- **Failure Class:** CI Reliability / Unbounded Wait
- **Truth State:** Confirmed root cause
- **Enforcement Rung:** Structure
- **Primary Source:** `.github/workflows/ci.yml`

## Context
The workflows install media utilities with `apt-get` and run on every push and pull request.

## What happened
Run `52324043581` sat for more than eleven minutes on "Install System Media Utilities" with nothing to stop it: `apt-get` had no acquire timeout, no retry limit and no non-interactive setting, the step had no `timeout-minutes`, and the job had none either. Stale queued runs also kept their runner slots, because no workflow had a `concurrency` group.

## Observable symptom
A job stuck on a download for ten minutes or more, and queued runs of superseded commits holding capacity while they wait.

## Impact
Every pull request queues behind work that will never finish, and the queue keeps growing because the runs that should have been cancelled are still waiting for runners.

## Incorrect assumption
That a step which usually finishes in seconds cannot hang. A network command without an acquire timeout waits as long as the peer keeps the connection open, and nothing above it imposes a limit.

## Root cause
Confirmed: no timeout on the step or the job, no acquire settings on `apt-get`, and no concurrency group on any workflow.

## Why the architecture allowed it
The workflows were written as sequences of steps with defaults, and GitHub's default job timeout is six hours, which is not a bound anyone would choose.

## Fix
1. `ci.yml` and `lint-gate.yml`: guard `apt-get` behind `command -v cwebp && command -v ffmpeg`, add `DEBIAN_FRONTEND=noninteractive`, `--no-install-recommends`, `Acquire::http::Timeout=15`, `Acquire::Retries=3`, and `timeout-minutes: 3` on the step.
2. `ci.yml`, `build.yml`, `docs.yml`, `security-audit.yml` and `openreview.yml` add `concurrency` with `cancel-in-progress: true`, so a new push cancels the stale run.
3. All six workflows get explicit `timeout-minutes` between 10 and 20 on every job.

## Verification
All six workflow files change; the run that motivated the PR is named in it.

## Prevention rule
Every CI step that touches the network has its own timeout and retry bound, every job has an explicit timeout, and every workflow cancels superseded runs through a concurrency group.

## Reusable lesson
A job with no timeout is a job that can wait forever, and the platform's default is long enough that nobody notices until a queue forms. Bounds are cheap; a stuck runner blocks everyone.

## Related code
- `.github/workflows/ci.yml`
- `.github/workflows/lint-gate.yml`
- `.github/workflows/build.yml`
- `.github/workflows/docs.yml`
- `.github/workflows/security-audit.yml`
- `.github/workflows/openreview.yml`

## Related tests
- Not applicable: the change is in the CI configuration that runs the tests.

## Status
Resolved
