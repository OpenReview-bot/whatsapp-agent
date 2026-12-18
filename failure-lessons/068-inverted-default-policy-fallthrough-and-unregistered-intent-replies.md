# FL-068: Inverted Default Policy Fallthrough & Unregistered Intent Auto-Replies

## Context
Autopilot moderation policy evaluation and intent-to-action routing (`src/ai/policy-evaluator.ts`, `src/ai/moderator-agent.ts`). Tracked in PR #353 and Issue #317.

Additional evidence: #377 `c43f3619` stopped the saved policy default from releasing a reply the moderator had already held, which is the same inverted-default shape one layer above intent mapping, in `src/domain/permission-engine.ts`.

## What happened
The policy engine that determines whether to auto-send an AI response or hold it for human review (`reply` vs. `draft`) mapped intent strings to policy actions. However, the system prompt offered a limited vocabulary (`greeting | general_faq | casual_chat | sensitive_inquiry | spam | other`), while the permission table expected domain intents like `financial_transaction`. More critically, **any intent without an explicit match fell through to `defaultAction: 'reply'`**.
When a customer asked a complex financial question (e.g. *"لو خدت 3 قطع تعملي خصم 30%؟"*), the model labelled it as `other` or invented an unprompted intent like `discount_request`. Because no explicit rule matched `discount_request`, it defaulted to `reply`, sending the model's auto-generated promise immediately to the customer without owner oversight.

## Observable symptom
- High-risk or sensitive customer inquiries (discount negotiations, custom pricing, cancellations) were auto-replied rather than staged as drafts for review.
- Models inventing novel intent strings bypassed human oversight filters entirely.
- Inconsistency between intent lists defined in LLM prompts and intent categories evaluated in code.

## Impact
- Fail-open security vulnerability: AI models could bypass owner supervision on sensitive financial and policy inquiries simply by classifying the message under an unmapped intent.

## Incorrect assumption
1. Assuming that defaulting unmatched intents to auto-reply (`defaultAction: 'reply'`) is safe for commercial customer support.
2. Assuming LLMs will strictly adhere to enumerated intent sets without emitting novel or catch-all labels.

## Root cause
- **Confirmed**: Fail-open policy architecture where unrecognized or unmodeled intent categories defaulted to auto-sending instead of holding for human review.

## Why the architecture allowed it
The original policy was designed for basic FAQs, assuming that only known sensitive intents (e.g. `sensitive_inquiry`) needed human intervention, and treating everything else as standard chat.

## Fix
1. **Fail-Closed Intent Routing (`src/ai/policy-evaluator.ts`)**: Inverted the policy evaluation logic. On new installs and for any unmapped or unspecified intent, the action strictly defaults to `draft` (or `action: 'human'`).
2. **Intent Contract Alignment**: Synchronized the policy rule registry with the exact intent vocabulary provided in the system prompt.
3. **Intent Normalization**: Unrecognized intent strings or missing intents are normalized to `unspecified`, which has no auto-reply whitelist rule and therefore forces human review.

## Verification
Verified with automated regression tests:
- `tests/policy-evaluator.test.ts`: tests all default fallthroughs, ensuring unmatched intents produce `draft`.
- `tests/moderator-decision-parsing.test.ts`: verifies that unprompted or unparseable intents trigger owner drafts.
- Clean execution: `bun test tests/policy-evaluator.test.ts`.

## Prevention rule
Permission and safety policies for autonomous agents MUST fail closed. Any unclassified, unrecognized, or unmodeled intent MUST default to holding the action for human review (`draft` / `human`). Auto-reply is permitted strictly when an explicit whitelist rule matches.

## Reusable lesson
Security and authorization policies must always default to deny (or human-in-the-loop review). In LLM systems, where output tokens can vary probabilistically, relying on a blacklist of sensitive intents is an anti-pattern; use explicit whitelisting for automated execution.

## Related code
- `src/ai/policy-evaluator.ts`
- `src/ai/moderator-agent.ts`
- `src/ai/moderator-decision.ts`

## Related tests
- `tests/policy-evaluator.test.ts`
- `tests/moderator-decision-parsing.test.ts`

## Status
Resolved
