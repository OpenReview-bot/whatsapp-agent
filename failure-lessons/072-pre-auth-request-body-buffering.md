# FL-072: Unbounded Request Body Buffering Before Authentication

## Context
Three unauthenticated or pre-authorisation HTTP surfaces: the GitHub webhook (`src/server/github-webhook.ts`), the dashboard session endpoint `POST /api/auth/session` (`src/server/api.ts`, `src/server/dashboard-auth.ts`), and the CRM contact import `POST /api/crm/contacts/import` (`src/crm/crm-routes.ts`). Mined from PR #109 (closes #91, Stage 8 WA-022), PR #516 (closes #445), PR #517 (#448 L4/L8) and the integration PR #525 (landed `5775ab5`). PRs #109, #516 and #517 were squash-merged without their PR number in the subject, so their landing commits are identified by content rather than by a SHA in this record.

## What happened
Each handler read and parsed the whole body before the step that authorises it. In the webhook, the body arrived through `c.req.text()` and the constant-time HMAC comparison ran afterwards, so the parse cost was paid before the signature was known to be valid. In the login route the body arrived through `c.req.json()`, which buffers up to Bun's roughly 128 MB default before parsing. In the import route the complete JSON document was parsed and only then sliced to 1000 CSV rows.

No route inspected the declared `Content-Length`, and none capped a chunked upload, so a body with no declared length had no ceiling either.

The failure had a second face on the login route. The throttle that limits failed attempts keyed on the transport peer, so behind a reverse proxy every browser arrived from the proxy's address and five attacker failures locked the owner out of the dashboard, repeatably.

## Observable symptom
- One unauthenticated request could allocate hundreds of megabytes of heap on a process that also holds the WhatsApp socket and the SQLite stores.
- The webhook spent the full parse cost on a request whose signature was never going to verify.
- The owner was locked out of the dashboard by someone else's failed logins, and the lockout looked like a credential problem.

## Impact
Memory exhaustion from an unauthenticated caller, on the process that serves every customer conversation. A restart costs the Baileys session and any turn in flight. The lockout variant cost the owner the only interface that could have told them what was happening.

## Incorrect assumption
That authentication happens early enough to protect the parser, and that the transport peer identifies a client. The body was parsed before authentication, and behind a proxy the peer is the proxy.

## Root cause
Confirmed, and stated in the code that fixed it: no request-body policy existed at the route layer. Neither a declared-length pre-check nor a streaming cap was applied, and each handler used the framework's unbounded convenience reader (`c.req.text()`, `c.req.json()`). Separately, login accounting used an address that identifies the proxy rather than the client.

## Why the architecture allowed it
Bun and Hono make the unbounded read the shortest path, and the repository had no shared request-size helper when these routes were written, so each route derived its own limits or had none. The webhook looked hardened because its HMAC comparison was constant-time and its signature parsing was strict, and that impression covered the buffer in front of it.

## Fix
`src/agent/media-bounds.ts` became the single request-size policy, with the cap as data and a reader that enforces it while streaming:

```ts
export const MEDIA_LIMITS = {
  /** Untrusted webhook bodies: rejected before full buffering past this cap. */
  maxWebhookBodyBytes: 1_048_576
} as const;

export async function readRequestBodyTextWithCap(req: Request, capBytes: number): Promise<string> {
  if (!req.body) return '';
  const reader = req.body.getReader();
  ...
      total += value.byteLength;
      if (total > capBytes) {
        throw new MediaTooLargeError(capBytes);
      }
```

The webhook then rejects a declared oversized body without reading it, and streams the rest through that reader:

```ts
const cap = MEDIA_LIMITS.maxWebhookBodyBytes;
const declaredLength = Number(c.req.header('content-length') ?? 0);
if (declaredLength > cap) {
  return c.json({ error: 'Webhook payload too large' }, 413);
}
...
rawBody = await readRequestBodyTextWithCap(c.req.raw, cap);
```

Signature handling became strict on format as well as value: `if (parts.length !== 2 || parts[0] !== 'sha256' || !/^[0-9a-f]{64}$/i.test(parts[1]))`, and the HMAC still runs over the exact raw bytes in constant time.

`src/server/dashboard-auth.ts` added a named cap for the login body, `const LOGIN_BODY_MAX_BYTES = 4 * 1024;`, and a policy type that separates who may be counted from who may never be locked out:

```ts
export interface LoginPolicy {
  /** Immediate peers whose X-Forwarded-For may be believed. */
  trustedProxies: string[];
  /** Trust the forwarded header from any immediate peer (a single-proxy deployment that cannot name it). */
  trustAnyProxy: boolean;
  /** Peers that are never blocked by the throttle, so the owner keeps a way in. */
  ownerPeers: string[];
}
```

The import route reads at 4 MiB and answers 413 above it, and dashboard sessions gained a two hour idle deadline alongside the absolute lifetime, with eviction clearing dead sessions first and then the longest idle one.

## Verification
- `bun test --parallel tests/github-webhook-bounds.test.ts tests/dashboard-auth.test.ts tests/crm/crm-store-and-routes.test.ts`
- The webhook suite names the two boundaries in the words of the fix: `WA-022 webhook request-body boundaries > rejects a declared-oversized request before reading the body` and `> rejects a chunked body that grows past the cap during streaming`. Both pass on the branch.
- Fail-first as recorded on #517: with the old body read and the idle rule removed, three tests fail, the oversized import is accepted and the idle cookie still works three hours later; with both changes, all six pass.
- Statuses are distinguishable after the fix: 413 oversize, 401 invalid or malformed signature, 400 malformed JSON, and a signed ping still pongs.
- CI on #109 shows the shape of a mixed run: the body-cap work passed its gates, while CodeQL failed on a different file with the annotation `src/domain/learning-memory.ts:207 Potential file system race condition`. That alert is FL-008's root cause, not this one, which is why the two lessons stay separate.

## Prevention rule
Every route that accepts a body must bound it before parsing and before any authorisation step: reject a declared oversized `Content-Length` with 413, stream the remainder through one shared capped reader, and never call an unbounded `c.req.json()` or `c.req.text()` on an unauthenticated surface.

## Reusable lesson
Authentication does not protect a parser that runs before it, and a proxy address is not a client identity. Put the size decision at the socket with one shared reader, and make the throttle's input an address you can prove rather than the peer you happen to see.

## Related code
- `src/agent/media-bounds.ts` (`MEDIA_LIMITS`, `readRequestBodyTextWithCap`, `readStreamWithCap`)
- `src/server/github-webhook.ts`
- `src/server/api.ts`
- `src/server/dashboard-auth.ts` (`LOGIN_BODY_MAX_BYTES`, `LoginPolicy`)
- `src/crm/crm-routes.ts`

## Related tests
- `tests/github-webhook-bounds.test.ts`
- `tests/dashboard-auth.test.ts`
- `tests/crm/crm-store-and-routes.test.ts`

## Status
Resolved
