# 01 — Salla Cloud Integration: Architecture & Master Spec

- **Status:** Draft v1.0 (Implementation Ready)
- **Target Repo:** `imMamdouhaboammar/whatsapp-agent` (Fable Core)
- **Runtime & Stack:** Bun 1.4.4+, TypeScript (Strict), Hono, SQLite WAL
- **License Strategy:** Modular proprietary adapter (`src/integrations/salla/` or external workspace package) consuming MPL-2.0 core interfaces without polluting core files.

---

## 1. Objective & Architectural Philosophy

Transform Fable (`whatsapp-agent`) from a single-tenant self-hosted runtime into a **Multi-Tenant Salla SaaS Application** while strictly preserving the single-tenant open-source core.

### Non-Negotiable Engineering Rules for the Coding Agent
1. **Zero Core Regression:** Do not break `bun run start`, `bun run demo`, `bun run cli doctor`, or existing single-tenant `.env` workflows.
2. **Modular Isolation:** All Salla-specific OAuth, webhook parsing, token encryption, and catalog transformation MUST live under `src/salla/` (or `packages/salla-adapter/`) and communicate with Fable Core strictly via typed internal service interfaces (`SalesCatalog`, `BrandBrain`, `SendLedger`, `AccountRegistry`, `BudgetLedger`).
3. **Fail-Closed Multi-Tenancy:** Every Salla request, webhook, and background sync job MUST resolve a deterministic `merchantId` -> `brandId` / `accountId` mapping before touching storage or outbound queues. Unresolved or signature-invalid payloads fail closed immediately (`401`/`403`) with zero side effects.
4. **Meta Cloud API First:** Salla tenants default to `Meta Cloud API` (via Embedded Signup) to comply with Salla Store review policies and protect merchant numbers. Baileys MUST remain disabled for Salla SaaS tenants unless explicitly unlocked by an operator feature flag.
5. **Managed AI Quota (No BYOK for Merchants):** Merchants do not provide `GEMINI_API_KEY`. The platform injects its master LLM credentials and enforces per-tenant monthly token/micro-USD caps via Fable's existing `BudgetLedger`.

---

## 2. Target Topology

```text
                        +-----------------------------+

                        |         Salla Platform      |
                        | (OAuth Easy Mode + Webhooks)|
                        +--------------+--------------+
                                       |
                           HMAC-SHA256 / Bearer Verify
                                       v
+-----------------------------------------------------------------------+

|                Salla SaaS Control Plane (`src/salla/`)                |
|                                                                       |
|  +-------------------+   +--------------------+   +----------------+  |
|  | SallaAuthService  |   | SallaWebhookRouter |   | SallaSyncQueue |  |
|  | (Tokens & Scopes) |   | (Idempotent Ingest)|   | (Catalog/Order)|  |
|  +---------+---------+   +---------+----------+   +--------+-------+  |
|            |                       |                       |          |
+------------|-----------------------|-----------------------|----------+

             |         Tenant Context (`brandId`, `accountId`)|
             v                       v                       v
+-----------------------------------------------------------------------+

|                     Fable Core Runtime (Unmodified UX)                |
|                                                                       |
|  - Account Registry (`./data/tenants/<salla_merchant_id>/`)           |
|  - Sales Catalog & Commercial Claim Gate (`sales_catalog`)            |
|  - Store Event Log & Order Timeline (`store_events`)                  |
|  - AI Budget & Usage Ledger (Per-Plan Token Caps)                     |
|  - Outbound SendLedger (Meta Cloud API + Approved Templates)          |
+-----------------------------------------------------------------------+
```

---

## 3. Proposed Directory & Module Structure

The coding agent MUST scaffold the Salla integration cleanly inside its own boundary:

```text
src/salla/
├── index.ts                     # Public module entry & Hono sub-app mount (`/api/salla/*`)
├── config.ts                    # Salla env vars validation (Zod/typed, fail-closed when SALLA_ENABLED=1)
├── types.ts                     # Salla webhook envelopes, OAuth payloads, API DTOs
├── db/
│   ├── schema.ts                # Control-plane SQLite tables (`salla_tenants`, `salla_webhook_receipts`, `salla_abandoned_carts`)
│   └── repository.ts            # Typed CRUD with AES-256-GCM token encryption at rest
├── security/
│   ├── webhook-signature.ts     # Timing-safe Salla webhook HMAC/signature verification
│   └── token-vault.ts           # Encrypt/decrypt Salla `access_token` & `refresh_token`
├── auth/
│   ├── easy-mode-handler.ts     # Handles `app.store.authorize` & `app.installed`
│   └── token-refresher.ts       # Proactive refresh lock before `expires` timestamp
├── sync/
│   ├── catalog-sync.ts          # Maps Salla Products -> Fable `SalesCatalog` (SKU, priceCents, SAR, stock, images)
│   ├── order-sync.ts            # Maps Salla Orders -> Fable `StoreEventLog` + COD confirmation trigger
│   └── cart-recovery.ts         # Tracks `abandoned.cart` -> schedules template message -> cancels on `order.created`
├── webhooks/
│   ├── router.ts                # Hono route `POST /api/salla/webhooks` (ACK < 1500ms, durable enqueue)
│   └── handlers/
│       ├── lifecycle.ts         # `app.installed`, `app.uninstalled`, `app.subscription.*`
│       ├── catalog.ts           # `product.created`, `product.updated`, `product.deleted`, `product.available`
│       ├── orders.ts            # `order.created`, `order.status.updated`, `order.cancelled`
│       └── carts.ts             # `abandoned.cart`
└── ui-merchant/
    └── merchant-api.ts          # Simplified 4-tab API facade for Salla Merchant Dashboard
```

---

## 4. Control-Plane Data Model (`salla_control.sqlite`)

Keep Salla SaaS tenant routing and encrypted OAuth credentials in a dedicated WAL SQLite database (`${DATA_DIR}/salla_control.sqlite`), separate from individual tenant chat databases.

### 4.1 `salla_tenants`

| Column | Type | Constraints | Description |
| :--- | :--- | :--- | :--- |
| `merchant_id` | `TEXT` | `PRIMARY KEY` | Canonical Salla Merchant/Store ID (stringified integer) |
| `fable_account_id` | `TEXT` | `NOT NULL UNIQUE` | Mapped Fable account instance ID |
| `fable_brand_id` | `TEXT` | `NOT NULL UNIQUE` | Mapped Fable `brandId` (e.g. `salla_<merchant_id>`) |
| `store_name` | `TEXT` | `NOT NULL` | Store display name from Salla profile |
| `store_domain` | `TEXT` | `NULL` | Storefront URL for grounded product links |
| `currency` | `TEXT` | `NOT NULL DEFAULT 'SAR'` | Store base currency |
| `plan_tier` | `TEXT` | `NOT NULL DEFAULT 'trial'` | `trial` \| `starter` \| `growth` \| `enterprise` |
| `subscription_status` | `TEXT` | `NOT NULL DEFAULT 'active'` | `active` \| `past_due` \| `cancelled` \| `uninstalled` |
| `access_token_enc` | `TEXT` | `NOT NULL` | AES-256-GCM encrypted Salla OAuth access token |
| `refresh_token_enc` | `TEXT` | `NOT NULL` | AES-256-GCM encrypted Salla OAuth refresh token |
| `token_expires_at_ms` | `INTEGER` | `NOT NULL` | Unix epoch ms when access token expires |
| `scopes` | `TEXT` | `NOT NULL` | Space/comma-separated granted Salla OAuth scopes |
| `catalog_sync_state` | `TEXT` | `NOT NULL DEFAULT 'pending'` | `pending` \| `syncing` \| `ready` \| `error` |
| `last_catalog_sync_ms`| `INTEGER` | `NULL` | Timestamp of last full/incremental product sync |
| `whatsapp_ready` | `INTEGER` | `NOT NULL DEFAULT 0` | `1` when Meta Cloud WABA + Phone ID are verified |
| `created_at_ms` | `INTEGER` | `NOT NULL` | Creation timestamp |
| `updated_at_ms` | `INTEGER` | `NOT NULL` | Last mutation timestamp |

### 4.2 `salla_webhook_receipts` (Idempotency & Replay Ledger)

| Column | Type | Constraints | Description |
| :--- | :--- | :--- | :--- |
| `delivery_key` | `TEXT` | `PRIMARY KEY` | SHA-256 of `(merchant_id + event + payload_hash)` or Salla delivery header |
| `merchant_id` | `TEXT` | `NOT NULL` | Salla merchant ID |
| `event_name` | `TEXT` | `NOT NULL` | e.g., `order.created`, `abandoned.cart` |
| `raw_payload` | `TEXT` | `NOT NULL` | Full verified JSON envelope |
| `status` | `TEXT` | `NOT NULL DEFAULT 'queued'` | `queued` \| `processing` \| `completed` \| `dead` |
| `attempts` | `INTEGER` | `NOT NULL DEFAULT 0` | Retry counter |
| `last_error` | `TEXT` | `NULL` | Redacted error reason if failed |
| `received_at_ms` | `INTEGER` | `NOT NULL` | Ingestion timestamp |
| `processed_at_ms` | `INTEGER` | `NULL` | Completion timestamp |

---

## 5. Core Domain Mapping (Salla -> Fable)

### 5.1 Tenant Provisioning Flow
When `app.store.authorize` arrives:
1. Verify HMAC signature against `SALLA_WEBHOOK_SECRET`.
2. Encrypt `access_token` and `refresh_token` using `SALLA_TOKEN_ENCRYPTION_KEY`.
3. Provision or update row in `salla_tenants`.
4. Provision isolated tenant directory `${DATA_DIR}/tenants/salla_${merchantId}/` via Fable's `AccountRegistry` & `brandId = salla_${merchantId}`.
5. Set default persona for the tenant:
   - `dialect`: `gulf` (Saudi e-commerce friendly)
   - `mode`: `copilot` (Safe default until merchant flips to `autopilot`)
   - `consultBeforeReply`: `true`
6. Enqueue initial background job: `salla.initial_catalog_pull`.

### 5.2 Product Catalog -> Fable `SalesCatalog` & `Commercial Claim Gate`
- **SKU Resolution:** `product.sku` (fallback to `salla_prod_${product.id}` if merchant leaves SKU empty in Salla).
- **Price Conversion:** Convert Salla decimal amount (e.g., `149.50 SAR`) strictly via integer math (`Math.round(amount * 100)`) -> `priceCents = 14950`, `currency = product.price.currency || 'SAR'`.
- **Stock & Availability:** If `product.status !== 'sale'` or `product.is_available === false`, force `stockCount = 0` so Fable's **Commercial Claim Gate** blocks the AI from promising unavailable items.
• Checkout/Product URL: Store product.urls.customer inside presentationText / product metadata so the AI shares official Salla product links.

5.3 Subscription & Billing Enforcement

Map Salla billing webhooks (app.subscription.started, app.subscription.renewed, app.subscription.expired, app.subscription.canceled, app.uninstalled) directly to tenant runtime gates:
• active / trial: Update Fable BudgetLedger ceiling according to plan tier (starter vs growth) and allow inbound/outbound processing.
• expired / canceled: Immediately pause proactive outbound (abandoned.cart & broadcasts) and switch chat policy to human (no LLM spend on unpaid tenants).
• uninstalled: Revoke stored tokens (overwrite ciphertext with tombstones), disconnect active webhooks, and mark tenant uninstalled while retaining legal audit logs per retention policy.

6. New Environment Variables Contract

Add to .env.example under an isolated # --- Salla SaaS Integration (Optional) --- block. If SALLA_ENABLED=0 (default), none of these are required. If SALLA_ENABLED=1, boot MUST fail closed if any required key is missing or malformed:
dotenv
SALLA_ENABLED=0
SALLA_CLIENT_ID=
SALLA_CLIENT_SECRET=
SALLA_WEBHOOK_SECRET=
SALLA_TOKEN_ENCRYPTION_KEY=        # 64-char hex (32 bytes) for AES-256-GCM token storage
SALLA_API_BASE_URL=https://salla.dev
SALLA_DEFAULT_PLAN_BUDGET_MICRO_USD=5000000

7. Phased Implementation Roadmap (Spec Series)

To keep PRs small, verifiable, and anti-slop, the coding agent will execute this across 4 modular specs:
• Doc 01 (This File): Master Architecture, Isolation Rules, Control-Plane Schema & Domain Mapping.
• Doc 02 (02-salla-oauth-and-webhooks.md): Exact Salla Easy-Mode OAuth lifecycle, HMAC verification, token refresh mutex, and durable webhook ingestion (<1.5s ACK).
• Doc 03 (03-salla-catalog-orders-carts.md): Pagination sync engine for Salla Products, Commercial Claim Gate wiring, Abandoned Cart recovery state machine, and COD (Cash on Delivery) WhatsApp confirmation flow.
• Doc 04 (04-salla-merchant-cockpit-and-billing.md): Simplified 4-tab Merchant UI mode, Meta Embedded Signup flow, Salla App Subscription tier enforcement, and E2E test fixtures.

8. Definition of Done (Acceptance Gates for Phase 1 Scaffolding)

Before moving to Doc 02 implementation, the agent's Phase 1 PR must pass:
• SALLA_ENABLED=0 runs existing bun test --parallel, bun run typecheck, and bun run lint:ts with zero behavioral changes.
• SALLA_ENABLED=1 with missing SALLA_WEBHOOK_SECRET or invalid SALLA_TOKEN_ENCRYPTION_KEY fails closed at startup with a typed configuration error.
• salla_control.sqlite initializes cleanly in WAL mode with migrations and unit tests covering AES-256-GCM token encryption/decryption roundtrips (tampered ciphertext must throw).
• Tenant ID normalization rejects path traversal or malformed merchant_id values (/ or .. strictly refused).
