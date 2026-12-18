# FL-061: Dual Model Parser Divergence & Tool-Loop Unparsed Autopilot Bypass

## Context
Production customer turn processing, Moderator agent decision contract, and tool calling runtime (`src/ai/moderator-agent.ts`, `src/ai/moderator-decision.ts`, `src/mcp/gemini-tool-adapter.ts`). Tracked in PR #349 and Issue #316 (WA-AUDIT-22).

Additional evidence: #349 `b58ae146` routed every production customer turn through one decision contract in `src/ai/moderator-decision.ts` and failed closed, and #353 `2eee68f1` held replies whose intent had no rule by default on new installations (while preserving existing saved policies, so a saved `defaultAction: 'reply'` can still send unmatched plain replies immediately as `tests/moderator-intent-vocabulary.test.ts:103-108` shows), tying the policy to the intents the prompt actually offers, with the evaluation fixtures updated in the same commit.

## What happened
Every customer turn in production executed the tool-loop branch because sales tools are continuously registered. That branch invoked the model without strict JSON mode and used a lenient parsing fallback:
```typescript
rawReply = parsedJson?.replyText ?? loopResult.text;
```
When `JSON.parse` failed on raw model output, the tool loop defaulted to sending the entire raw model response with `action: 'reply'` and `confidence: 0.9`. Consequently, fenced JSON code blocks containing internal reasoning (e.g. ````json {"reasoning": "...", "replyText": "..."}````) or hallucinated promises were sent verbatim to customers on WhatsApp. Furthermore, CRM dossier facts extracted by the model were never saved on the tool-loop branch.

## Observable symptom
- Customers received raw markdown code blocks containing internal model reasoning and planning thoughts.
- In autopilot mode, model text that failed JSON parsing was immediately sent rather than held for owner review.
- CRM dossiers were missing extracted customer facts when turns were handled by the tool loop.

## Impact
- High-severity customer communication failure: internal prompts, chain-of-thought deliberations, or unapproved promises leaked into customer WhatsApp chats.
- Loss of customer context because CRM extraction was bypassed on tool-calling turns.

## Incorrect assumption
1. Assuming tool-calling loops will reliably return clean JSON without enforcing JSON mode or a strict schema gate.
2. Assuming `parsedJson?.replyText ?? loopResult.text` is a safe fallback when parsing fails.

## Root cause
- **Confirmed**: Parser divergence between the plain branch (which used JSON mode and strict decision contracts) and the tool-loop branch (which lacked JSON mode, used permissive fallback defaults, and omitted dossier persistence).

## Why the architecture allowed it
The tool-calling adapter and the plain moderator branch evolved independently. When sales tools were added, the tool loop handled its own response extraction without routing through the canonical moderator decision validator.

## Fix
1. **Canonical Decision Contract (`src/ai/moderator-decision.ts`)**: Created `parseModeratorDecision(raw)` which strips surrounding code fences, validates all fields, rejects missing `action`, requires string `replyText`, defaults confidence to 0 when out of range, maps missing intents to `unspecified`, and filters poisoned memory candidates.
2. **Unified Fail-Closed Handling (`src/ai/moderator-agent.ts`)**: Routed both plain and tool-loop branches through `toAgentDecision`. A parse failure strictly maps to `action: 'human'`, `intent: 'unparseable_model_output'`, confidence 0, and empty `replyText`.
3. **Synthesis Format Correction (`src/mcp/gemini-tool-adapter.ts`)**: Added `acceptFinalText`. When a tool loop's final answer fails parsing, it executes one corrective synthesis call in JSON mode without tools before giving up.
4. **Guarded Dossier Persistence**: Both branches execute `persistDossierExtracts` only after permission checks and only when the final action is neither `human` nor `ignore`.

## Verification
Verified with 13 comprehensive tests in `tests/moderator-decision-parsing.test.ts`:
- Fenced JSON, plain JSON, truncated payloads, and trailing prose parsing.
- Fail-closed escalation to owner when model outputs unparseable prose.
- One JSON-mode correction retry on the tool branch.
- Prevention of dossier writes on handed-off or unverified turns.
- Clean execution across full test suite: `bun test tests/moderator-decision-parsing.test.ts`.

## Prevention rule
Every model response must pass through one shared, canonical decision parser (`parseModeratorDecision`). Model output that fails schema validation must strictly fail closed to human review (`action: 'human'`) with zero outbound text. Never fall back to sending raw model output.

## Reusable lesson
When adding multi-turn or tool-calling loops to an agent architecture, never implement custom response extractors or lenient fallbacks in the loop branch. All branches must converge onto a single typed decision contract with fail-closed semantics.

## Related code
- `src/ai/moderator-decision.ts`
- `src/ai/moderator-agent.ts`
- `src/mcp/gemini-tool-adapter.ts`

## Related tests
- `tests/moderator-decision-parsing.test.ts`
- `tests/model-router.test.ts`

## Status
Resolved
