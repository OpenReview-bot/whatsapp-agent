# FL-075: Unverified Network Destinations (SSRF and DNS Rebinding)

## Context
Both directions of the network boundary: outbound delivery to caller-supplied webhook URLs (`src/crm/webhook-dispatcher.ts`, plus broadcast media and funnel targets), and inbound requests to the main listener (`src/server/api.ts`, `src/server/host-pinning.ts`). Mined from PR #420 (landed `3234aef`), PR #457 (refs #442 and #448 L1, landed `38d4362`) and the follow-up test PR #471 (issue #438, landed `92d31cf`).

## What happened
Outbound, `checkWebhookUrl` compared the literal hostname against a private-IPv4 regex plus `localhost`, `::1` and `.local`, and `deliverWebhookEvent` called `fetch` with default redirect following. On baseline `0405a53` every one of these was accepted: `https://[::ffff:127.0.0.1]/hook`, `https://[2002:a9fe:a9fe::]/hook` (6to4 embedding `169.254.169.254`), `https://100.64.1.1/hook` (CGNAT), `https://localhost./hook` (trailing dot), and `https://user:pass@host/hook`. The lab probes recorded on #471 add the rest: `https://[::1]/hook` returned 201 Created and attempted a real TCP connect to `::1:443`, and `https://metadata.google.internal/hook` was accepted because the hostname was never resolved.

Inbound, the listener had no Host validation, and the origin guard compared `Origin` against an effective origin derived from `Host` and `X-Forwarded-Host`, so a rebinding origin matched itself. In tokenless loopback mode, which `assertSafeDashboardBind` permits, any website could rebind a hostname to `127.0.0.1` and drive the full API. Proven red before the fix: a live loopback request with `Host: evil.example` and `Origin: http://evil.example` executed `POST /api/disconnect` with 200.

## Observable symptom
A webhook URL pointing at loopback, link-local metadata or a private range was accepted and delivered. A request arriving with a foreign Host was served as if it were the configured origin, and with the owner's token it could also pass the origin check.

## Impact
Server-side request forgery from the product into the host network and the cloud metadata service, and full remote control of the local API from any page the owner had open while the app ran in tokenless mode, including sends and workspace reset.

## Incorrect assumption
That a string comparison against a hostname is a destination check, and that the Host header identifies the server. Both are caller-controlled input, and the same address has many spellings.

## Root cause
Confirmed, and the guard states it in its own header comment: destination identity was inferred from syntax rather than established by resolution. On the inbound side the same mistake appeared as trust in a header for deciding the server's own origin.

## Why the architecture allowed it
URL validation was written once, as a regex in the webhook dispatcher, and reused as the definition of safety. There was no shared outbound guard module and no resolution step, because in the intended deployment the listener is loopback-only and that was treated as sufficient protection.

## Fix
`src/security/ssrf-guard.ts` classifies addresses from parsed octets and resolves names, with the reasoning kept next to the code:

```ts
// Addresses are classified from their parsed octets, never string
// prefixes: the same address has many spellings (`::ffff:127.0.0.1`
// normalizes to `::ffff:7f00:1`), and the IPv6 transition prefixes
// (6to4, NAT64, Teredo) embed an IPv4 inside a global-looking prefix.
// Anything that fails to parse is treated as reserved — this is an
// allowlist of publicly routable space, so "unrecognised" means
// "do not connect".
```

It is used by CRM webhooks, funnel targets and broadcast media, and every redirect hop is re-validated rather than followed blindly. `src/server/host-pinning.ts` then pins the Host before anything can act on the request:

```ts
+  // #442: pin Host before anything else can act on the request. Only loopback
+  // and operator-configured hosts reach the API in any mode, so a rebound
+  // foreign origin cannot match itself into a same-origin pass below.
```

with `evaluateHostPinning` returning the effective origin so the origin guard no longer derives one from `X-Forwarded-Host` (note: in token mode, `evaluateHostPinning` also permits non-loopback IP-literal hosts while still requiring API authentication). Cookie `Secure` stopped trusting `X-Forwarded-Proto` unless a proxy is declared (#448 L1). #471 landed the lab probes as regression tests so the bypass list cannot quietly regress.

## Verification
- `bun test --parallel tests/security/ssrf-guard.test.ts tests/crm/webhook-ssrf.test.ts tests/funnel/ssrf.test.ts tests/host-pinning.test.ts`
- The host-pinning suite names the attack in its own words: `host pinning on the main listener (#442) > tokenless mode: a rebound foreign Host cannot read or mutate the local-owner API`, alongside `> a Host header that disagrees with the request URL host is rejected` and `> token mode: a foreign Host never reaches the API, even with a valid owner token`. All pass on the branch.
- The SSRF suite carries the lab probes as cases: `webhook SSRF DNS guard (#412) > lab #438: metadata.google.internal is rejected and never delivered` and `> lab #438: a public name resolving to loopback at delivery time is refused`.
- Red first: those probes returned 201 Created on the baseline, and the rebinding request executed `POST /api/disconnect` with 200.

## Prevention rule
A destination is verified by resolving it and classifying every resulting address, on every redirect hop, and a server never derives its own origin from a request header: the listener serves one pinned Host and treats all forwarded headers as caller input unless a proxy is declared.

## Reusable lesson
Network trust is decided at the socket, not in the URL string. Anything that takes a caller-supplied address, outbound or inbound, needs resolution plus classification, and the same check must run again wherever the destination can change.

## Related code
- `src/security/ssrf-guard.ts`
- `src/crm/webhook-dispatcher.ts`
- `src/server/host-pinning.ts`
- `src/server/api.ts`
- `src/funnel/default-engine.ts`

## Related tests
- `tests/security/ssrf-guard.test.ts`
- `tests/crm/webhook-ssrf.test.ts`
- `tests/funnel/ssrf.test.ts`
- `tests/host-pinning.test.ts`

## Status
Resolved
