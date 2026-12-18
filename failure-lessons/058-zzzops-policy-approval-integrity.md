# FL-058: ZzzOps policy approval integrity

## Failure

Editing a reviewed charter and rebinding its document digest changed the canonical policy digest without a new explicit approval. Native portfolio inspection rejected the resulting policy.

Additional evidence: #230 `e5d55ddb` recorded the approved ZzzOps project policy in `.zzzops/POLICY.json` and `PROJECT_AUDIT.md` as the checkpoint later work is measured against.

## Rule

For substantial source work, use the [canonical project policy](../.zzzops/POLICY.json) and [charter](../.zzzops/PROJECT.md), validate native policy and portfolio readiness, reconcile dependencies, reserve resources, and record observed verification and review checkpoints. Read-only investigation and ZzzOps administration are exempt. Never bypass required checks, merge approval, deployment authority, or live-provider authorization.

## Verification

Validate both bound artifacts and the canonical policy before execution; after any bound artifact changes, obtain explicit approval of the exact new policy digest using the native review workflow. Charter checkboxes identify defined acceptance criteria, not completed implementation.
