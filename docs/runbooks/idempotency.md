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
- A reservation holds its key for 60s (`IDEMPOTENCY_RESERVATION_MS`).
  If the process dies mid-effect, the lapsed reservation is taken over
  by the next request; the old owner's late completion cannot overwrite
  the new receipt.
- An effect that throws or answers 5xx releases its reservation, so
  the retry executes instead of replaying a failure. A 429 from the
  reaction route also releases (transient refusal). Validation errors
  (400/401/403/404) are answered before reservation and never stored.
- If storing the receipt fails after a successful effect, the success
  is still returned — answering an error would make the client retry
  into a duplicate — and `idempotency_receipt_write_failed` is logged.
  A reservation failure likewise falls back to executing unprotected
  (`idempotency_reserve_failed`), never worse than before receipts.
- Stored responses include one-time secrets (a minted API key, a
  webhook secret) so a retry recovers the credential it missed instead
  of minting a second one. Receipts inherit the database file's
  protections and expire within 24h; receipts about a contact carry
  its `chat_id` and are exported/erased with the contact (#249).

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
