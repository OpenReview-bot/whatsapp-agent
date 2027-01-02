# 03 — Salla Catalog Sync, Abandoned Carts & COD Order Flows

- **Status:** Draft v1.0 (Implementation Ready)
- **Prerequisites:** `01-salla-architecture-and-master-spec.md`, `02-salla-oauth-and-webhooks.md`
- **Target Modules:** `src/salla/sync/*`, `src/salla/webhooks/handlers/{catalog,orders,carts}.ts`, `src/salla/db/*`
- **Core Touchpoints:** Fable `SalesCatalog`, `CommercialClaimGate`, `StoreEventLog`, `SendLedger`, `MetaTemplates`

---

## 1. Scope & Revenue-Critical Workflows

This specification implements the three core e-commerce loops that justify a recurring Salla merchant subscription:
1. **Grounded Product Catalog Sync:** Keeps Fable's `SalesCatalog` and **Commercial Claim Gate** synchronized with Salla products, variants, sale prices, and stock levels so the AI never hallucinates prices or promises out-of-stock items.
2. **Abandoned Cart Recovery State Machine:** Ingests Salla abandoned carts, schedules an approved Meta WhatsApp template with a direct checkout link, and atomically cancels pending reminders the instant the customer completes an order.
3. **Order Lifecycle & COD (Cash-on-Delivery) Confirmation:** Tracks orders in Fable's `StoreEventLog`, sends interactive WhatsApp confirmation buttons (`تأكيد الطلب` / `إلغاء الطلب`) for COD orders to cut return losses, and updates order notes/tags in Salla.

---

## 2. Salla REST Client & Rate-Limit Discipline (`src/salla/sync/api-client.ts`)

All outbound calls to `https://api.salla.dev/admin/v2/*` MUST go through a single resilient client wrapper:

### 2.1 Pagination & Rate-Limit Rules
* **Sequential Traversal Only:** Salla list endpoints cache pagination slices sequentially. Always iterate `page=1`, `page=2`, `page=3` sequentially without skipping pages.
* **Page Size Caps:**
  * `GET /products`: use `per_page=60` (Salla's maximum `per_page` cap).
  * `GET /orders`: use `per_page=30` with `from_date` / `to_date` filters when backfilling so traversal finishes well inside Salla's 15-minute pagination cache window.
* **Rate-Limit Headers (`429` Protection):**
  * Inspect `X-RateLimit-Remaining`, `X-RateLimit-Reset`, and `Retry-After` on every response.
  * When `X-RateLimit-Remaining <= 2`, throttle requests for that `merchantId` until the reset second.
  * On HTTP `429`, sleep for `(Number(Retry-After) || 2) * 1000` ms with jitter before retrying.
* **Auth Auto-Retry:** On HTTP `401`, invoke `tokenRefresher.refresh(merchantId)` once (via the Doc 02 single-flight mutex) and replay the request.

---

## 3. Product Catalog Synchronization (`src/salla/sync/catalog-sync.ts`)

### 3.1 Canonical Salla -> Fable Product Mapping
Map every Salla product object from `GET /admin/v2/products` or `product.*` webhooks into Fable's `upsertSalesProduct` contract (`brandId = salla_${merchantId}`):

| Fable `SalesCatalog` Field | Salla Source Field & Transformation Rule |
| :--- | :--- |
| `brandId` | `"salla_" + merchantId` |
| `externalId` | `String(product.id)` |
| `sku` | `product.sku?.trim() \|\| "salla_prod_" + product.id` |
| `name` | `product.name.trim()` |
| `priceCents` | Effective selling price in integer halalas/cents: if `product.sale_price?.amount > 0` (and `sale_end` is not in the past), use `Math.round(product.sale_price.amount * 100)`; else use `Math.round((product.taxed_price?.amount ?? product.price.amount) * 100)`. |
| `currency` | `product.price?.currency \|\| tenant.currency \|\| 'SAR'` |
| `stockCount` |1. If `product.status !== 'sale'` or `product.is_available === false` -> **`0`**.<br>2. Else if `product.unlimited_quantity === true` -> **`9999`**.<br>3. Else -> `Math.max(0, parseInt(String(product.quantity ?? 0), 10) \|\| 0)`. |
| `imageUrls` | `[product.main_image, ...(product.images?.map(i => i.url) ?? [])].filter(Boolean).slice(0, 5)` |
| `description` | Strip HTML tags from `product.description`, collapse whitespace, cap at `1500` chars; append summarized available options (e.g., Sizes/Colors where `is_out_of_stock === false`). |
| `presentationText` | Must include customer checkout link `product.urls?.customer \|\| product.url` and promotion badge (`product.promotion?.title`) if active. |

### 3.2 Initial Full Sync vs. Incremental Webhook Sync
1. **Initial Full Sync (`salla.initial_catalog_pull`):**
   * Mark `salla_tenants.catalog_sync_state = 'syncing'`.
   * Traverse `GET /admin/v2/products?page=1&per_page=60` sequentially until `pagination.currentPage >= pagination.totalPages` (or `data.length === 0`).
   * Bypass Fable's "held large price change" manual approval gate ONLY during initial store import; for subsequent live updates, enforce merchant policy.
   * Mark `catalog_sync_state = 'ready'` and set `last_catalog_sync_ms = Date.now()`.
2. **Real-Time Webhook Updates (`webhooks/handlers/catalog.ts`):**
   * `product.created` / `product.updated` / `product.available`: Upsert immediately using Section 3.1 rules.
   * `product.deleted`: Do **not** hard-delete historical references if active chats mention the SKU; set `stockCount = 0` so Fable's **Commercial Claim Gate** immediately blocks new sales promises for that item.
3. **Nightly Drift Reconciliation:**
   * A lightweight scheduled sweep re-syncs products updated in the last 24 hours (`status` or `quantity` drift) in case any webhook delivery exhausted retries.

---

## 4. Control-Plane Tables for Carts & COD (`src/salla/db/schema.ts` Additions)

Add two operational tables to `salla_control.sqlite` to manage stateful timers and idempotency across restarts:

### 4.1 `salla_abandoned_carts`

| Column | Type | Constraints | Description |
| :--- | :--- | :--- | :--- |
| `id` | `TEXT` | `PRIMARY KEY` | `${merchant_id}:${cart_id}` |
| `merchant_id` | `TEXT` | `NOT NULL` | Salla merchant ID |
| `cart_id` | `TEXT` | `NOT NULL` | Salla abandoned cart ID |
| `customer_phone_e164` | `TEXT` | `NOT NULL` | Normalized E.164 phone (e.g. `+9665XXXXXXXX`) |
| `customer_name` | `TEXT` | `NULL` | Customer first/display name |
| `checkout_url` | `TEXT` | `NOT NULL` | Direct cart recovery URL from Salla |
| `total_cents` | `INTEGER` | `NOT NULL` | Cart value in minor units (halalas) |
| `currency` | `TEXT` | `NOT NULL DEFAULT 'SAR'` | Cart currency |
| `items_summary` | `TEXT` | `NOT NULL` | Compact Arabic/English item summary (`"عطر عود ملكي (+2)"`) |
| `status` | `TEXT` | `NOT NULL DEFAULT 'scheduled'` | `scheduled` \| `sent` \| `converted` \| `cancelled` \| `suppressed` \| `failed` |
| `send_after_ms` | `INTEGER` | `NOT NULL` | Scheduled dispatch epoch ms (default: `created + 45 min`) |
| `fable_send_intent_id` | `TEXT` | `NULL` | Reference to Fable `SendLedger` operation/mutation ID |
| `recovered_order_id` | `TEXT` | `NULL` | Populated if customer orders within 72h attribution window |
| `created_at_ms` | `INTEGER` | `NOT NULL` | First seen timestamp |
| `updated_at_ms` | `INTEGER` | `NOT NULL` | Last state transition timestamp |

*Indexes:* ` idx_salla_carts_due (status, send_after_ms)` and `idx_salla_carts_phone (merchant_id, customer_phone_e164, status)`.

### 4.2 `salla_cod_confirmations`

| Column | Type | Constraints | Description |
| :--- | :--- | :--- | :--- |
| `id` | `TEXT` | `PRIMARY KEY` | `${merchant_id}:${order_id}` |
| `merchant_id` | `TEXT` | `NOT NULL` | Salla merchant ID |
| `order_id` | `TEXT` | `NOT NULL` | Salla internal order ID |
| `reference_id` | `TEXT` | `NOT NULL` | Customer-facing order number displayed in WhatsApp |
| `customer_phone_e164` | `TEXT` | `NOT NULL` | Normalized E.164 phone |
| `total_cents` | `INTEGER` | `NOT NULL` | Order total in minor units |
| `currency` | `TEXT` | `NOT NULL DEFAULT 'SAR'` | Order currency |
| `state` | `TEXT` | `NOT NULL DEFAULT 'pending_send'` | `pending_send` \| `awaiting_reply` \| `confirmed` \| `cancelled_by_customer` \| `expired` |
| `prompt_intent_id` | `TEXT` | `NULL` | Fable interactive prompt ID for matching button taps |
| `created_at_ms` | `INTEGER` | `NOT NULL` | Order ingestion timestamp |
| `decided_at_ms` | `INTEGER` | `NULL` | Customer button-tap or reply timestamp |

---

## 5. Abandoned Cart Recovery Engine (`src/salla/sync/cart-recovery.ts`)

### 5.1 Phone Normalization (GCC & Arab Markets)
Create a pure helper `normalizeSallaPhone(mobile: string | number, mobileCode?: string): string | null`:
* Strip spaces, dashes, parentheses, and convert Arabic-Indic digits (`٠-٩`) to ASCII (`0-9`).
* Handle Saudi local format (`05XXXXXXXX` -> `+9665XXXXXXXX`) when `mobileCode` is `+966` or omitted on a Saudi store.
* Reject obviously invalid lengths (`< 9` or `> 15` digits) returning `null` (fail closed without throwing).

### 5.2 Cart State Machine
```text
[abandoned.cart webhook]
         │
         ▼
   (Validate & Normalize Phone + Check Opt-Out + Min Cart Value)
         │
         ├── Invalid / Opted-out / Feature Disabled ──► [suppressed]
         ▼
    [scheduled] (Wait configurable delay, default 45m)
         │
         ├── `order.created` or `cart.purchased` arrives first ──► [cancelled] (Zero message sent!)
         │
         ▼ (Timer due: Re-check Salla API `GET /carts/abandoned/{id}` or local order ledger)
   Dispatch Approved Meta Template via Fable `SendLedger`
   (mutationId = `salla_cart_${merchantId}_${cartId}`)
         │
         ▼
      [sent] ──► Customer places order within 72h ──► [converted] (Record ROI attribution!)
```

### 5.3 Anti-Spam & Meta Compliance Guards
1. **24-Hour Cooldown Per Customer:** Never send more than **1** abandoned cart recovery message to the same `(merchant_id, customer_phone_e164)` within a rolling 24-hour window. If the customer modifies their cart 3 times, update `checkout_url`, `items_summary`, and `total_cents` on the existing `scheduled` row instead of queuing duplicates.
2. Template-First Outside 24h Window: Check whatsapp_check_reply_window. Outside an open 24h customer service window, dispatch strictly using the merchant's synced, approved Meta Utility/Marketing template with positional variables ({{1}} = customer name, {{2}} = items summary, CTA button = checkout_url). Never attempt raw free-text outside the Meta window.
3. Active Context Injection: When status transitions to sent, inject a lightweight structured fact into the contact's Fable chat context (Active Abandoned Cart: items, total, checkout_url) so if the customer replies "في خصم على التوصيل؟" or sends a voice note, Fable's Sales Agent answers grounded in their exact cart!

6. Order Lifecycle & COD Verification (src/salla/sync/order-sync.ts)

6.1 order.created Pipeline

When order.created arrives for merchantId:
1. Cancel Pending Carts Immediately: Update any salla_abandoned_carts row matching (merchant_id, customer_phone_e164) in scheduled state -> cancelled. If a row was in sent state within the last 72 hours, transition it to converted and set recovered_order_id = String(order.id) for the merchant's ROI dashboard.
2. Record in Fable StoreEventLog: Write the order metadata (orderId, referenceId, status, totalCents, paymentMethod) so whatsapp_order_timeline and customer "وين طلبي؟" inquiries have grounded order state.
3. COD Detection: Check if order.payment_method === 'cod' (Cash on Delivery) AND merchant has cod_confirmation_enabled = true:
	• Insert row into salla_cod_confirmations.
	• Send an approved Meta interactive template via Fable SendLedger (mutationId = salla_cod_${merchantId}_${order.id}) displaying:
		• Store Name, Order Reference #{{reference_id}}, Total Amount {{total}} SAR, City/Address summary.
		• Two Quick-Reply Buttons:
			• cod_confirm:<order_id> ("✅ تأكيد الطلب")
			• cod_cancel:<order_id> ("❌ إلغاء الطلب")

6.2 Handling Customer COD Button Tap or Natural Reply

Hook into Fable's interactive.selection_matched event (and fallback natural-language intent classification when awaiting_reply is active):
• On Confirm (cod_confirm:<order_id>):
	1. Transition salla_cod_confirmations.state = 'confirmed', set decided_at_ms = Date.now().
	2. Call Salla Merchant API (POST /admin/v2/orders/{order_id}/tags or update order note/status per merchant config, e.g., tag "مؤكد واتساب ✅").
	3. Send short polite acknowledgment bubble ("تم تأكيد طلبك رقم #... وجاري تجهيزه للشحن 🚚").
• On Cancel (cod_cancel:<order_id>):
	1. Transition state = 'cancelled_by_customer'.
	2. Tag order in Salla ("طلب إلغاء واتساب ❌") — Safety Rule: Default to tagging/holding for merchant review rather than irreversibly cancelling paid/inventory-locked orders unless merchant explicitly enables auto_cancel_unconfirmed_cod.
	3. Offer optional help ("تم تسجيل رغبتك بإلغاء الطلب. لو حاب تعدل المقاس أو العنوان بدل الإلغاء خبرنا هنا.").

7. Grounded Customer Order Lookup ("وين طلبي؟")

Note from Fable Core (Catalog feed and store orders): Fable requires verified phone-to-order association before disclosing order status in chat so customers cannot spoof another buyer's order details.
• Automatic Phone Binding Rule: When an inbound WhatsApp message arrives from senderPhoneE164, the Salla adapter queries StoreEventLog / salla_cod_confirmations ONLY where customer_phone_e164 === senderPhoneE164 and merchant_id === currentTenant.
• If the customer asks about an order #reference_id placed under a different phone number, Fable MUST refuse to disclose PII (address/full name) and escalate to copilot / human review.

8. Verification & Test Suite (tests/salla/catalog-orders-carts.test.ts)

The coding agent MUST deliver deterministic tests (using mocked Salla HTTP fixtures, zero live network calls) verifying:
1. Price & Stock Guardrails:
	• A Salla product with price.amount = 200, sale_price.amount = 149.95, status = "sale", quantity = 5 maps to priceCents = 14995 and stockCount = 5.
	• A Salla product with status = "out" or is_available = false maps to stockCount = 0 even if quantity = 50, and Fable's Commercial Claim Gate rejects an AI draft claiming it is in stock.
2. Sequential Pagination & 429 Backoff:
	• Mock a 3-page product list (per_page=60) where page 2 returns 429 with Retry-After: 1 once; verify all 3 pages ingest sequentially without skipping page 2.
3. Cart Recovery Race Condition (Zero Embarrassing Messages):
	• Ingest abandoned.cart at t = 0 (scheduled for t + 45m).
	• Ingest order.created for the same phone (even with local format 0551234567 vs +966551234567) at t + 10m.
	• Advance clock to t + 50m and run cart dispatch worker -> verify zero WhatsApp sends occur and cart status is cancelled.
4. ROI Attribution:
	• Dispatch cart reminder at t + 45m (status = 'sent'), then ingest order.created at t + 2h -> verify cart transitions to converted with recovered_order_id populated.
5. COD Interactive Confirmation & Idempotency:
	• Ingest order.created with payment_method = "cod" -> verify exactly 1 interactive WhatsApp message is queued via SendLedger.
	• Simulate duplicate button taps on cod_confirm:<order_id> -> verify Salla tag API is called once and state stays confirmed.
