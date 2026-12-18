# Idempotency receipts runbook (#454)

Write routes that create something or send something accept an
`Idempotency-Key` header (dashboard sends also accept their existing
`clientMutationId`). The first request with a key reserves it, executes,
and stores its response as a receipt; retries then resolve against the
receipt instead of re-executing. This is the reserve-before-effect
pattern from DeskcommCRM's `lib/api/idempotency.ts`, adapted to the
local SQLite store.

## The contract

| Retry shape | Answer |
|---|---|
| Same key, same body, first request finished | Stored response, byte for byte, with `Idempotency-Replayed: true`. No second send, webhook, key, or row. |
| Same key, different body | `409` `idempotency_conflict`. The key is wrong; use a new one for a new operation. |
| Same key, same body, first request still running | `409` `idempotency_in_progress` with `Retry-After`. Retry with the same key. |
| Prior write did not report a definite outcome | `409` `idempotency_uncertain`. Inspect the operation before retrying. |
| Receipt storage unavailable | `503` `idempotency_unavailable`. The keyed write was not started. |
| Credential creation replay | `409` `idempotency_credential_already_issued`. It does not return the secret again or create a second credential. |
| Same key after 24h | A new operation; the receipt has expired. |
| No key | Executes exactly as before receipts existed. |
| Key over 255 chars or with control characters | `400` `idempotency_key_invalid`, before any effect. |

Keys are scoped: public API writes scope to the API key id + route, so
the same client key under two API keys is two independent operations.
Dashboard writes scope to the owner session (browser epoch, or the
shared owner identity for bearer/local callers) + route. A retry after
re-login lands in a new session scope; sends stay protected by the
SendLedger's own source dedupe, which remains the second line of
defense on every send route.

## Covered writes

- Public API: `POST /api/v1/messages`, `POST /api/v1/contacts`.
- CRM creations: contacts import, tags, tag-on-contact, quick replies
  (create + render), automations, API keys, webhooks (create + test).
- Dashboard sends: messages, voice, stickers, reactions.
- Dossier appends: facts, commitments, contact memories.

State-setting writes (PATCH/PUT/DELETE, stage changes, style) are not
covered: replaying them converges to the same state. Broadcast campaign
transitions and draft approvals are guarded by their own state
machines, MCP tools dedupe through ledger source ids, and the
send-intent retry endpoint dedupes through its parent intent.

## Windows and failure semantics

- A completed receipt replays for 24h (`IDEMPOTENCY_TTL_MS`).
- A reservation reports in progress for 60s. If it remains unfinished
  after that, the same key reports an uncertain outcome; another request
  cannot take over or bind that key to a different body.
- A thrown error or 5xx keeps the reservation because the effect may
  already have occurred. A route that explicitly knows no effect happened
  may release its reservation (for example, a reaction rate limit).
- A failed reservation returns 503 before the effect. If the effect
  succeeded but storing its receipt fails, the original success still
  returns; later attempts cannot take over the unfinished reservation.
- API key and webhook creation secrets appear only in the first response,
  never in the receipt. If that response was lost, verify the resource in
  the dashboard before revoking or replacing it.
- Receipts expire after 24h. Check uncertain writes before retrying, even
  after expiration. Contact-scoped receipts carry `chat_id` and are
  exported and erased with the contact.

## Operator surfaces

- `GET /api/db/idempotency` — receipt counts by state plus the two
  windows. Counts only; keys and bodies never leave through it.
- Logs: `idempotency_replay`, `idempotency_conflict`,
  `idempotency_in_progress`, `idempotency_reservation_takeover`, and
  the failure events above, each with the route label only.
- Pruning: the retention lifecycle (#452) deletes expired receipts on
  its sweep (it detects the table at runtime). Each reservation also
  prunes a bounded batch of expired rows, so the table stays bounded
  even with retention disabled.
