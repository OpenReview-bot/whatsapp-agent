# FL-063: Punctuation-Regex Splitter Text Truncation & Decimal/Time Corruption

## Context
WhatsApp outbound message formatting, bubble chunking, and delivery pipeline (`src/domain/message-splitter.ts`). Tracked in PR #347 and Issue #328 (WA-AUDIT-23).

Additional evidence: #347 `76712028` split replies by positional index in `src/domain/message-splitter.ts` so a bubble could not carry a different price or time from the one the model wrote, and its test asserts the conservation invariant on generated replies mixing decimals, times, ellipses and lists.

## What happened
To provide a natural chat feel, `split()` divided multi-sentence AI responses into separate WhatsApp bubbles. The implementation used a naive punctuation regular expression to capture chunks:
```typescript
text.match(/([^.؟!?!]+[.؟!?!]+(?:\s+|$))/g)
```
The splitter then assembled bubbles exclusively from the matched regex spans. Any text segment that did not end in matching punctuation was silently discarded whenever two or more other spans matched. Specifically:
- Decimal prices like `"السعر 1.5 مليون"` were corrupted to `"5 مليون"` because `1.` matched as a sentence end and the decimal point lacked trailing whitespace.
- Clock times like `"الساعة 4.30 العصر"` dropped everything prior to `30`.
- Closing sentences without terminal punctuation (e.g. `"... كلمني"`) were dropped entirely.
- Bulleted lists and multi-line items were compressed into single run-on strings.

## Observable symptom
- Customers received mangled prices (e.g. receiving a quote for 5 million instead of 1.5 million).
- Message bubbles truncated appointment times and dropped final conversational sentences.
- Formatted lists lost their line breaks and formatting.

## Impact
- Critical financial and operational distortion: AI responses communicated altered prices and corrupted appointment times, misleading customers.

## Incorrect assumption
1. Assuming that regular expressions matching punctuation spans will cleanly cover all characters in natural language prose.
2. Assuming that non-matching spans are safe to discard without verifying that the reconstructed output preserves all input characters.

## Root cause
- **Confirmed**: Rebuilding output text by concatenating matched regular expression capture groups rather than using positional slicing (`slice(start, end)`), combined with naive punctuation rules that treated internal dots (decimals, times, abbreviations) as sentence boundaries.

## Why the architecture allowed it
The message splitter lacked a mathematical or character-level conservation invariant ensuring that no text was lost between input and output.

## Fix
1. **Positional Character Slicing (`src/domain/message-splitter.ts`)**: Replaced regex match concatenation with positional index slicing (`slice(start, end)`).
2. **Context-Aware Sentence Boundary Detection**: A sentence terminator requires whitespace after a single dot. Decimals (`1.5`), clock times (`4.30`), ellipses (`...`, `…`), URLs, and standard honorific abbreviations (`د. أحمد`) are strictly excluded from sentence splitting.
3. **List Block Preservation**: Markdown list blocks (`-`, `*`, `•`, `1.`) are kept together with their introducing sentences in a single bubble.
4. **Conservation Invariant Gate (`enforceSplitInvariant`)**: Before dispatching, the splitter checks:
```typescript
if (bubbles.map(b => b.trim()).join(' ').replace(/\s+/g, ' ') !== originalText.trim().replace(/\s+/g, ' ')) {
  // Fail-safe: deliver original text as one bubble
}
```
If any text was omitted or altered, the split is aborted and the message is safely dispatched as a single complete bubble.

## Verification
Verified with 14 automated test suites in `tests/message-splitter-integrity.test.ts`:
- Conservation of decimal prices, times, and abbreviations.
- Multiline list preservation.
- Falsifiability property test across 1,000 generated randomized messages.
- Runtime fallback verification when invariant violation is simulated.
- Clean execution: `bun test tests/message-splitter-integrity.test.ts tests/message-splitter.test.ts`.

## Prevention rule
Text segmentation engines must never reconstruct outputs solely from regular expression match results. Segmentation must use positional slicing with boundary guards, and must enforce a character-level conservation invariant that guarantees `reconstructed.join(' ') === original.trim()` before delivery.

## Reusable lesson
Any pipeline stage that splits or formats user-facing text must include an automated round-trip or conservation assertion. If chunking alters or drops arbitrary content, it must fail-safe to delivering the unchunked payload.

## Related code
- `src/domain/message-splitter.ts`

## Related tests
- `tests/message-splitter-integrity.test.ts`
- `tests/message-splitter.test.ts`

## Status
Resolved
