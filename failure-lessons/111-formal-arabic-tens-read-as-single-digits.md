# FL-111: "Twenty-Five" Read as Five, "Eleven" as Ten

- **Origin PR:** #1035
- **Merged commit:** `fc8e08e`
- **Failure Class:** Input Parsing / Locale
- **Truth State:** Confirmed root cause
- **Enforcement Rung:** Test
- **Primary Source:** `src/sales/chat-order-capture.ts`

## Context
The in-chat order capture reads a quantity from the customer's own words, in Arabic and English. It refuses numbers it cannot read so it can ask for a valid one instead of guessing.

## What happened
The capture read "خمسة وعشرون" (25, formal Arabic) as a quantity of 5, and "احد عشر" (11) as 10. A past-ten guard existed and covered "عشرين" but not the formal `-oon` tens or the formal teens, so the second word of a compound number was dropped and the first was taken as the whole quantity.

## Observable symptom
A customer asks for 25 and the capture records 5; a customer asks for 11 and it records 10, with no question asked.

## Impact
The customer is quoted and charged for a different amount than they said, and because the number is accepted silently, nothing in the conversation shows the disagreement until the goods arrive.

## Incorrect assumption
That the guard covered the numeral forms the customer would use. It covered one spelling family of the tens and no teens at all, and Arabic has several correct spellings for each.

## Root cause
Confirmed: `LARGER_NUMBERS` in `src/sales/chat-order-capture.ts` did not include the formal tens or the formal teens, so those words were treated as noise while the leading digit word was accepted.

## Why the architecture allowed it
The refusal list was grown case by case from reports rather than from the language's numeral grammar, and a partial list fails silently: a missing word is dropped, not flagged.

## Fix
1. `LARGER_NUMBERS` widens to cover the formal tens `عشرون` to `تسعون`, `مائة`/`مئة`, `احد عشر` and `اثنا`/`اثني عشر`.
2. Those forms now read as no quantity, so the capture asks for a valid one rather than guessing.
3. The four cases are added to the existing refusal test, which fails without the change.

## Verification
`tests/chat-order-capture.test.ts` gains the four cases in the refusal test, and the PR records that it fails without the change.

## Prevention rule
A parser that reads quantities from natural language refuses every numeral form it does not fully understand, and the refusal list is built from the grammar rather than from the reported cases.

## Reusable lesson
Parsing a number by finding the words it knows fails open: an unknown word is discarded and the rest is accepted, so 25 becomes 5. For a quantity that becomes money, an incomplete vocabulary must refuse, not fall back.

## Related code
- `src/sales/chat-order-capture.ts`

## Related tests
- `tests/chat-order-capture.test.ts`

## Status
Resolved
