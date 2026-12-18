# FL-086: Polynomial Regex Backtracking in the Message Splitter

## Context
`src/domain/message-splitter.ts`, the module that turns one model reply into WhatsApp bubbles, on the path of every outbound message. Mined from PR #410 (closes CodeQL alert #17, landed `3343ec5`).

## What happened
`sentenceEnds` located sentence boundaries with `/[.؟?!…]+(?=\s)/g`. A repeated character class followed by a lookahead gives the engine many ways to divide a run of terminators, so matching cost grows with the length of that run. The commit that replaced it shows both sides:

```diff
-  const terminator = /[.؟?!…]+(?=\s)/g;
-  for (const match of line.matchAll(terminator)) {
-    const run = match[0];
-    const at = match.index;
+  const TERMINATOR_CHARS = new Set(['.', '؟', '?', '!', '…']);
+  let i = 0;
+  while (i < line.length) {
+    const ch = line[i];
+    if (!ch || !TERMINATOR_CHARS.has(ch)) { i += 1; continue; }
+    const at = i;
+    while (i < line.length) {
+      const next = line[i];
+      if (!next || !TERMINATOR_CHARS.has(next)) break;
+      i += 1;
+    }
+    const after = line[i];
+    if (!after || !WHITESPACE_CHAR.test(after)) continue;
+    const run = line.slice(at, i);
```

## Observable symptom
A reply containing a long run of `!`, `?` or Arabic `؟` made the splitter backtrack at every start position. The turn that carried it stalled, and because the splitter runs on the send path the stall also delayed the socket keepalive and every other conversation.

## Impact
Denial of service on the process that holds the WhatsApp session, triggered by message content alone. On a bot that answers customers, one crafted message is enough to stop answering everyone, and the trigger is ordinary punctuation rather than anything exotic.

## Incorrect assumption
That a short, readable regex is a cheap one. The cost lives in the backtracking, not the pattern length, and the input that triggers it is text a customer or a model produces by accident.

## Root cause
Confirmed by the code and by the scanner: a backtracking construct, a repeated character class followed by a lookahead, applied to unbounded text that comes from outside the system. CodeQL classified it as `js/polynomial-redos` and raised it as alert #17, the only such alert in the codebase.

## Why the architecture allowed it
The pattern was written against realistic Arabic and English replies, where a run of three terminators is already unusual, so its cost never showed in tests or in use. Nothing bounded the length of a terminator run before matching, and no test asserted the splitter's time complexity, only its output.

## Fix
`sentenceEnds` is a single pass over the characters of the line, with the existing rules preserved: an ellipsis or `..` is not a sentence end, a one-letter abbreviation such as `د.` is not a sentence end, and a dot with no whitespace after it (a decimal, a time, a version, a URL) never matches. The same commit added the timing regression:

```ts
const adversarial = `${'!'.repeat(50_000)}x`;
```

## Verification
- `bun test --parallel tests/message-splitter.test.ts tests/message-splitter-integrity.test.ts` (19 pass on the PR)
- The regression test on the branch, run here: `enforceSplitInvariant (#328) > handles long runs of repeated terminators in linear time without ReDoS`, passing in 0.42 ms against the 50,000 character payload.
- The PR's own full-suite record: 2539 pass, 0 fail, one live-API test skipped, so the change stayed inside the splitter.
- CI on the PR was green, including `CodeQL`, which is the check that had raised the alert.

## Prevention rule
No regex with a repeated quantifier followed by a lookahead may run over inbound text; text splitting is a linear scan, and every new pattern on an externally controlled string ships with a long-input timing regression.

## Reusable lesson
Backtracking is a performance bug that behaves like a security bug, and it hides behind short, readable patterns. When a string comes from outside the system, the cost of matching it is part of validating it.

## Related code
- `src/domain/message-splitter.ts`

## Related tests
- `tests/message-splitter-integrity.test.ts`
- `tests/message-splitter.test.ts`

## Status
Resolved
