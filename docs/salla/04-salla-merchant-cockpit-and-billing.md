# 04 — Salla Merchant Cockpit, Meta Embedded Signup & Billing Quota Enforcement

- **Status:** Draft v1.0 (Implementation Ready)
- **Prerequisites:** `01-salla-architecture-and-master-spec.md`, `02-salla-oauth-and-webhooks.md`, `03-salla-catalog-orders-carts.md`
- **Target Modules:** `src/salla/ui-merchant/*`, `src/salla/billing/*`, `ui/src/merchant/*`
- **Core Touchpoints:** Fable `BudgetLedger`, `MetaTemplates`, `SendLedger`, React 19 + Tailwind RTL Cockpit

---

## 1. Scope & UX Philosophy

Salla e-commerce merchants want an immediate revenue return, not an engineering cockpit exposing 263 MCP tools, RSI diagnostics, or raw SQLite views.

This specification defines:
1. **Merchant Session & Tenant Isolation Gate:** How a Salla merchant securely accesses ONLY their own store's dashboard (`brandId = salla_${merchantId}`) without ever seeing global operator endpoints (`AGENT_DASHBOARD_TOKEN`).
2. **Simplified 4-Tab RTL Merchant Cockpit:** A focused Arabic-first UI mode (`ui/src/merchant/`) tailored for Saudi/GCC merchants.
3. **One-Click Meta Cloud API Embedded Signup:** Seamless official WhatsApp Business number onboarding and automatic standard template provisioning.
4. **Salla Subscription Tiers & AI Quota Enforcement:** Mapping Salla App Store subscription plans directly to Fable's `BudgetLedger`, feature flags, and graceful downgrade paths.

---

## 2. Merchant Authentication & Tenant Isolation (`src/salla/ui-merchant/auth.ts`)

Never share `AGENT_DASHBOARD_TOKEN` with merchants, and never allow a merchant session to call global Fable admin routes (`/api/workspace/reset`, `/api/sql`, etc.).

### 2.1 Entry & Session Exchange
1. **Salla App Launch / Magic Session Link:**
   * When Salla redirects the merchant to your App Settings URL (or via signed launch parameters / Salla OAuth user profile validation), verify the merchant identity against `salla_tenants`.
   * Issue an `HttpOnly`, `Secure`, `SameSite=Lax` signed session cookie (`fable_salla_session`) containing `{ merchantId, fableAccountId, fableBrandId, planTier, exp }` signed with `HMAC-SHA256` (`SALLA_SESSION_SECRET` or derived HKDF subkey from `SALLA_TOKEN_ENCRYPTION_KEY`).
2. **Scoped API Namespace (`/api/salla/merchant/*`):**
   * All Merchant UI requests MUST hit `/api/salla/merchant/*` exclusively.
   * A dedicated Hono middleware (`requireSallaMerchantSession`) resolves `c.set('sallaTenant', tenant)` from the verified session cookie.
   * Every downstream call into Fable Core (`listChats`, `listDrafts`, `approveDraft`, `updatePersona`, `getUsageSummary`) receives `tenant.fableBrandId` / `tenant.fableAccountId` from the **server session**, NEVER from client query params or request body!

---

## 3. The 4-Tab Simplified Merchant UI (`ui/src/merchant/`)

### UI & Typography Guardrails
* **RTL First & Clean Arabic Typography:** Default to `dir="rtl"` (`ar-SA`) with clean English (`ltr`) toggle. Do **not** use `IBM Plex` fonts; use clean system/modern geometric Arabic sans-serif stacks already approved for your design system, with strict `dir="ltr"` and `tabular-nums` isolation on all prices (`SAR`), phone numbers (`+966...`), percentages, and timestamps.
* **Zero Jargon:** Replace technical labels (`MCP`, `Autopilot Ledger`, `BrandBrain`, `Fallback LLM`) with clear commercial Arabic terms (`المساعد الذكي`, `مسودات بانتظار موافقتك`, `أسلوب الرد واللهجة`, `المبيعات والسلات المستعادة`).

### 3.1 Tab 1: نظرة عامة والربط (Overview & WhatsApp Onboarding)
* **Onboarding Checklist Card (3 Steps):**
  1. `✅ تم ربط متجر سلة ومزامنة المنتجات` (Displays synced SKU count + manual "تحديث المنتجات الآن" button with 5-min cooldown).
  2. `🔗 ربط رقم واتساب الرسمي (Meta Cloud API)` (Launches **Meta Embedded Signup** popup; shows verified phone number, green health badge, and template sync status once connected).
  3. `🚀 تفعيل الرد الذكي` (Quick switch between `مراجعة قبل الإرسال - آمن للبداية` (`copilot`) and `رد تلقائي فوري` (`autopilot`)).
* **ROI & Revenue Cards (Last 30 Days):**
  * **السلات المستعادة (Recovered Carts):** Total `SAR` value and count of `salla_abandoned_carts` where `status = 'converted'`.
  * **طلبات الدفع عند الاستلام المؤكدة (Confirmed COD Orders):** Count of `confirmed` vs `cancelled_by_customer` COD orders.
  * **المحادثات المخدومة واستهلاك الباقة:** Progress bar showing monthly AI conversations / token quota remaining (`82% متبقي من باقتك`).

### 3.2 Tab 2: المحادثات والمسودات (Inbox & Copilot Approval)
* Streamlined 2-pane chat view powered by tenant-scoped SSE (`/api/salla/merchant/events`):
  * **Filter Pills:** `بانتظار موافقتك (Copilot Drafts)` | `تحتاج تدخل بشري` | `كل المحادثات`.
  * **One-Click Copilot Actions:** Merchant can click `اعتماد وإرسال ✅`, edit the draft inline before sending, or switch that specific customer chat to `إيقاف الذكاء الاصطناعي (رد يدوي)` (`human`).
  * **Voice Note Indicator:** Plays customer voice note with its Arabic transcript directly above the AI's grounded reply draft.
  * **Order Context Sidebar:** Displays the customer's active Salla cart or recent orders (`#reference_id`, status, COD badge) next to the chat.

### 3.3 Tab 3: الأتمتة والسلات المتروكة (Store Automations)
Simple toggle cards with live WhatsApp bubble previews:
1. **استعادة السلات المتروكة:**
   * Toggle: `مفعّل / متوقف`.
   * Delay selector: `بعد 30 دقيقة` | `بعد 45 دقيقة (موصى به)` | `بعد ساعتين`.
   * Minimum cart value filter (e.g. `أرسل فقط للسلات الأكبر من 50 ر.س`).
   * Template selector bound to `whatsapp_list_meta_templates` (shows only `approved` templates).
2. **تأكيد طلبات الدفع عند الاستلام (COD):**
   * Toggle: `مفعّل / متوقف`.
   * Action on customer cancellation tap: `إضافة وسم "طلب إلغاء واتساب" للمراجعة اليدوية (آمن)` vs `إلغاء الطلب تلقائياً في سلة`.
3. **إشعارات حالة الطلب:**
   * Optional toggles for `تم الشحن` / `جاري التوصيل` with tracking link injection.

### 3.4 Tab 4: شخصية المساعد والسياسات (AI Persona & Store Policies)
* **Tone & Dialect Picker:** `لهجة سعودية ترحيبية (موصى به)` | `عربية فصحى مهذبة` | `لهجة خليجية حماسية`.
* **Voice Replies Toggle:** Enable/disable AI voice-note replies (gated to Growth/Enterprise tiers).
* **Store Policies Form (Feeds Fable `BrandBrain` automatically):**
  * Structured text boxes for: *سياسة الاستبدال والاسترجاع*, *مدة ومناطق الشحن*, *الفروع وأوقات العمل*.
  * Saving this form compiles clean FAQ chunks into `BrandBrain` and updates `persona.customerKnowledgeSources` automatically under the hood—no manual chunk/version ID management required from the merchant.

---

## 4. Meta Embedded Signup & Standard Template Provisioning (`src/salla/ui-merchant/meta-onboarding.ts`)

1. **Embedded Signup Exchange:**
   * Frontend invokes Meta JavaScript SDK Embedded Signup popup requesting `whatsapp_business_management` and `whatsapp_business_messaging`.
   * Backend endpoint `POST /api/salla/merchant/whatsapp/connect` exchanges the short-lived `code` for the system token, verifies `waba_id` and `phone_number_id`, registers the Meta webhook subscription routed to this tenant, and sets `salla_tenants.whatsapp_ready = 1`.
2. **One-Click Standard Arabic E-Commerce Templates:**
   * Provide a button `"إنشاء قوالب سلة القياسية تلقائياً"` that submits 2 pre-vetted Meta Utility/Marketing templates to the merchant's WABA if missing:
     * `salla_cod_confirm_ar` (Utility: Order summary + `تأكيد الطلب` / `إلغاء الطلب` quick replies).
     * `salla_cart_recovery_ar` (Marketing: Friendly cart reminder + dynamic checkout CTA button).
   * Poll/sync approval status via Fable's existing `whatsapp_sync_meta_templates` lifecycle.

---

## 5. Salla Plan Tiers & Hard Quota Enforcement (`src/salla/billing/plan-enforcer.ts`)

Protect your platform's master LLM margin (`GEMINI_API_KEY`) so no single merchant can burn more AI tokens than their Salla subscription pays for.

### 5.1 Recommended Tier Matrix (`src/salla/billing/plans.ts`)

| Plan ID (`plan_tier`) | Target Salla Price | Monthly AI Budget Ceiling (`BudgetLedger`) | Allowed Modes & Features |
| :--- | :--- | :--- | :--- |
| `trial` (Free / 7 Days) | `0 SAR` | `$0.75` (`750,000` micro-USD) | `copilot` only, Catalog Sync, max 50 AI turns, no voice TTS |
| `starter` (الأساسية) | `99 SAR / mo` | `$3.50` (`3,500,000` micro-USD) | `copilot` + `autopilot`, Catalog Sync, COD Confirmation (up to 400 chats/mo) |
| `growth` (النمو) | `249 SAR / mo` | `$10.00` (`10,000,000` micro-USD) | Everything in Starter + **Abandoned Cart Recovery** + **Voice Notes (STT/TTS)** (up to 1,500 chats/mo) |
| `enterprise` (المتقدمة) | `599 SAR / mo` | `$30.00` (`30,000,000` micro-USD) | Full quota, custom voice profile, priority support, multi-agent team assignment |

*(Keep numeric ceilings configurable via JSON/env overrides so you can tune margins without code redeploys.)*

### 5.2 Graceful Quota Exhaustion Behavior (Fail-Safe, Never Crash)
When a tenant's Fable `BudgetLedger` hits `status === 'exhausted'` (or `subscription_status !== 'active'`):
1. **Zero LLM Spend:** Immediately bypass LLM generation for inbound chats on that tenant and switch effective reply routing to `human` mode so the merchant can still read/reply manually or upgrade.
2. **Deterministic Rules Still Complete Safely:** Already-sent COD confirmation button taps (`cod_confirm:<id>`) MUST still process and tag the Salla order because they require zero LLM tokens.
3. **Upgrade Banner & Owner Notice:** Raise a born-once notice in the Merchant Cockpit (`"استهلكت باقة الذكاء الاصطناعي لهذا الشهر — قم بترقية باقتك من متجر تطبيقات سلة لاستمرار الرد التلقائي"`).

---

## 6. Master End-to-End Acceptance Checklist (`tests/salla/e2e-merchant-flow.test.ts`)

Before submitting the app to **Salla Partners Review**, the entire 4-doc implementation MUST pass an automated E2E integration suite simulating the full merchant lifecycle:

1. Install & Provision: Simulated signed app.store.authorize webhook provisions tenant salla_998877, encrypts tokens, initializes starter / trial budget in BudgetLedger, and syncs mocked Salla catalog products.
2. Cross-Tenant Isolation Proof: Create Tenant A (salla_111) and Tenant B (salla_222). Authenticate with Tenant A's session cookie and attempt to read/approve a draft belonging to Tenant B -> MUST return 404/403 with zero data leakage.
3. Grounded Arabic Sales Turn: Simulate inbound customer WhatsApp message "السلام عليكم، بكم عطر العود وهل متوفر؟" -> AI replies in Gulf dialect with the exact synced Salla sale_price, stock confirmation, and official Salla product URL; Commercial Claim Gate blocks any unapproved discount.
4. Abandoned Cart -> Recovery -> Conversion: Ingest abandoned.cart -> dispatch approved Meta template after delay -> ingest order.created -> Tab 1 ROI endpoint /api/salla/merchant/stats reports recoveredCartsCount: 1 and accurate recoveredRevenueCents.
5. Quota Ceiling Cutover: Artificially exhaust Tenant A's micro-USD budget -> next inbound customer message logs zero LLM provider calls, leaves chat open for human handling, and flags quotaExhausted: true on /api/salla/merchant/overview.
6. Clean Uninstall: Ingest signed app.uninstalled -> tokens scrubbed to "REVOKED", proactive timers cancelled, and merchant session cookie invalidated immediately.
