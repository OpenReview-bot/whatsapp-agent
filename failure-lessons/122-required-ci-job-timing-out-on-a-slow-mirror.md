# FL-122: A Required Test Job That Failed Because a Mirror Was Slow

- **Origin PR:** #979
- **Merged commit:** `ddc9d4b`
- **Failure Class:** CI Reliability / Flaky Gate
- **Truth State:** Confirmed root cause
- **Enforcement Rung:** Structure
- **Primary Source:** `.github/workflows/ci.yml`

## Context
The test job installs ffmpeg and webp before it runs. The "Install System Media Utilities" step had a three minute cap and downloaded both packages from the Ubuntu mirror on every run.

## What happened
When the Azure mirror was slow, the step hit its cap and failed the required test job. It did so on #966 and #968, on changes that had nothing to do with media.

## Observable symptom
A required check failing on a download timeout, blocking merges for reasons unrelated to the change under review.

## Impact
Every pull request pays for the mirror's worst day, and the failure teaches the team to re-run instead of reading the result, which is how a real failure gets waved through later.

## Incorrect assumption
That a network step inside a required job is as reliable as the code it tests. The cap was set for the good case, and the job had no way to avoid downloading at all.

## Root cause
Confirmed: the step downloaded on every run with a cap tighter than a slow mirror needs, and nothing reused a previous download.

## Why the architecture allowed it
The install was written as a straight line in the workflow with no cache and a fixed timeout, so its cost and its failure mode were both decided per run.

## Fix
1. The downloaded packages are kept in a GitHub Actions cache keyed by the runner image, built from `ImageOS`, `ImageVersion` and the machine type, and restored with the same pinned `actions/cache` version the repo already uses.
2. A cold run on a slow mirror gets 8 minutes, still inside the job's 20.
3. Both `ci.yml` and `lint-gate.yml` carry the change, so the two gates cannot drift.

## Verification
Both workflow files change 16/3, and later runs install from `~/.cache/apt-media` without downloading.

## Prevention rule
A required job never depends on a fresh network download it could have cached, and its timeout covers the slow case rather than the typical one.

## Reusable lesson
A flaky gate is a trust problem before it is a performance problem: once people learn to re-run a red check, they stop reading it. Cache what is static, and size the timeout for the day the network is bad.

## Related code
- `.github/workflows/ci.yml`
- `.github/workflows/lint-gate.yml`

## Related tests
- Not applicable: the change is in the CI configuration that runs the tests.

## Status
Resolved
