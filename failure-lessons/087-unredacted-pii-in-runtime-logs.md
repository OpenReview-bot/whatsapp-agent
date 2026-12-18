# FL-087: Unredacted Customer Text and Identifiers in Runtime Logs

## Context
Runtime logging on the inbound path and on provider error paths: `src/observability/safe-log.ts`, `src/index.ts`, `src/agent/reflection-worker.ts`, `src/domain/burst-accumulator.ts`, `src/domain/rate-limiter.ts`, and the executive and moderator modules that logged through `console` directly. Mined from PR #51 (closes #46, audit finding HIGH 2), PR #110 (Stage 8, WA-025), PR #340 and PR #346 (closes #264).

## What happened
`src/index.ts` logged the sender name and the full inbound message text (the `[Burst Fused]` line) and raw chat IDs, which are phone numbers, to the console. About a hundred direct `console.*` calls in runtime code wrote free-text lines that bypassed the existing `safe-log` filters, because those filters worked on known sensitive keys of a structured object rather than on the text of a message. Provider error strings were logged verbatim, so a failing URL could carry its own query string and an upstream message could carry a token.

The fix hashed identifiers instead of printing them, with the reason recorded next to the salt:

```ts
+// Salt keeps hashed chat IDs from being reversed by enumerating phone numbers.
+// Set LOG_HASH_SALT to correlate IDs across restarts; otherwise it is random per process.
+const processSalt = randomBytes(16).toString('hex');
+// A short or guessable configured salt would let someone enumerate phone numbers against logged hashes,
+// so values under 16 characters are ignored in favor of the random per-process salt. Use a random secret.
+const MIN_SALT_LENGTH = 16;
```

and added a redactor for arbitrary text:

```ts
+/**
+ * WA-025: strips credential-bearing URL userinfo, query strings, bearer/token assignments
+ * and long digit runs (phone numbers, account ids) from arbitrary text so a provider error
+ * message can never carry secrets or PII into logs or owner-facing strings. Keeps the
+ * shape of the diagnostic (paths, codes) so errors stay actionable.
+ */
+export function redactSensitiveText(text: string): string {
```

## Observable symptom
Customer messages in plain text on stdout, and phone numbers as chat IDs in every log line. Nothing alerted: the output looked like normal operation, which is what made it survive so long.

## Impact
The logs are the most copied artifact in an incident: they go into CI output, support tickets, screenshots and a hosted log store. Customer conversations and phone numbers leaving the process that way is a data-protection failure that no later fix can undo.

## Incorrect assumption
That filtering a structured log object's known keys protects the log. Most of the leaks were free text, in a message body, an error string or a template literal, where a key-based filter never looks.

## Root cause
Confirmed: two separate policies were missing. Identifiers were logged raw instead of hashed with a salt that resists enumeration, and free text was logged raw instead of redacted. Both are properties of the logger, and neither was enforced at the call site.

## Why the architecture allowed it
`safe-log` was written for structured events with known fields, and the runtime paths that predated it kept their `console` calls. Because the safe path was optional, each new module chose the convenient one, and the audit found about a hundred such call sites.

## Fix
1. Chat identifiers are logged as salted HMAC digests, with a configured salt accepted only above `MIN_SALT_LENGTH` (and operators must supply an unpredictable, randomly generated secret salt so phone numbers cannot be enumerated).
2. `redactSensitiveText` strips URL userinfo, query strings, bearer and token assignments and long digit runs from any text before it is logged or put in an owner-facing string, keeping paths and codes so the diagnostic stays useful.
3. The runtime paths were migrated to the structured logger (#340, #346), and the remaining `console` calls were removed rather than left as a second path.

## Verification
- `bun test --parallel tests/diagnostics-integration.test.ts tests/structured-runtime-logging.test.ts`
- Fail-first shape: a log assertion on an inbound message fails while the raw text is emitted and passes once the hashed identifier and redacted body are used.
- Reproduction to run by hand: send an inbound message with a phone number in the body and a provider error containing a query string, then assert the emitted line contains neither.

## Prevention rule
A logger never receives a raw identifier or raw customer text: identifiers are salted digests, callers using `logEvent` must omit arbitrary customer text and provider prose (since `redactSensitiveText` only strips known patterns like URLs/query strings/digit runs and does not protect arbitrary text), and a module that wants to log must use the structured logger rather than a direct `console` call.

## Reusable lesson
Logging is a data-export channel with none of the friction of an API. Put the redaction in the logger rather than at the call sites, because the call sites multiply and the ones written in a hurry are exactly the ones that carry the customer's words.

## Related code
- `src/observability/safe-log.ts` (`redactSensitiveText`, salted identifier hashing, `MIN_SALT_LENGTH`)
- `src/index.ts`
- `src/agent/reflection-worker.ts`
- `src/domain/burst-accumulator.ts`

## Related tests
- `tests/diagnostics-integration.test.ts`
- `tests/structured-runtime-logging.test.ts`

## Status
Resolved
