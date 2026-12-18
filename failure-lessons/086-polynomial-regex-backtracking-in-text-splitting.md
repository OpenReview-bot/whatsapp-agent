# FL-086: Polynomial Regex Backtracking in the Message Splitter

## Context
`src/domain/message-splitter.ts`, the module that turns a model reply into WhatsApp bubbles, on the path of every outbound message. Mined from closed PR #410, which closed CodeQL alert `js/polynomial-redos` (#17).

## What happened
`sentenceEnds` used `/[.؟?!…]+(?=\s)/g` to find sentence boundaries. The quantifier on the character class followed by a lookahead gives the engine many ways to split a long run of terminators, so the match time grows polynomially with the length of that run. A reply containing a long run of `!`, `?` or Arabic `؟` characters, which a customer or a model can produce, made the splitter backtrack on every start position.

## Observable symptom
A single outbound turn taking seconds instead of milliseconds, with the event loop blocked while the regex runs. Because the splitter runs on the send path, the stall also delays the socket keepalive and every other conversation.

## Impact
Denial of service on the process that holds the WhatsApp session, triggered by message content. On a bot that answers customers, one crafted message is enough to stop answering everyone.

## Incorrect assumption
That a short, readable regex is a cheap one. The cost here is in the backtracking, not the pattern length, and the input that triggers it is ordinary punctuation.

## Root cause
Confirmed: a backtracking construct (a repeated character class with a lookahead) applied to unbounded, attacker-influenced text. CodeQL classified it as polynomial ReDoS and it was the only such alert in the codebase.

## Why the architecture allowed it
The splitter was written against realistic Arabic and English replies, where a run of three terminators is already unusual, so the pattern never showed its cost in tests or in use. Nothing in the pipeline bounded the length of a terminator run before matching, and no test asserted the splitter's time complexity.

## Fix
1. `sentenceEnds` is a single-pass linear character scan over `TERMINATOR_CHARS`, with the ellipsis, one-letter abbreviation and whitespace rules preserved.
2. `tests/message-splitter-integrity.test.ts` adds a linear-time regression over 50,000 consecutive `!` characters.
3. The existing positional-slicing and conservation invariants of the splitter (see FL-063) are unchanged, so the fix does not reopen the truncation defect.

## Verification
- `bun test --parallel tests/message-splitter.test.ts tests/message-splitter-integrity.test.ts` (19 pass on the PR)
- Fail-first: the 50,000-character run takes polynomial time on the baseline regex and linear time on the scan.
- `bun test --parallel` on the PR recorded 2539 passing with one live-API test skipped, so the change is isolated to the splitter.

## Prevention rule
No regex with a nested or repeated quantifier followed by a lookahead may run over unbounded text; text splitting is a linear scan, and every new pattern on an inbound-controlled string ships with a long-input timing regression.

## Reusable lesson
Backtracking is a performance bug that behaves like a security bug, and it hides behind short, readable patterns. When a string comes from outside the system, the cost of matching it is part of the input validation.

## Related code
- `src/domain/message-splitter.ts`

## Related tests
- `tests/message-splitter-integrity.test.ts`
- `tests/message-splitter.test.ts`

## Status
Resolved
