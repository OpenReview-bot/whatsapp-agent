# Salla Cloud SaaS integration

The four specs in this folder describe a multi-tenant Salla app built on top of the single-tenant
core. Everything lives under `src/salla/` and `ui/src/merchant/`, and stays off until
`SALLA_ENABLED=1`.

| Spec | Scope | Code |
|---|---|---|
| [01](./01-salla-architecture-and-master-spec.md) | Control plane, config, token vault, tenant schema | `src/salla/config.ts`, `src/salla/security/token-vault.ts`, `src/salla/db/` |
| [02](./02-salla-oauth-and-webhooks.md) | Easy Mode OAuth, token refresh, durable webhooks | `src/salla/auth/`, `src/salla/webhooks/` |
| [03](./03-salla-catalog-orders-carts.md) | Catalog sync, abandoned carts, COD confirmation | `src/salla/sync/` |
| [04](./04-salla-merchant-cockpit-and-billing.md) | Merchant cockpit, Meta Embedded Signup, plan quotas | `src/salla/ui-merchant/`, `src/salla/billing/`, `ui/src/merchant/` |

## Running the control plane

The Salla app runs as its own host process, apart from the single-tenant runtime:

```bash
SALLA_ENABLED=1 bun run salla
```

It listens on `PORT` and `HOST`, serves `POST /api/salla/webhooks`, the merchant cockpit at
`/merchant/` with its API under `/api/salla/merchant/*` (run `bun run build` first so
`ui/dist/merchant.html` exists), and keeps three things in its
data directory: the control-plane database, one account per merchant in `tenant-registry/`, and
each merchant's own data directory under `tenants/salla_<merchantId>/`. The repository isolates
accounts by process (#505), so the host holds only what all merchants share (tenant routing,
sealed tokens, the webhook ledger) and never a merchant's chats. On SIGINT or SIGTERM it stops
taking requests, lets the webhook worker finish the receipts it holds, then closes the database.

## Errata: values checked against Salla's developer docs

The specs were drafted before the endpoints were checked. The code follows Salla's developer
documentation (docs.salla.dev, read on 2027-01-01) where the two differ:

| Spec text | What Salla documents | Integration behaviour |
|---|---|---|
| `SALLA_API_BASE_URL=https://salla.dev` | The Merchant API is served from `https://api.salla.dev/admin/v2` | Defaults to `https://api.salla.dev/admin/v2` and accepts only an `https` base |
| Token refresh posts to `https://salla.sa` | The token endpoint is `https://accounts.salla.sa/oauth2/token` | Reuses the endpoint of the existing Salla connector (`src/mcp/commerce/salla-oauth.ts`) |
| Delivery key from an `x-salla-delivery-id` header | No delivery id header is documented | The delivery key is always computed from the merchant, event, `created_at` and a hash of the masked body |
| Signature in `X-Salla-Signature` or `Authorization` | `X-Salla-Security-Strategy` names the strategy; `Signature` (the default for partner apps) sends a 64 character SHA-256 hex digest in `X-Salla-Signature` | Only the `Signature` strategy is accepted; the digest is an HMAC-SHA256 of the raw body, compared in constant time |
| Refresh lock in-process only | A refresh token works once and lives one month; reusing it, even in parallel, revokes every token of the store and forces a reinstall | Single-flight per merchant in the process, plus a lease row in the control plane so two processes cannot refresh at once |
| `app.store.authorize` only | The docs use both `app.store.authorize` and `app.store.authorized` | Both names are handled as the same event |
| Vault calls `encryptToken(plaintext, key)` / `decryptToken(encoded, key)` | Not a Salla matter | Both take the merchant id as a third argument, bound as AES-GCM additional data; the repository always passes it |
| Read the raw body with `c.req.text()` | Not a Salla matter | The body is read with `readRequestBodyTextWithCap` (256 KB, 413 on overflow) before the signature check (FL-072) |
| Authorize tokens scrubbed at ingest, then encrypted by the queued handler | Not a Salla matter | The route seals the tokens into `salla_tenants` in the same transaction as the scrubbed receipt, before answering 200; the queued handler only reads the store profile |
| Webhook ACK within 1500 ms | Salla waits about 30 seconds and retries about three times, five minutes apart | The route still acknowledges before any API or model call, and repeats are deduplicated |
| Subscription payload fields | Not documented field by field | The plan is read from `plan_name`, `plan_type` or `plan.name` when one names a known tier (`trial`, `starter`, `growth`, `enterprise`); any other plan keeps the tenant's current tier |
| Store profile from `GET /store/info` | Not checked field by field; read as `name`, `domain` and `currency` under `data` | A field Salla leaves out keeps its current value |

| Products `per_page=60` is Salla's maximum | The List Products reference names `page`, `per_page` and the `pagination` object (`currentPage`, `totalPages`) but states no maximum | Pages of 60 are read in order; the walk stops at `totalPages` or at the first empty page |
| Rate limit headers | `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset` and `Retry-After` are listed; limits are 120 to 720 calls a minute by plan | The merchant is throttled at 2 calls left; a 429 waits for `Retry-After` (2 s when absent) plus jitter |
| COD tag `POST /orders/{order_id}/tags` | Documented, body `tag_name` | Used as documented, once per answered order, retried until it lands |
| Re-check the cart with `GET /carts/abandoned/{id}` before sending | Not checked | Not used: the local order ledger decides, and `order.created` cancels a scheduled reminder in the same transaction that would send it |
| Cart template CTA button with the checkout URL | The send ledger's template payload carries header and body parameters only | The checkout URL is the template's third body parameter |
| Send through `SendLedger` | Sending needs the merchant's own Meta Cloud number and contact directory, which live in the merchant's account process | Cart and COD messages are queued in the control plane's outbox under deterministic mutation ids; the merchant's account sends them (wired with the Meta onboarding in spec 04) |

| `SALLA_DEFAULT_PLAN_BUDGET_MICRO_USD` (one ceiling for all) | Not a Salla matter | `SALLA_PLAN_BUDGETS_JSON` overrides any plan's monthly ceiling; the defaults are the tier matrix in spec 04 §5.1 |
| Merchant entry through Salla's App Settings URL or signed launch parameters | Not checked; no signed launch format was verified | The cockpit opens from a single-use launch link (`bun run salla:launch-link <merchantId>`, 15 minutes, stored only as its SHA-256); wiring Salla's own launch waits for its documented format |
| Session cookie carries `{ merchantId, fableAccountId, fableBrandId, planTier, exp }` | Not a Salla matter | The cookie carries only the merchant id, the authorization generation and the expiry; account, brand and plan are re-read from the control plane on every request, and an uninstall or re-authorization voids every cookie at once |
| Budget ceilings in Fable's `BudgetLedger` | Not a Salla matter | The host writes a monthly workspace policy into the merchant's own account database; the account process re-reads policy rows every few seconds and its moderator turns a refused call over to a person (`budget_hold`). A paused subscription gets a 1 micro-USD ceiling, so a tenant with no spend this month may finish one call before the ledger crosses it |
| Templates `salla_cod_confirm_ar` and `salla_cart_recovery_ar` | Meta's template guidelines (checked 2027-01-01): an order confirmation is Utility, a cart reminder is Marketing even when the customer asked for it; created by `POST /<WABA_ID>/message_templates` with `name`, `language`, `category`, `components` | Submitted with those categories, positional body parameters that match the queued messages, and bodies that do not end on a parameter |
| Tenant-scoped SSE at `/api/salla/merchant/events` | Not a Salla matter | Not built yet: the cockpit reloads on each tab |

## What still runs in the merchant's account process

The host never sends a WhatsApp message and never changes a chat: the send ledger, consent checks
and chat modes belong to each merchant's own account process. These pieces are saved or queued by
the host and need a bridge into that process, planned as the next change:

- Draining the outbox (cart reminders and COD prompts) through the account's send ledger, with a
  template authorization check for `salla:` sources.
- Reading COD quick-reply taps: Meta delivers template quick replies as `button` messages, which
  the core webhook parser does not read yet.
- Approving or editing a draft and handing a chat to a person from the cockpit inbox (the inbox is
  read-only today).
- Applying the saved reply mode, tone and store policies to the assistant.

The cockpit already saves each of these settings, and the plan ceiling already applies.

The draft chat artifacts (follow-up questions and "Use code with caution" lines) were removed from
the spec text; nothing else was changed.
