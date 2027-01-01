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

It listens on `PORT` and `HOST`, serves `POST /api/salla/webhooks`, and keeps three things in its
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

Rows for specs 03 and 04 describe behaviour that lands with those PRs. Values still to check before the PR that uses them: the products `per_page` ceiling and the
`X-RateLimit-*` header names (spec 03), Meta template categories (spec 04).

The draft chat artifacts (follow-up questions and "Use code with caution" lines) were removed from
the spec text; nothing else was changed.
