# Release evidence (#229)

A release candidate is one exact commit on `main`. Its evidence is
generated, never written by hand:

```bash
bun run release:evidence            # the current commit
bun run release:evidence --sha <40-character commit> --out <folder>
```

The generator reads GitHub through `gh api` and writes
`evidence-<sha>.md` and `evidence-<sha>.json` into `release-evidence/` (or
`--out`). It exits 1 when the evidence is invalid. Each of these makes the
evidence invalid:

- an open issue or pull request with no bucket in
  [blocker-classification.json](blocker-classification.json)
- a required check from [release-config.json](release-config.json) that
  is missing, pending or red on that commit
- status facts that no longer match the commit (`bun run docs:status`
  regenerates them)
- a missing rollback artifact
- a live claim without an approved live pilot and its evidence

Valid evidence is releasable only when no `release-blocking` item is open.

## Buckets

- `release-blocking`: must close before a release is cut.
- `release-note-risk`: may stay open, and the release notes name the risk.
- `deferred`: not part of this release.

## Pilot scope

This first bundle is synthetic evidence only, with no live claims. A live
pilot is a follow-up gate: it starts after `bun run cli pilot-check` passes
and the owner signs off. Live claims wait for its evidence.

## Sign-off

Nothing here releases or signs off. The owner signs off by approving and
merging the pull request that carries a bundle. The release pull request
(release-please) still needs its own merge.
