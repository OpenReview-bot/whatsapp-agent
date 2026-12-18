# FL-072: Unbounded Request Body Buffering Before Authentication

## Context
Every HTTP entry point that accepts a body: the GitHub webhook route (`src/server/github-webhook.ts`), the dashboard session endpoint (`POST /api/auth/session` in `src/server/api.ts`), and the CRM contact import (`POST /api/crm/contacts/import` in `src/crm/crm-routes.ts`). Mined from closed PRs #109 (closes #91, Stage 8 WA-022), #516 (closes #445), #517 (#448 L4/L8), and the integration PR #525.

## What happened
All three routes read and parsed the whole body before the step that authorises it. The webhook handler called `c.req.text()` and only then ran the constant-time HMAC check. The login route called `c.req.json()`, which buffers up to Bun's ~128 MB default before parsing. The contact import parsed a complete JSON document and only afterwards sliced the CSV to 1000 rows.

The declared `Content-Length` was never inspected, and no streaming cap existed, so a chunked upload had no ceiling either.

## Observable symptom
- A single unauthenticated request could allocate hundreds of megabytes of heap on a box sized for a WhatsApp bot.
- The webhook route spent the parse cost before deciding the signature was invalid.
- On the login route the failure surfaced sideways: per-peer throttling keyed on the transport peer, so behind a reverse proxy every browser shared the proxy address, and five attacker failures locked the owner out of the dashboard repeatedly.

## Impact
Memory exhaustion from an unauthenticated caller, on a process that also holds the WhatsApp session and the SQLite stores. A restart costs the socket and any in-flight turn. The login variant also produced an owner lockout that looked like a credential problem, so the first hour of triage went to the wrong subsystem.

## Incorrect assumption
That authentication happens early enough to protect the parser, and that a proxy address identifies a client. Neither held: the body was parsed before authentication, and the throttle counted a shared address as one peer.

## Root cause
Confirmed: no request body policy at the route layer. Neither a declared-length pre-check nor a streaming cap existed, and each handler used the framework's unbounded convenience reader (`c.req.text()`, `c.req.json()`) instead of a bounded reader.

## Why the architecture allowed it
Bun and Hono make the unbounded read the shortest path, and the repo had no shared request-size helper at the time. Each route therefore re-derived its own limits, or had none. The webhook had a strong constant-time HMAC comparison, which made the route look hardened while the buffer in front of it was not.

## Fix
1. `readRequestBodyTextWithCap` in `src/agent/media-bounds.ts` became the single request size policy (shared with the media bounds work), returning 413 on overflow while streaming.
2. `src/server/github-webhook.ts` rejects a declared oversized `Content-Length` with 413 before reading, caps chunked uploads through the shared reader, and keeps the HMAC check over the exact raw bytes in constant time. Signature format is strictly `sha256=<64 hex>`.
3. `src/server/api.ts` reads the login body with the same reader at 4 KiB. `src/crm/crm-routes.ts` reads the import body at 4 MiB, and an oversized import answers 413.
4. Forwarded client addresses are honoured only from an explicitly declared immediate proxy, and only when the value is a real address. Everywhere else `X-Forwarded-*` stays caller input.
5. Dashboard sessions gained a two hour idle deadline alongside the absolute lifetime, and eviction clears dead sessions first, then the longest idle one, never the session that just signed in.

## Verification
- `bun test --parallel tests/github-webhook-bounds.test.ts tests/dashboard-auth.test.ts tests/crm/crm-store-and-routes.test.ts`
- Fail-first, as recorded on #517: with the old body read and the idle rule removed, three tests fail, the oversized import is accepted and the idle cookie still works three hours later. With both fixes, all six pass.
- Webhook statuses are distinguishable: 413 oversize, 401 invalid or malformed signature, 400 malformed JSON, signed ping still pongs.
- Reproduction to run by hand: `curl -X POST --data-binary @<(head -c 200000000 /dev/zero) -H 'content-type: application/json' http://127.0.0.1:3000/api/auth/session` answers 413 on the fixed tree and buffers the body on the baseline.

## Prevention rule
Every route that accepts a body must bound it before parsing and before any authorisation step: reject a declared oversized `Content-Length` with 413, stream the rest through one shared capped reader, and never call an unbounded `c.req.json()` or `c.req.text()` on an unauthenticated surface.

## Reusable lesson
Authentication does not protect a parser that runs before it. Decide the body size at the socket, with one shared reader, and treat a proxy address as a claim rather than an identity.

## Related code
- `src/agent/media-bounds.ts` (`readRequestBodyTextWithCap`)
- `src/server/github-webhook.ts`
- `src/server/api.ts`
- `src/server/dashboard-auth.ts`
- `src/crm/crm-routes.ts`

## Related tests
- `tests/github-webhook-bounds.test.ts`
- `tests/dashboard-auth.test.ts`
- `tests/crm/crm-store-and-routes.test.ts`

## Status
Resolved
