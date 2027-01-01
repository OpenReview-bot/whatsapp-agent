# FL-124: One Workflow on macos-latest While Eleven Others Used ubuntu-latest

- **Origin PR:** #964
- **Merged commit:** `c1e0b43`
- **Failure Class:** CI Reliability / Runner Starvation
- **Truth State:** Confirmed root cause
- **Enforcement Rung:** Structure
- **Primary Source:** `.github/workflows/build.yml`

## Context
Twelve workflows run on every pull request. Eleven use `ubuntu-latest`.

## What happened
`build.yml` (SonarQube / "Build and analyze") was the only workflow on `runs-on: macos-latest`. macOS runners are scarce, so the job queued until GitHub cancelled it at 15m01s to 16m03s, with an empty `runner_name`. It happened across many pull requests: #917, #935 twice, #937, #942, #949, #955 and #956.

## Observable symptom
A required check that is cancelled after fifteen minutes without ever starting, on a job whose steps never ran.

## Impact
Every pull request hits the same wall, and the cancellation looks like a failure of the change. The pattern repeats on unrelated work, so the team learns to ignore a required check.

## Incorrect assumption
That the choice of runner is a per-workflow detail. Capacity is shared across the whole repository, so one job on a scarce image delays everything that waits on it.

## Root cause
Confirmed: `runs-on: macos-latest` in the one workflow whose steps are all cross-platform (`actions/checkout`, `oven-sh/setup-bun`, `bun install/test/build`, `actions/cache`, `sonarqube-scan-action`).

## Why the architecture allowed it
The runner label was set once when the workflow was written and never revisited, and nothing checks that the repository's workflows agree on an image.

## Fix
1. `runs-on: macos-latest` becomes `runs-on: ubuntu-latest`.
2. The PR records that every step in the job is cross-platform, and the YAML parses.

## Verification
The workflow parses and the job runs on the same image as the other eleven.

## Prevention rule
A workflow uses the runner image the rest of the repository uses unless a step genuinely requires another platform, and that requirement is stated where the label is set.

## Reusable lesson
Runner capacity is a shared resource, so a single job on a scarce image is a repository-wide queue. The failure appears as a cancellation with no logs, which reads like a broken change rather than a starved job.

## Related code
- `.github/workflows/build.yml`

## Related tests
- Not applicable: the change is in the CI configuration that runs the tests.

## Status
Resolved
