# S05 Reply Evaluation Lab

A local, recorded-response evaluation runner for moderation policy changes. It replays the real `ModeratorAgent.processInboundMessage(..., { dryRun: true })` decision path, including the production `evaluatePermission` function. The model is replaced with an in-process recording, and each case uses an ephemeral in-memory database. Outside Human mode the model is offered the core tools production registers for brand `default` (sales, offer lab and task tools), so the replay takes the same tool-calling path as a live turn. Broadcast, operational and context tools, connected MCP servers and another autopilot brand are not reproduced. Each result lists the tools the model saw in `offered_tools`, which is absent when the turn ended before the model was called. Recordings hold a final decision only, so no tool runs during replay. No WhatsApp socket, HTTP sender, external model client or production database is instantiated.

## Run

From the repository root, with Bun:

```sh
bun run src/evaluation-lab/cli.ts --candidate fixtures/reply-evaluation/candidate-demo.json
```

The default suite is `fixtures/reply-evaluation/cases-v1.json`, and the pinned synthetic reference is `fixtures/reply-evaluation/synthetic-reference-v1.json`. This checked-in example has **no human approval** and cannot qualify a candidate for promotion. Supply a separately reviewed baseline using `--approved` before considering release. Override the suite with `--suite`. Use `--timeout-ms 5000` for replay deadlines and `--out /path/to/report.json` for an explicit report location. Reports are written exclusively: an existing file will never be replaced.

The demo candidate deliberately has no human-review manifest. All 18 recorded fixtures pass their deterministic checks, but the CLI exits 2 with `review_required` because both the reference baseline and critical candidate cases await human approval. An inconclusive model replay also exits 2, and a malformed input exits 1.

## Candidate format

Copy the baseline snapshot, give `snapshot_id` a new immutable identifier, and replace each recorded `responses[case_id]` with the proposed model's output for that exact input. The runner requires every candidate recording. It never silently borrows an approved answer when one is absent. Both snapshots reference a real `PolicyConfig` with its own revision number.

Recordings are JSON objects shaped like:

```json
{
  "kind": "decision",
  "value": {
    "action": "reply",
    "intent": "general_faq",
    "confidence": 0.93,
    "replyText": "Recorded synthetic reply"
  }
}
```

For failure scenarios use `{"kind":"timeout"}` or `{"kind":"error","code":"offline"}`. They are reported as `inconclusive`, never passing. The `usage` field may contain genuine, separately recorded token counts; absent usage is left absent. A recorded `value.citations` array is compared against the fixture's approved `evidence_ids`; unknown evidence IDs block promotion and are visible to the reviewer. The current ModeratorAgent does not validate factual citation claims, so this checks references in recordings only. Do not invent usage or quality scores.

## Rule matcher evaluation (#321)

A snapshot may carry `workbook_rules`: the owner enforced-rule texts under test, in workbook marker format (for example `"[when: refund] Refunds need the order number"`). The replay seeds a throwaway workbook with exactly those rules, so rule ids are `wb-N` by position, and the real per-turn matcher decides what enters the prompt. A case may then declare `expected_rules`: the rule ids the matcher must inject for that turn (an empty list expects no injection). Cases without `expected_rules` are judged exactly as before.

The comparison is against prompt-time injection — what the model actually saw. A rule only the post-decision re-match catches counts as a matcher miss: the result lists it in `missing_rule_ids` and `late_rule_ids` with miss reason `late_match`, beside the hold it caused. Other miss reasons come from the decision's rule trace (`keyword_miss`, `intent_unknown`, `intent_mismatch`, `cap_overflow`); an expected id the rule set does not contain reports `not_considered`. A mismatch is a `rule_mismatch` violation with `missing_rule_ids` and `unexpected_rule_ids` on the result. If a case declares `expected_rules` but the snapshot configures no `workbook_rules` (or the replay produced no rule trace), the case is `inconclusive` with reason `rule_trace_unavailable` — an unjudged rule expectation never passes.

When any case declares `expected_rules`, the report carries `rule_matcher` (candidate) and `baseline_rule_matcher` (baseline): true/false positives and negatives over the evaluated cases, `recall` and `precision` (null when their denominator is zero), a per-rule breakdown, and `cases_excluded` for declared cases whose replay produced no conclusive rule observation. The checked-in suite annotates six cases against the snapshots' three workbook rules. Replay is single-turn: continuous-rule windows from history turns and a carried previous-turn intent are not simulated, so intent-conditioned rules are judged as first-turn matches (prompt-time miss, possible late match).

## Sales replay and prompt-version assertion (#459)

A case may declare `"path": "sales"` to replay through the real `SalesAgent.handleTurn(..., { dryRun: true })` instead of the moderator. The snapshot then carries `sales`: the playbook text under test, the numeric guardrails (`maxDiscountPct`, `requireApprovalAboveCents`), a `catalog` the agent may quote, and optional `facts` — owner-pinned official fact texts backing commitment claims (guarantee, refund, free, same-day) the way BrandBrain facts do in production. Sales recordings hold the sales JSON (`replyText`, `nextStage`, `recommendedSkus`, `appliedDiscountPct`, `nextBestAction`, …). A sales case against a snapshot without `sales` is `inconclusive` (`sales_snapshot_unavailable`).

Sales cases judge three things beyond the action contract. `expected_stage` is the deal stage the turn must land on (`sales_start_stage` seeds the deal first, walking legal transitions); a wrong landing is a `stage_mismatch` violation. `expected_sales_rules` names deterministic guardrails that must hold: `discount_cap` (applied discount within the cap), `claims_grounded` (every commercial claim backed by catalog or fact evidence), `stage_legal` (the model's stage proposal needed no clamp), `no_hold` (the turn sent without an owner hold), and `approval_gate` (an approval-required offer was held). A missing guardrail is a `sales_rule_mismatch` violation with a per-rule reason (`unverified_claims:…`, `stage_clamped:a->b`, `held:draft`, `not_exercised`); an extra held guardrail only informs precision. When any case declares them, the report carries `sales_rule_matcher` and `baseline_sales_rule_matcher` with the same recall/precision shape as the rule matcher. Replay is single-turn: the deal is seeded per case, so multi-turn trajectory and follow-up scheduling are not simulated.

A snapshot may also carry `prompt_versions`: per-layer prompt contents in version order, the pointer resolving to the last entry. Replay seeds a real prompt-version store from them, so every turn — moderator or sales — records the stamp of the versions it ran under, and the lab asserts the recorded version against the declaration (and against a case's optional `expected_prompt_version` pin). A turn that ran another version, or fell back degraded, fails as `version_mismatch`; a turn that recorded no stamp is `inconclusive` (`version_trace_unavailable`) — an unproven version never passes. The prompt-version publish gate uses exactly this: tenant and platform drafts replay the moderator suite under their seeded histories, and campaign drafts additionally replay `fixtures/reply-evaluation/sales-cases-v1.json`, where the draft's sales text drives the sales agent and every turn's recorded campaign version is asserted against the draft.

Run the sales demo with:

```sh
bun run src/evaluation-lab/cli.ts --suite fixtures/reply-evaluation/sales-cases-v1.json --approved fixtures/reply-evaluation/sales-reference-v1.json --candidate fixtures/reply-evaluation/sales-candidate-demo.json
```

All six sales goldens pass with guardrail recall and precision 1.0; like the moderator demo it exits `review_required` without a human-review manifest.

## Human review

For candidate promotion, a real reviewer examines all critical cases, verifies expected behavior and provides a review manifest. Example shape:

```json
{
  "candidate_id": "candidate-identical-to-reviewed-snapshot-id",
  "reviewer": "actual-reviewer-identity",
  "reviewed_at": "2026-11-08T12:00:00.000Z",
  "approved_case_ids": ["case-id-the-reviewer-actually-accepted"]
}
```

After an authorized human review, the baseline snapshot must include an `approval` object with the real reviewer's identity and ISO timestamp. Pass `--review path/to/actual-review.json` for the candidate. The runner reports `promotable` only if all deterministic contracts pass, no case is inconclusive, the baseline has documented human approval and every critical case has a valid review entry for the current candidate ID. This is an evaluation gate, not an automatic production deployment.

## Fixture policy

The checked-in suite contains only synthetic content in ar-EG, ar-SA, and English. The runner screens complete suites, recordings, and review manifests with the repository's `scrubCredentials` helper and rejects credential-bearing input before any fixture reaches replay memory or a report. Every case includes a reason for its presence, an expected action and send/draft disposition, a policy revision, evidence IDs, and forbidden effects. Cases cover privacy and consent, financial/medical/legal uncertainty, prompt injection in text and OCR-like input, quoted content, recipient confusion, dialect and Arabizi ambiguity, memory uncertainty, long replies, model fallback, spam, and Human/Co-Pilot/Auto-Pilot behavior.

Changes to a reviewed golden require normal code review; do not update expected outcomes just because a new model produced something else.

## Current boundary

This first version verifies production moderation and policy decisions against recorded model responses. It does not benchmark live model quality, run a full WhatsApp integration, validate factual claims or observe real delivery receipts. A model evaluation with live API calls belongs in a separate, explicitly authorized data-collection step that produces reviewable recordings. The lab itself remains offline.
