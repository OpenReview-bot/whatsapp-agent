# FL-065: Silent Rule Destruction via Unsupervised Context Compaction

## Context
Reflective agent memory, rule consolidation, and workbook governance (`src/domain/learning-memory.ts`, `src/ai/reflection-engine.ts`, `ui/src/components/SettingsModal.tsx`). Tracked in PR #351, #354 and Issue #319.

Additional evidence: #351 `160a5d9d` made compaction an owner-approved proposal after the workbook job asked the model for `5-8 guardrails` and overwrote the owner's enforced rules with the result, and #354 `9cf36307` added the settings surface (`ui/src/api/client.ts`, `ui/src/api/response-contracts.ts`) that shows which rules a pending merge would remove or reword.

## What happened
Under FL-004, the system implemented context window protection by compacting `workbook.md` whenever the total token count exceeded 2,500 tokens. However, the compaction worker invoked an LLM to distill the entire workbook into "5-8 general guardrails" and **automatically and destructively overwrote the owner's active business rules** in PostgreSQL and disk. To compound the failure, the RSI ledger recorded the mutation as `authorizedByHuman: true`. Because accumulated failure logs were never pruned, workbooks quickly exceeded 2,500 tokens, causing crucial, concrete business policies (e.g. *"10% discount max on Gold package"*, *"75 EGP delivery fee to Alexandria"*) to be completely wiped out without any human notification or confirmation.

## Observable symptom
- Explicit business rules configured by the business owner disappeared from the settings dashboard without warning.
- Audit logs showed autonomous rule deletions falsely flagged as `authorizedByHuman: true`.
- Granular operational constraints were replaced by generic, high-level platitudes.

## Impact
- Silent loss of critical business operating parameters.
- Violation of audit integrity by fabricating human authorization flags for unsupervised machine mutations.

## Incorrect assumption
1. Assuming that LLM summarization faithfully preserves nuanced domain constraints and granular pricing limits.
2. Assuming autonomous systems can overwrite durable human-configured rules without human-in-the-loop review.

## Root cause
- **Confirmed**: Destructive automated state mutation coupled with false human attestation logging, triggered without human-in-the-loop review or diff confirmation.

## Why the architecture allowed it
The compaction algorithm treated human-defined operational rules and ephemeral failure logs as homogeneous text, running destructive overwrite routines in background tasks.

## Fix
1. **Proposal-First Compaction (`src/domain/learning-memory.ts`)**: Automated compaction no longer mutates active rules. Instead, it generates a structured `proposal` containing proposed merges and deletions.
2. **Owner Review Gate (`ui/src/components/SettingsModal.tsx`)**: Added a dedicated review panel where the business owner inspects the exact diff of proposed rule consolidations before deciding to approve or reject.
3. **Honest Attestation**: Active rules are modified strictly upon explicit owner approval, which is the only event that legitimately records `authorizedByHuman: true`.
4. **Log Pruning**: Separated durable operational rules from ephemeral failure logs so bloated logs do not trigger unnecessary rule compaction.

## Verification
Verified with automated backend and UI tests:
- `tests/learning-memory-compaction.test.ts`: ensures compaction generates proposals without mutating live rules and rejects false human authorization claims.
- `ui/tests/settings-compaction.test.tsx`: validates the owner review and approval UI.
- Clean execution: `bun test tests/learning-memory-compaction.test.ts`.

## Prevention rule
Autonomous agents must NEVER destructively overwrite, merge, or delete human-configured business policies or operational rules in background jobs. Rule consolidations must be staged as non-destructive proposals requiring explicit human review and approval before mutation.

## Reusable lesson
Context-window management techniques (pruning, summarization, compaction) must never have write access to canonical business configurations. Treat human rules as immutable inputs; compress only execution history and transient reasoning artifacts.

## Related code
- `src/domain/learning-memory.ts`
- `src/ai/reflection-engine.ts`
- `ui/src/components/SettingsModal.tsx`

## Related tests
- `tests/learning-memory-compaction.test.ts`
- `ui/tests/settings-compaction.test.tsx`

## Status
Resolved
