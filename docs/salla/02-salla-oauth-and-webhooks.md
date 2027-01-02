# 02 — Salla OAuth Lifecycle, Token Vault & Durable Webhooks

- **Status:** Draft v1.0 (Implementation Ready)
- **Prerequisite:** `01-salla-architecture-and-master-spec.md`
- **Target Modules:** `src/salla/security/*`, `src/salla/auth/*`, `src/salla/webhooks/*`
- **Runtime:** Bun 1.4.4+, Hono, Node `crypto` (WebCrypto / `node:crypto`), SQLite WAL

---

## 1. Scope & Execution Contract

This document defines the exact security, authentication, and event-ingestion boundaries between Salla's cloud servers and Fable's Salla Control Plane (`src/salla/`).

### Strict Agent Guardrails
1. **Easy Mode OAuth Only (Default):** Salla recommends Easy Mode OAuth where Salla delivers `access_token` and `refresh_token` directly via the `app.store.authorize` webhook event upon store installation. Do **not** build a legacy Custom-Mode OAuth redirect flow unless explicitly needed later.
2. **Fast Webhook ACK (`< 1500ms`):** Salla enforces strict webhook response timeouts and disables endpoints that stall. `POST /api/salla/webhooks` MUST verify signature, persist the receipt into `salla_webhook_receipts` inside a single SQLite transaction, and return HTTP `200` immediately **before** executing any Salla REST API calls or LLM operations.
3. **Zero Token Leakage:** Raw `access_token` and `refresh_token` values MUST NEVER appear in logs, error messages, SQLite webhook payloads after extraction, or HTTP responses.

---

## 2. Token Vault (`src/salla/security/token-vault.ts`)

Encrypt all Salla OAuth tokens at rest using **AES-256-GCM** keyed by `SALLA_TOKEN_ENCRYPTION_KEY` (32-byte key encoded as 64 hex characters).

### 2.1 Ciphertext Wire Format
Store encrypted strings in `salla_tenants` using a versioned, self-contained delimiter format:
```text
v1:<iv_hex_24_chars>:<auth_tag_hex_32_chars>:<ciphertext_hex>

2.2 Required Functions & Failure Modes

• encryptToken(plaintext: string, keyHex: string): string
	• Generates a cryptographically random 12-byte (96-bit) IV via crypto.randomBytes(12) per encryption call.
	• Throws SallaCryptoError('INVALID_KEY') if keyHex is not 64 valid hex characters.
	• Throws SallaCryptoError('EMPTY_PLAINTEXT') if plaintext is empty.
• decryptToken(encoded: string, keyHex: string): string
	• Splits on : and verifies prefix v1, 24-char IV, and 32-char auth tag.
	• Any tampering with IV, tag, or ciphertext MUST fail authentication and throw SallaCryptoError('DECRYPT_FAILED') without leaking partial bytes.
• redactSecrets(input: unknown): unknown
	• Recursive sanitizer used by error loggers that masks access_token, refresh_token, Authorization, and SALLA_WEBHOOK_SECRET with "[REDACTED]".

3. Webhook Signature Verification (src/salla/security/webhook-signature.ts)

Salla signs every webhook HTTP request with an HMAC-SHA256 digest using your App's SALLA_WEBHOOK_SECRET (sent in header X-Salla-Signature or Authorization depending on app webhook security mode).

3.1 Verification Pipeline

1. Read Raw Body First: Extract the exact raw UTF-8 request body string (await c.req.text()) before calling JSON.parse(). Never re-serialize a parsed JSON object to compute HMAC.
2. Extract Signature Header:
	• Read c.req.header('x-salla-signature').
	• If missing or empty, fail closed with HTTP 401 Unauthorized ({ ok: false, error: "missing_signature" }).
3. Constant-Time Comparison:
	• Compute expected hex digest: crypto.createHmac('sha256', webhookSecret).update(rawBody, 'utf8').digest('hex').
	• Normalize both expected and received digests to lowercase ASCII buffers of equal byte length.
	• Compare strictly with crypto.timingSafeEqual(expectedBuf, receivedBuf).
	• On mismatch or length inequality, return HTTP 401 Unauthorized ({ ok: false, error: "invalid_signature" }).

4. Easy Mode OAuth & Token Refresh (src/salla/auth/*)

4.1 app.store.authorize Payload Contract

When a merchant installs or re-authorizes the app in Salla, Salla sends:
json
{
  "event": "app.store.authorize",
  "merchant": 123456789,
  "created_at": "2027-01-01 08:50:00",
  "data": {
    "access_token": "eyJ0eXAi...",
    "expires": 1798793400,
    "refresh_token": "def50200...",
    "scope": "offline_access settings.read products.read orders.read customers.read carts.read",
    "token_type": "Bearer"
  }
}

4.2 Handler Execution Steps (easy-mode-handler.ts)

1. Validate merchant ID with strict regex /^[1-9][0-9]{0,19}$/ (prevents path traversal).
2. Normalize expires: Salla sends Unix seconds (1798793400). Multiply by 1000 if < 1e12 to store canonical token_expires_at_ms.
3. Encrypt data.access_token and data.refresh_token via TokenVault.
4. Scrub Raw Payload Before Persistence: Replace data.access_token and data.refresh_token with "[REDACTED_AT_INGEST]" before storing the JSON in salla_webhook_receipts so raw tokens never touch disk unencrypted.
5. Upsert salla_tenants row (subscription_status = 'active').
6. Fetch store profile (GET https://salla.dev) to populate store_name, store_domain, and currency.
7. Provision isolated Fable tenant workspace (brandId = salla_${merchantId}) and trigger salla.initial_catalog_pull.

4.3 Proactive Token Refresh with Single-Flight Mutex (token-refresher.ts)

Salla access tokens expire (~14 days). Concurrent sync jobs for the same merchant MUST NOT trigger parallel refresh calls (which would invalidate the rotating refresh_token).
• Refresh Threshold: Refresh proactively if Date.now() >= tenant.token_expires_at_ms - 5 * 60 * 1000 (5-minute safety buffer) OR if a Salla API call returns HTTP 401.
• In-Process Single-Flight Lock: Maintain a Map<string, Promise<string>> keyed by merchantId. If a refresh is already in flight for merchantId, await the existing promise instead of issuing a second HTTP call.
• Token Endpoint Request:http
POST https://salla.sa
Content-Type: application/x-www-form-urlencoded

grant_type=refresh_token&client_id=<SALLA_CLIENT_ID>&client_secret=<SALLA_CLIENT_SECRET>&refresh_token=<DECRYPTED_REFRESH_TOKEN>
• Failure Handling: If Salla returns 400/401 (invalid_grant), mark tenant subscription_status = 'reauth_required', pause outbound jobs for that tenant, and surface a reconnect banner in the Merchant UI.

5. Durable Webhook Ingestion & Worker (src/salla/webhooks/*)

5.1 HTTP Route: POST /api/salla/webhooks

1. Verify X-Salla-Signature (Section 3).
2. Parse JSON envelope; validate presence of event (string) and merchant (number/string). Return 400 Bad Request if malformed.
3. Compute deterministic delivery_key:
	• Use c.req.header('x-salla-delivery-id') if present; otherwise compute sha256("${merchantId}:${event}:${created_at}:${sha256(scrubbedBody)}").
4. Scrub any access_token / refresh_token fields if event === 'app.store.authorize'.
5. Insert into salla_webhook_receipts with ON CONFLICT(delivery_key) DO NOTHING.
	• If changes === 0 (duplicate retry from Salla), return 200 OK ({ ok: true, duplicate: true }) immediately.
6. Emit internal non-blocking signal (worker.wake()) and return 200 OK ({ ok: true, deliveryKey }).

5.2 Supported Webhook Event Matrix

Salla Event	Handler Module	Action in Fable
app.store.authorize
	auth/easy-mode-handler.ts	Encrypt & store tokens, provision Fable tenant, start catalog sync
app.installed
	webhooks/handlers/lifecycle.ts	Record install metadata & initialize default copilot persona
app.uninstalled
	webhooks/handlers/lifecycle.ts	Wipe encrypted tokens ("REVOKED"), pause outbound, mark uninstalled
app.subscription.started / renewed
	webhooks/handlers/lifecycle.ts	Set subscription_status = 'active', update plan_tier & BudgetLedger cap
app.subscription.expired / canceled
	webhooks/handlers/lifecycle.ts	Set subscription_status = 'expired', downgrade chat policy to human
product.created / updated / available
	webhooks/handlers/catalog.ts	Upsert single SKU into Fable SalesCatalog with updated price/stock
product.deleted
	webhooks/handlers/catalog.ts	Set stockCount = 0 / archive SKU in SalesCatalog
order.created
	webhooks/handlers/orders.ts	Log order in StoreEventLog, cancel active abandoned.cart for customer, trigger COD check
order.status.updated / cancelled
	webhooks/handlers/orders.ts	Append state transition to order_timeline & send template status update if enabled
abandoned.cart
	webhooks/handlers/carts.ts	Register cart in salla_abandoned_carts and schedule delayed recovery message

5.3 Background Queue Retry Ladder & Dead-Letter Handling

• Polling / Wake Loop: Worker claims rows where status = 'queued' (or status = 'processing' with stale lease > 60s) ordered by received_at_ms ASC.
• Exponential Backoff: On transient error (network timeout, HTTP 429/5xx from Salla API), increment attempts and set next_attempt_at_ms = now + min(300_000, 2000 * 2^attempts).
• Dead-Letter Threshold: After attempts >= 5, mark status = 'dead' and record redacted error in last_error.
• Graceful Shutdown: Hook into Fable's existing SIGINT/SIGTERM shutdown lifecycle so in-flight webhook workers finish their current SQLite transaction cleanly before process exit.

6. Verification & Test Suite (tests/salla/oauth-and-webhooks.test.ts)

The coding agent MUST implement unit and integration tests covering:
1. Signature Security: Rejects missing signature (401), tampered body (401), wrong secret (401), and accepts valid HMAC-SHA256 (200).
2. Token Scrubbing: Sending a simulated app.store.authorize webhook stores encrypted tokens in salla_tenants while salla_webhook_receipts.raw_payload contains zero occurrences of the plaintext access_token or refresh_token.
3. Idempotent Deduplication: Replaying the identical webhook payload twice executes the handler side effect once and returns 200 on both calls.
4. Refresh Mutex: Firing 5 concurrent getValidAccessToken(merchantId) calls for an expired token triggers exactly 1 HTTP POST to accounts.salla.sa/oauth2/token.
5. Lifecycle Fail-Closed: Sending app.uninstalled overwrites access_token_enc and refresh_token_enc with "REVOKED" and switches tenant chat mode to human.
