# Inbound Event Webhooks & Proactive Trigger Pipeline

Fable accepts real-time commerce and automation webhooks from **Salla (سلة)**, **Zid (زد)**, **Shopify**, **WooCommerce**, and **Generic / Zapier / n8n / Make** endpoints, persists them in SQLite, and delivers ban-safe proactive WhatsApp messages with automatic two-way AI order context.

## Environment Variables

- `DEFAULT_WEBHOOK_COUNTRY_CODE` — Optional default country calling code (for example `966` for KSA or `20` for Egypt) used by `normalizePhoneToWhatsAppJid` to convert local numbers such as `05xxxxxxxx` or `01xxxxxxxxx` to E.164 WhatsApp JIDs.
- `WEBHOOK_QUEUE_MIN_JITTER_MS` — Minimum randomized cooldown delay in milliseconds between consecutive queued webhook sends (default `4000`).
- `WEBHOOK_QUEUE_MAX_JITTER_MS` — Maximum randomized cooldown delay in milliseconds between consecutive queued webhook sends (default `11000`).

HMAC signing secrets stored per endpoint are encrypted at rest with AES-256-GCM using `WA_MCP_CREDENTIAL_KEY` / `ENCRYPTION_KEY` (see [MCP_SYSTEM.md](./MCP_SYSTEM.md)).

## REST Endpoints

- `POST /api/webhooks/inbound/:token` — Public fast-ack intake (`202 Accepted`). Enforces a 256 KB body cap (`413`), constant-time token matching, optional HMAC verification (`X-Shopify-Hmac-Sha256`, `X-WC-Webhook-Signature`, `X-Salla-Signature`, `X-Zid-Signature`, `X-Webhook-Signature`), `idempotency_key` deduplication, and automatic cancellation of pending `cart.abandoned` jobs when `order.created` arrives for the same phone number.
- `GET /api/webhooks/endpoints` — Owner-only list of endpoints (masked secrets `••••••••`), queue stats, and source presets.
- `POST /api/webhooks/endpoints` — Owner-only endpoint creation (returns the secret URL once).
- `PATCH /api/webhooks/endpoints/:id` — Owner-only update for name, enabled state, encrypted HMAC secret, and Arabic/English templates/delays/COD toggles.
- `POST /api/webhooks/endpoints/:id/rotate-token` — Owner-only token rotation.
- `POST /api/webhooks/endpoints/:id/simulate` — Owner-only end-to-end test order/cart simulator.
- `GET /api/webhooks/endpoints/queue` — Owner-only recent 50 outbound queue deliveries and counts.
- `POST /api/webhooks/endpoints/queue/:jobId/retry` — Owner-only retry of a failed/cancelled job.
- `POST /api/webhooks/endpoints/queue/:jobId/cancel` — Owner-only cancellation of a pending/failed job.
- `DELETE /api/webhooks/endpoints/:id` — Owner-only deletion.

## Two-Way AI Context Continuity

When the outbound worker delivers a proactive notification via `SendIntentService.sendSystemText(...)` (with `composing` presence delay and randomized cooldown jitter), it stores a `[SYSTEM EVENT CONTEXT]` contact memory for that JID. The moderator prompt builder retains `[SYSTEM EVENT CONTEXT]` memories even on short replies like `"تأكيد"` or `"Confirm"` so the AI can confirm, update, or escalate order actions immediately.
