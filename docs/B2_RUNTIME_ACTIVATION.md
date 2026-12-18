# Batch 2 runtime activation and data boundaries

This page describes the combined runtime after B2 WCF, A08 proactive follow-ups, Meta Cloud API, S07 identity, the staged PostgreSQL work, and A05 Planner. It is a deployment checklist, not evidence of a live Meta account or a completed PostgreSQL cutover.

## Choose a transport

Existing Baileys behavior remains the default. Set `WHATSAPP_TRANSPORT=meta-cloud` for an official WhatsApp Business Cloud API account. The Meta startup refuses a partially configured account. Supply all of the following from a server-side secret manager:

```sh
WHATSAPP_TRANSPORT=meta-cloud
AGENT_AUTOPILOT_BRAND_ID=store
META_CLOUD_GRAPH_VERSION=v23.0
META_CLOUD_PHONE_NUMBER_ID=<phone-number-id>
META_CLOUD_BUSINESS_ACCOUNT_ID=<business-account-id>
META_CLOUD_ACCESS_TOKEN=<secret>
META_CLOUD_APP_SECRET=<secret>
META_CLOUD_VERIFY_TOKEN=<secret>
```

Only use the Graph version supported by the connected account. Configure the Meta webhook URL at `https://<public-host>/webhooks/meta` and the matching verify token. The application checks the HMAC signature on the original POST bytes before accepting messages or receipts. It rejects `/api/connect` and `/api/disconnect` in Meta mode; Baileys sessions are not started. The status endpoint includes `transportMode`.

Inbound Meta text is persisted with its native `wamid` and replay suppression, then processed by the existing burst/coordinator path. Inbound voice notes are downloaded by media ID (16 MB cap, shared media limiter) and transcribed like on Baileys; image, video and document messages arrive with their caption or a label, without a download. Meta delivery receipts update the S01 ledger, and failed receipts mark a previously accepted send failed without an automatic replay. Free-form Meta replies require a verified inbound message from the previous 24 hours. Voice replies are synthesized as OGG/Opus, uploaded to the Meta media endpoint (16 MB cap) and sent by media ID; reactions use the Meta `reaction` message type. Both need the same 24-hour service window. A failed upload is recorded as not sent and retried by the S01 ledger, because no message call was made.

## S07 recipient identity

Meta mode opens `contact-identity.sqlite` next to the primary SQLite data. Authenticated inbound phone JIDs are observed and mapped to immutable per-brand contact IDs. The S01 ledger captures a precise recipient binding on every new outbound send and rechecks it immediately before network dispatch. No nickname, phone fragment, model output, or unverified identity merge can change a destination. Outbound sends to unknown aliases fail closed. Configure any identity-merge evidence verifier in trusted owner/provider code; no permissive verifier is installed by default.

Use a persistent `DATA_DIR` in production. The `:memory:` mode shown in automated tests is disposable.

## A08 proactive template sends

Scheduling is available through the authenticated brand follow-up API. A scheduler is created only for Meta Cloud mode **and** only when the host injects a trusted `proactiveEligibility(trigger, now)` provider into `createFableWhatsAppAgent`. No such provider is invented by startup or constructed from the customer's WhatsApp message.

The trusted provider must consult current opt-in records, approved template name and language, current workflow relevance and expiry, recipient phone JID, brand quiet hours and timezone. The scheduler checks it when a trigger becomes due. The S01 ledger then performs a second live check after persisting and claiming the exact template intent. The consent reference and opt-in timestamp must match the immutable queued evidence. A revoked policy, changed recipient or unavailable evidence prevents the Meta request.

```ts
const agent = await createFableWhatsAppAgent({
  transport: 'meta-cloud',
  autoConnect: true,
  capabilityAutopilotBrandId: 'store',
  proactiveEligibility: async (trigger, now) => trustedBusinessEvidence(trigger, now)
});
```

`trustedBusinessEvidence` is an integration owned by the deployment, and must return the `ProactiveEligibility` contract from `src/agent/proactive-scheduler.ts`. A signed inbound customer reply cancels pending follow-ups for the canonical contact, and a signed STOP or equivalent opt-out prevents future scheduling. The provider's native `wamid` is saved as the S01 acceptance receipt. An ambiguous send is not retried automatically. Call `agent.stopProactiveScheduler()` before shutting down the host.

Templates must already be approved in the actual Meta Business account. This code does not approve templates or establish consent by itself.

## A05 inbound planner

To route eligible incoming messages through the brand's registered capabilities, explicitly configure:

```sh
AGENT_PLANNER_INBOUND=1
AGENT_PLANNER_BRAND_ID=store
AGENT_PLANNER_ALLOWED_SCOPES=inventory:read
AGENT_PLANNER_ALLOW_WRITES=0
AGENT_PLANNER_MAX_STEPS=5
```

The selected planner brand must match the runtime owner brand. The declared scopes must match actual registered tools; unconnected or disallowed scopes leave the existing moderator flow in place. Writes are disabled unless the owner enables them and relevant provider tools implement verified receipts. Inbound planner replays are tracked by brand/chat/message in `inbound-planner.sqlite`.

## WCF and PostgreSQL

WCF adds `conversation_folds`, `conversation_fold_messages`, and `conversation_fold_sources` inside `fable_whatsapp.db`. The historical PostgreSQL importer recognizes only 16 old source tables and deliberately refuses any unaccounted tables or new SQLite files. Combined inventory:

| Source | Tables | SQLite databases |
| --- | ---: | ---: |
| Original S0 | 16 | 7 |
| Existing learning plus S01 ledger | +5 | 0 |
| WCF | +3 | 0 |
| Optional persistent S07 identity | +4 | +1 |
| Optional enabled A05 inbound planner | +1 | +1 |
| Combined, when both options are active | **29** | **9** |

A08 follow-ups extend two previously counted tables. Inventory and exact source locations must be checked against the actual deployment. There is **no verified end-to-end PostgreSQL runtime cutover** for these stores. `DATASTORE=postgres` fails closed; do not force it. No production database import, external WhatsApp send or identity migration was performed during this batch.

## Verification

```sh
bun test
bunx tsc --noEmit
bun run build
```

The Meta integration tests use fake network responses and signed webhook fixtures. Before a real Meta deployment, validate account onboarding, template approval, app-secret rotation, webhook retries, provider rate limits, business data evidence and recoverable shutdown in a separate test account.


### Manual reply buttons and lists

A verified dashboard owner can call `POST /api/chats/:chatId/interactive` with an
`Idempotency-Key` and a JSON body such as
`{"payload":{"kind":"buttons","body":"Pick a color","buttons":[{"id":"green","title":"Green"}]}}`.
List prompts use `kind: "list"`, `buttonLabel`, and `sections[].rows[]`.
The Meta runtime needs a configured brand, a currently bound direct recipient,
and signed inbound activity on the same account within 24 hours. Prompts use
the normal outbound ledger and are never silently sent as plain text.
A valid tap appears in the owner's conversation history using the originally
offered label. It does not trigger a workflow, booking, or AI reply. Baileys
and WhatsApp groups do not support this endpoint.

### Local owner agenda

Set `WA_OWNER_AGENDA_ENABLED=1` with the existing dashboard owner token and a
configured brand to enable the local agenda API. No public booking URL,
calendar synchronization, or customer messages are enabled.

- `PUT /api/agenda/schedule` accepts one service/provider schedule: `serviceId`,
  `providerId`, `durationMin`, IANA `timeZone`, weekday-indexed `weekly` windows
  (0 = Sunday), `exceptions`, `slotStepMin`, `bufferBeforeMin`,
  `bufferAfterMin`, `minLeadMin`, and `horizonDays`.
- `POST /api/agenda/slots` accepts `serviceId`, `providerId`, `fromMs`, and
  `toMs` (epoch milliseconds, at most seven days per query).
- `POST /api/agenda/hold` accepts `serviceId`, `providerId`, an existing
  customer direct-chat `contactId`, and an offered `startMs`. The hold runs for
  up to 15 minutes. Only the verified owner can call
  `POST /api/agenda/appointments/:id/confirm` or `/cancel` for that brand.
  Confirmation checks that the schedule still permits the held time.

Reservation records use the same SQLite file and contact export/erasure
workflow as the conversation. Availability is local only; do not use it as
proof that an external calendar is free.

### Local click attribution

Capture is off by default. To retain recent Click-to-WhatsApp attribution for
one installation, set `WA_META_ATTRIBUTION_BRAND_ID` to its configured brand
ID in Meta Cloud mode. Capture reads only signed, matching-account inbound
text and media events. It stores bounded click/campaign identifiers, not ad
creative or the referral URL, and suppresses duplicate clicks. A local
retention sweep removes touches after 30 days; contact export and erasure
also cover them. Capture does not send conversions or prove the customer's
consent to a follow-up. The local integrity checksum does not replace
the webhook provenance.

With capture enabled, an authenticated dashboard owner can read local
aggregates at `GET /api/sales/attribution/:brandId` for that brand.
The report covers the latest 500 deal rows and labels amounts as reported
deal value, not settled revenue. It includes no chat or click IDs. Campaign
data is not added to model prompts and nothing is uploaded to ad platforms.

### Local payment evidence preview

With local attribution enabled, the verified dashboard owner can read a
bounded payment preview at `GET /api/sales/attribution/:brandId/payment-evidence`.
This is not campaign revenue, full store revenue, or an ad-platform export.
It summarizes at most 200 recent signed generic store receipts within 30 days.

A verified generic webhook must send `type: "order.payment_captured"`, a
real `event_id`, and an embedded `order` with `status: "paid"`, an explicit
`total_cents` and two-decimal `currency`, and the actual `paid_at_ms`. If the
store cannot attest to those fields, there is no payment evidence for the preview.
Shipment, CRM stage, locally observed time, and fallback currencies are not proof.
Unlinked, conflicting, refunded, or cancelled orders aren't counted in totals.
No external transmission is performed by this endpoint.
