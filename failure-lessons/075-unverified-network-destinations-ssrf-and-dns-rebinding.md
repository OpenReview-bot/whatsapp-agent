# FL-075: Unverified Network Destinations (SSRF and DNS Rebinding)

## Context
Both directions of the network boundary: outbound webhook delivery in `src/crm/webhook-dispatcher.ts` and `src/agent/broadcast-*`, and inbound requests to the main listener in `src/server/api.ts`. Mined from closed PRs #420, #457 (refs #442, plus #448 L1), and the follow-up test PR #471 (issue #438).

## What happened
Outbound: `checkWebhookUrl` compared the literal hostname against a private-IPv4 regex plus `localhost`, `::1` and `.local`, and `deliverWebhookEvent` called `fetch` with default redirect following. On the baseline commit `0405a53` all of these were accepted: `https://[::ffff:127.0.0.1]/hook` (WHATWG-normalises to `::ffff:7f00:1`), `https://[2002:a9fe:a9fe::]/hook` (6to4 embedding of `169.254.169.254`), `https://100.64.1.1/hook` (CGNAT), `https://localhost./hook` (trailing dot), and `https://user:pass@host/hook`. A hostname was never resolved, so `metadata.google.internal` passed untouched and a real TCP connect to `::1:443` was attempted from the lab.

Inbound: the main listener had no Host validation, and the origin guard compared `Origin` against an effective origin derived from `Host` and `X-Forwarded-Host`. A rebinding origin therefore matched itself. In tokenless loopback mode any website could rebind a hostname to `127.0.0.1` and drive the full API. Proven red before the fix: a live loopback socket request with `Host: evil.example` and `Origin: http://evil.example` executed `POST /api/disconnect` with 200.

## Observable symptom
A webhook URL pointing at loopback, link-local metadata or a private range was accepted and delivered. A request arriving with a foreign Host header was served as if it were the configured origin.

## Impact
Server-side request forgery from the product into the host network and the cloud metadata service, and full remote control of the local API from any page the owner visited while running in tokenless mode, including sends and workspace reset.

## Incorrect assumption
That a string comparison against a hostname is a destination check, and that the Host header identifies the server. Both are caller-controlled input.

## Root cause
Confirmed: destination identity was inferred from syntax rather than established by resolution. The guard inspected the URL text, never the resolved address, and never the addresses a redirect led to. On the inbound side the same mistake appeared as trust in a header for deciding the server's own origin.

## Why the architecture allowed it
URL validation was written once, as a regex, in the webhook dispatcher, and reused as the definition of safety. There was no shared outbound guard module, no resolution step, and no Host allowlist, because in the intended deployment the listener is loopback-only and that was treated as sufficient protection.

## Fix
1. `src/security/ssrf-guard.ts` parses the address as octets, classifies IPv4, IPv6, IPv4-mapped, 6to4, CGNAT and link-local forms, resolves the hostname, rejects non-public destinations, refuses embedded credentials, and applies the same check to every redirect hop. It is used by CRM webhooks, funnel targets and broadcast media.
2. `deliverWebhookEvent` no longer follows redirects blindly; each hop is re-validated.
3. The main listener pins the Host it serves (`tests/host-pinning.test.ts`), so a rebinding origin no longer derives a matching origin, and the origin guard no longer accepts an origin derived from `X-Forwarded-Host`.
4. Cookie `Secure` no longer trusts `X-Forwarded-Proto` unless a proxy is declared (#448 L1).
5. #471 landed the security-lab probes as regression tests so the bypass list cannot quietly regress.

## Verification
- `bun test --parallel tests/security/ssrf-guard.test.ts tests/crm/webhook-ssrf.test.ts tests/funnel/ssrf.test.ts tests/host-pinning.test.ts`
- Red first: the probes that returned 201 Created on the baseline now return a validation error, and the rebinding request that executed `POST /api/disconnect` with 200 now fails.
- Lab evidence recorded on #471: `https://[::1]/hook` returned 201 and attempted a real TCP connect before the fix.

## Prevention rule
A destination is verified by resolving it and classifying every resulting address, on every redirect hop, and a server never derives its own origin from a request header; the listener serves one pinned Host and treats all forwarded headers as caller input unless a proxy is declared.

## Reusable lesson
Network trust is decided at the socket, not in the URL string. Anything that takes a caller-supplied address, outbound or inbound, needs resolution plus classification, and the same check must run again wherever the destination can change.

## Related code
- `src/security/ssrf-guard.ts`
- `src/crm/webhook-dispatcher.ts`
- `src/server/api.ts`
- `src/funnel/default-engine.ts`

## Related tests
- `tests/security/ssrf-guard.test.ts`
- `tests/crm/webhook-ssrf.test.ts`
- `tests/funnel/ssrf.test.ts`
- `tests/host-pinning.test.ts`

## Status
Resolved
