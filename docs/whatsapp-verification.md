# WhatsApp number verification (#493)

Before the first send to a number, a broadcast, or a contact import, the
agent checks that the number is actually registered on WhatsApp. Sends to
unregistered numbers waste quota, pollute delivery statistics, and raise
account-ban risk; a proven not-on-WhatsApp verdict now stops them at the
gate with the reason surfaced, while every uncertain case proceeds.

## How it works

- **Probe (Baileys only).** The Baileys `onWhatsApp` USync query answers
  per number: a returned entry means registered, a missing entry on a
  successful query means not registered, and an empty/failed answer means
  the query itself failed. Registered numbers also resolve their LID
  through the signal repository and seed the transport-JID cache.
- **TTL cache.** Verdicts persist in `whatsapp_verification` keyed by
  canonical phone digits (normalization always runs first, so `+20…`,
  `0020…`, and local variants share one verdict). Positive verdicts stay
  fresh for `whatsappVerificationPositiveTtlDays` (default 30 days,
  1–365); negative verdicts for `whatsappVerificationNegativeTtlDays`
  (default 7 days, 1–90) — shorter, because a number may register later.
  Stale verdicts recheck live on next use; rows prune 30 days past expiry.
- **Fail-safe.** Only a proven `not_on_whatsapp` blocks anything. A
  transport failure, a disconnected socket, a rate-guard cooldown, or an
  unsupported transport all yield `unknown`, and unknown always proceeds.
  A failed check can never write a negative verdict.
- **Proven-history warm start.** A chat with stored inbound messages is
  registered by definition; its first verdict is recorded from that
  history (`source: inbound`) without a live query. Live inbound
  messages, accepted sends, and delivery receipts refresh the cache the
  same way, and an inbound message flips a negative verdict when a number
  registers and writes.
- **Rate guard.** Concurrent checks for the same number coalesce into one
  in-flight query; batch preflights chunk at 20 numbers per transport
  query with at most 2 concurrent batches; a failed attempt cools its
  number down for 5 minutes; three consecutive batch failures open a
  circuit breaker (60 s, doubling to a 10-minute cap) so a sick transport
  is never hammered.
- **LID capture.** A verified pairing stores the LID on the verdict,
  observes both aliases in contact identity, and queues a
  `transport_candidate` review when no verified pairing exists yet. A
  verified merge still requires the directory's evidence adapters — this
  check alone never merges identities.
- **Invalidation.** Contact merges invalidate both sides' verdicts, and
  an import that replaces a stored phone number invalidates the old
  number's verdict, so the next send re-verifies against the new binding.

## Where the gate applies

- **Send ledger.** `SendIntentService.dispatch` checks beside the
  outbound refusal: a proven not-on-WhatsApp intent fails queued with
  reason `not_on_whatsapp` (classified permanent) and never reaches the
  transport. Groups, newsletters, and other non-phone chats are not
  checked.
- **Broadcasts.** Campaign creation runs a batched preflight before any
  personalization spend; proven not-on-WhatsApp contacts are created as
  `skipped` recipients with the reason surfaced. Dispatch rechecks beside
  the opt-out check (a verdict may flip after approval), and follow-ups
  skip a number deregistered since the original send without touching
  its confirmed delivery.
- **Contact import.** `POST /api/crm/contacts/import` verifies imported
  rows and reports a `verification` summary (`checked`, `onWhatsapp`,
  `notOnWhatsapp`, `unknown`). Everyone still imports — a number may
  register later — but the cached verdict gates sends immediately.

## Operator surface

- **Dashboard:** Settings → Models & providers → *WhatsApp number
  verification* — toggle, both TTLs, cache statistics, recent verdicts,
  and a manual recheck.
- **API:** `GET /api/verification/stats`, `GET
  /api/verification/contact?chatId=…|phone=…`, `POST
  /api/verification/recheck`, `POST /api/verification/verify` (1–100
  numbers). `/api/status` carries the same statistics.
- **MCP:** `whatsapp_get_verification_stats`,
  `whatsapp_get_contact_verification`, `whatsapp_recheck_whatsapp_number`,
  `whatsapp_list_verification_records`.
- **Events:** verdict creation and flips emit the catalog event
  `contact.verification_updated` (registration metadata only) over
  webhooks and SSE.

## Meta Cloud

The Cloud API validates recipients server-side at send time and offers no
pre-send registration lookup, so verification reports `supported: false`
there and no verdict is faked. The capability matrix carries the same
honest row (`whatsapp-verification`).
