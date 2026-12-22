# Endpoint inventory, permissions and environment

Audit #46, Phase 3. The environment list covers the runtime service; script settings are listed separately. Derived from `src/server/api.ts`, `src/server/dashboard-auth.ts`, `src/agent/capabilities-api.ts`, `src/server/meta-cloud-routes.ts`, `src/funnel/registry.ts` and `.env.example`. Read from code, not exercised live.

## Three separate credentials

| Credential | Sent as | Guards |
| --- | --- | --- |
| Dashboard owner token `AGENT_DASHBOARD_TOKEN` | `Authorization: Bearer` or the `wa_owner_session` cookie (12 h, HttpOnly, SameSite=Strict, `Secure` off loopback) | Every `/api/*` route except the prefixes below. If unset, dashboard auth is off. A non-loopback `HOST` requires a token of 24+ characters. |
| Capability owner token `AGENT_CAPABILITIES_OWNER_TOKEN` | `x-agent-owner-token` | `/api/brands/*` and `/api/agent/*`. These prefixes are exempt from dashboard auth and use this token instead. Unset means 503 (fail closed). |
| Funnel API key `FUNNEL_API_KEY` (falls back to `AGENT_CAPABILITY_TOKEN`) | `Authorization: Bearer` or `x-api-key` | Funnel methods registration, dispatch and circuit-breaker reset. With no key configured, the key-protected operations (register, dispatch, reset) are all rejected. The read routes `GET /api/funnel/methods` and `/stats` do not check a key. |

Meta webhooks use Meta's own scheme (verify token for GET, HMAC with the app secret for POST). The GitHub webhook uses `x-hub-signature-256`.

Browser mutations from a foreign `Origin` are rejected with 403 unless the origin is trusted. Callers with no `Origin` header (curl, services) pass this check, which is why the server binds to loopback by default.

## Endpoints

Auth column: D = dashboard token, C = capability owner token, F = funnel key, S = signature, N = none.

| Area | Routes | Auth |
| --- | --- | --- |
| Session | `GET /api/auth/status`, `POST/DELETE /api/auth/session` | N (these establish auth) |
| Status | `GET /api/status` (includes `llmProvider`: active provider id, capabilities, supported models — #258), `/api/diagnostics`, `/api/diagnostics/export` (redacted support bundle, attachment, no upload — #212), `/api/db/health`, `/api/agent/status`* | D (`/api/agent/status` is C) |
| Connection | `POST /api/connect`, `/api/disconnect` (Baileys pairing; 409 in Meta mode) | D |
| Chats | `GET /api/chats`, `/api/chats/:id/messages` (outbound replies carry their turn's `ruleTrace` and `claimGate` verdict), `/api/chats/:id/folds`; `POST .../messages`, `/voice` (owner voice note in the persona voice), `/mode`, `/reaction`, `/fold-now` | D |
| Team coordinator (executive) | `GET/PUT /api/team-coordinator/v1/executive/roster` (members with `context`: who they are and what they own; `id` edits in place), `DELETE .../roster/:id`, `GET .../reminders`, `POST .../reminders/:id/cancel` | D |
| Drafts | `GET /api/drafts`; `POST /api/drafts/:id/approve`, `/reject` | D |
| Claim-gate backfill | `POST /api/claims/backfill` (dry-run default; `confirm: true` applies one bounded batch), `GET /api/claims/backfill/status` (run ledger + pending paired/ambiguous/unpaired counts) | D |
| Budgets | `GET /api/costs/budgets`, `PUT /api/costs/budgets` (owner; `scopeType` `workspace`, `account`, `channel` or `agent` with `scopeId` one of `moderator`, `capabilities`, `reflection`, `flywheel_judge`, `team`, `broadcast`; `windowKind` `daily` or `monthly`), `POST /api/costs/incidents/:id/resolve`. Policies, incidents and AI usage persist in the main database (#215). Every model call is admitted against the workspace, account and agent policies, each against spend inside its own UTC day or month; an exhausted budget holds a moderator turn for the owner and stops other agents' calls before the provider. | D |
| Delivery | `POST /api/send-intents/:id/retry`, `GET /api/send-intents/:id` (payload-free operation handle — #209), `POST /api/send-intents/:id/cancel` (`confirm: true`; queued only, otherwise 409 `not_cancellable` with the current view) | D |
| Decision replay | `GET /api/decision-envelopes?chatId=` (captured decision envelopes, `moderator` and `turn` kinds, the turn one naming the coordinator lane that produced the verdict, with completeness and an integrity check; hashes and references only, no customer or reply text — #214), `POST /api/decision-envelopes/:id/replay` (`candidate: { id, version, model?, rules?, promptStampHash? }`; fenced dry run that reads only and reports would-have effects; incomplete or edited input is marked `incomplete`; model re-runs are off on this surface) | D |
| Contacts | `/api/contacts/:jid/memories` (GET, POST), `DELETE /api/contacts/:jid/memories/:id`, `/api/contacts/:chatId/dossier` (+ `/facts`, `/commitments`), `/api/chats/:jid/style` | D |
| Persona and learning | `GET/PUT /api/persona`, `/api/learning/state`, `PUT /api/learning/rules`, `GET /api/chats/:chatId/rule-windows` (open continuous-rule windows), `POST /api/learning/reflect`, `/compact`, `POST /api/learning/compaction/:id/approve`, `/reject` | D |
| Media, simulation | `POST /api/media/sticker`, `/api/simulate` | D |
| Live events | `GET /api/events` (SSE; broadcast events carry `id`, a reconnect with `Last-Event-ID` replays the missed gap from a bounded buffer or gets `resync_required` — #213) | D |
| Brand knowledge and customers | `/api/brands/:brandId/...` sources, documents/ingest, retrieve, web/search, evaluations, tools, quality, conflicts, followups, connectors/google-sheets, customers (context, facts, cases, optout) | C |
| Planner | `POST /api/agent/plan`, `/api/agent/resolve` | C |
| Funnel | `GET /api/funnel/methods`, `/api/funnel/stats` | N (read) |
| Funnel | `POST /api/funnel/methods`, `/dispatch`, `/circuit-breaker/reset` | F |
| Webhooks | `POST /api/webhooks/github` | S |
| Chatwoot bridge (#504) | `GET /api/integrations/chatwoot`, `PUT .../settings`, `POST .../test`, `POST .../drain`, `GET .../deliveries`, `POST .../deliveries/:id/redrive`, `POST .../redrive-dead`, `GET .../audit` (sync audit: labels/assignment/status/media/reaction/template/snooze/route decisions); inbound `POST /api/webhooks/chatwoot` (`message_created` reply-back incl. image/document/voice/video/sticker attachments, `conversation_updated` labels/assignment/status/snooze sync; webhooks accepted from the default or any routed inbox) | D; inbound S (Chatwoot HMAC) |
| Meta Cloud | `GET/POST /webhooks/meta` | Meta verify token / HMAC |
| Static UI | `GET *` | N |

### Review notes (not changed in this PR)

1. `GET /api/funnel/methods` and `/api/funnel/stats` are unauthenticated even when a dashboard token is set, because `/api/funnel/` is exempt. They list dispatch targets and URLs. A test already asserts the exemption. Decide whether read access should need the funnel key or the dashboard token.
2. Three credentials is a lot for an owner to manage. The README should say which one to set for which feature. Setting only `AGENT_DASHBOARD_TOKEN` leaves `/api/brands/*` and `/api/agent/*` returning 503.
3. Dashboard sessions are in memory, so a restart signs everyone out. Acceptable for a single-owner tool.

## Runtime attach

An attached MCP client does not open a WhatsApp socket of its own. It negotiates with the running app on a
loopback listener (`127.0.0.1`, `/internal/runtime/v1/attach`), presents a separate random token, and pins the
listener's certificate, then proxies the owner's tools. Nothing is enabled unless `RUNTIME_ATTACH_TOKEN`,
`RUNTIME_ATTACH_ID` and `RUNTIME_ATTACH_PORT` are all set, and the token may not be the dashboard or capability
token.

Three scopes exist, and one attached session holds one of them:

- **read** (`runtime:attach`): `whatsapp_get_status`, `whatsapp_list_chats`, `whatsapp_get_messages`,
  `whatsapp_search_chat_memory`. This is what an attached client gets by default.
- **write** (`runtime:attach:write`): the four reads plus `whatsapp_send_message` and
  `whatsapp_approve_draft`. The owner process enables it only with `RUNTIME_ATTACH_WRITE=1`, and only on the
  TLS listener: `RUNTIME_ATTACH_CERT_FILE` and `RUNTIME_ATTACH_KEY_FILE` must both be set, otherwise the
  configuration is rejected at startup. The client asks for this scope with the same variable and fails
  closed if the grant it gets back is not the one it asked for.
- **pair** (`runtime:attach:pair`, #201): the reads plus `whatsapp_connect_whatsapp` and
  `whatsapp_get_pairing` (the 8-digit pairing code, or the QR text while a QR is shown), and never the send
  tools. Pairing issues session credentials, so it is its own grant: the owner enables it only with
  `RUNTIME_ATTACH_PAIR=1` on the TLS listener, the write grant never includes it, and a client sets
  `RUNTIME_ATTACH_PAIR=1` (not together with `RUNTIME_ATTACH_WRITE`) to ask for it. `bun run cli pair` uses it
  to pair through a running agent and draws the QR in the terminal; the QR text and the code are never logged.

Revoking access: every grant proof is signed with a key the gateway creates when it starts, so a restart revokes
every write and pairing proof already handed out. To revoke the attach credential itself, change or remove
`RUNTIME_ATTACH_TOKEN` and restart; clients holding the old token are refused with `UNAUTHENTICATED`.

A write-granted client sends through the owner's own delivery path, so the send ledger still applies: the
caller's `mutationId` is the stable key, the same key with the same payload replays the same intent, and the
same key with a changed payload is refused. No tool outside the two lists above is reachable through the
attach credential, whatever the caller asks for.

## Environment variables (all names the code reads)

| Group | Variables |
| --- | --- |
| Server | `PORT`, `HOST`, `WHATSAPP_TRANSPORT` (baileys default, meta-cloud). State lives in `./data` and the Baileys session in `./data/session`; `DATA_DIR` appears in `.env.example` but no runtime code reads it. |
| Access | `AGENT_DASHBOARD_TOKEN`, `AGENT_CAPABILITIES_OWNER_TOKEN`, `AGENT_CAPABILITY_TOKEN`, `FUNNEL_API_KEY`, `AGENT_ALLOWED_ORIGINS`, `AGENT_ALLOWED_HOSTS` (pinned Host values; other non-loopback Hosts are rejected with 403), `AGENT_TRUSTED_PROXY` (honor forwarded host/proto headers; requires a 24+ char dashboard token), `AGENT_LOCAL_OWNER` (single-user loopback mode; honoured only without a dashboard token) |
| Models (the Settings persona model answers every text call; see `docs/features/2026-12-copilot-upgrades.md`) | `LLM_PROVIDER` (provider adapter selector, #258; `gemini`, `openai-compatible`, or `claude`, unknown values fail closed; `/api/status` also reports the WebSearch, transcription, TTS, and objective-draft slot availability for the selection; the production Team Coordinator host mounts the draft slot behind `POST /api/team-coordinator/v1/objectives/propose`, refusing new drafts with `TEAM_DRAFT_SLOT_UNAVAILABLE` plus the slot's reason when the selection cannot honor pinned draft generation, while stored draft reviews still replay; draft assignees resolve only from the consented roster (#258 slice 11: admission verifies recorded consent evidence per member, the release check re-verifies inside the receipt transaction so consent revoked during the model wait holds the draft, unresolved tasks carry an `assigneeReason`, `GET /api/team-coordinator/v1/consented-roster` lists consented/pending/declined/revoked states, `GET|POST /api/team-coordinator/v1/objectives/draft-assignments` is the owner assignment flow over the immutable review artifact — non-consented assignees refuse `422 ASSIGNEE_NOT_CONSENTED` — `GET /api/team-coordinator/v1/consent-audit` exposes the consent-check audit, and `/api/status` reports `llmProvider.draft.consentedRoster` availability and consented-member count; #258 slice 12 partitions rosters by owner — every roster read, consent check, audit row, draft admission/release fence, and assignment resolution runs inside the requesting owner's project-authority partition, roster entries and audit rows carry `ownerId`, `/api/status` counts only the dashboard owner's partition, and `doctor` reports enrolled members and audit rows per owner without claiming live consent); the draft status also carries the live mount health — implementation, pinned model, and for the Vertex REST mount its token source, location, and token-cache state, never the token), `VERTEX_DRAFT_PROJECT`, `VERTEX_DRAFT_LOCATION`, `VERTEX_DRAFT_MODEL` (exact pinned publisher model; no default), `VERTEX_DRAFT_TOKEN_SOURCE` (`service_account` or `metadata`), `VERTEX_DRAFT_SERVICE_ACCOUNT_JSON`, `VERTEX_DRAFT_SERVICE_ACCOUNT_FILE`, `GOOGLE_APPLICATION_CREDENTIALS` (the explicit production Vertex draft mount, #258 slice 6: off unless any `VERTEX_DRAFT_*` is set, partial or invalid configuration fails closed as an unavailable slot naming the variables to fix, the host exchanges a signed service-account JWT — or reads the instance metadata endpoint — for cached OAuth2 access tokens, credential values are read once at boot and never logged, and `doctor` probes the token exchange live), `LLM_MODEL`, `OPENAI_COMPATIBLE_BASE_URL`, `OPENAI_COMPATIBLE_API_KEY`, `OPENAI_COMPATIBLE_MODEL`, `OPENAI_COMPATIBLE_FALLBACK_MODELS`, `OPENAI_COMPATIBLE_ROUTER_TRIVIAL_MODEL`, `OPENAI_COMPATIBLE_ROUTER_STANDARD_MODEL`, `OPENAI_COMPATIBLE_ROUTER_COMPLEX_MODEL`, `OPENAI_COMPATIBLE_REFLECTION_MODEL`, `OPENAI_COMPATIBLE_FOLD_MODEL`, `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL`, `ANTHROPIC_BASE_URL`, `ANTHROPIC_VERSION`, `ANTHROPIC_FALLBACK_MODELS`, `ANTHROPIC_ROUTER_TRIVIAL_MODEL`, `ANTHROPIC_ROUTER_STANDARD_MODEL`, `ANTHROPIC_ROUTER_COMPLEX_MODEL`, `ANTHROPIC_REFLECTION_MODEL`, `ANTHROPIC_FOLD_MODEL`, `TTS_PROVIDER` (text-to-speech slot selector, #258 slice 7: `google` default or `openai-compatible` speech endpoint; independent of `LLM_PROVIDER`, invalid explicit selections refuse with a typed 503 and fail `doctor`), `OPENAI_COMPATIBLE_TTS_BASE_URL`, `OPENAI_COMPATIBLE_TTS_API_KEY`, `OPENAI_COMPATIBLE_TTS_MODEL`, `OPENAI_COMPATIBLE_TTS_MODELS`, `OPENAI_COMPATIBLE_TTS_VOICE`, `OPENAI_COMPATIBLE_TTS_VOICES`, `OPENAI_COMPATIBLE_TTS_FORMAT`, `OPENAI_COMPATIBLE_TTS_SPEED`, `OPENAI_COMPATIBLE_TTS_MAX_CHARS`, `TTS_STREAMING` (streaming synthesis for either TTS selection, #258 slice 8: provider audio streams into a progressive Ogg Opus transcode, WhatsApp sends only complete validated audio, `false` keeps the buffered paths; `/api/status` reports the flag as `llmProvider.tts.streaming`), `TTS_CHUNK_TIMEOUT_MS` (longest silence allowed between streamed audio chunks), stored designed voices (#258 slice 9: `POST /api/persona/voice-design` requires `consentAttested: true` — the voice is a synthetic design from a written profile, not a clone of a real person without their consent — and returns the durable designed-voice record persisted with the persona voice profile; synthesis fails closed on unknown/unowned or consent-missing designed voices, providers without stored-voice support refuse them typed instead of substituting a catalog voice, and `/api/status` reports `llmProvider.tts.storedVoices` plus the owned `designedVoices` count), designed-voice lifecycle (#258 slice 10: `GET /api/persona/voice-design` lists designed voices with lifecycle state and usage audit; `POST /api/persona/voice-design/:voiceId/revoke` revokes consent so the voice refuses synthesis immediately; `DELETE /api/persona/voice-design/:voiceId` deletes provider-side via the Google Voices API with an honest local tombstone (`provider_delete_failed` stays retryable, `?erase=true` removes the local profile once provider deletion is confirmed); `PATCH /api/persona/voice-design/:voiceId` renames the workspace profile — the Voices API has no update method, so the provider display name is immutable; `/api/status` reports `llmProvider.tts.designedVoiceLifecycle` counts), voice cloning from samples (#258 slice 13: `POST /api/persona/voice-clone` clones via Google Voices replication behind the clone consent gate — `consentAttested: true` plus `sampleOwnership` (`own_voice`, or `consented_donor` with `donorConsentAttested: true`); samples are bounded WAV 16-bit PCM mono 24 kHz (reference 10–120s, consent recording 3–60s, same adult speaker reading the consent statement, verified provider-side), raw samples are discarded after creation unless retention is consented (the record keeps SHA-256 provenance under the `voice-clone-consent-v1` statement), providers without a cloning contract refuse typed `clone_unsupported`, cloned voices inherit the slice-10 lifecycle (revoke/delete/erasure including provenance), synthesis carries synthetic-audio disclosure (Ogg comment + `X-Synthetic-Audio` preview header), and `/api/status` reports `llmProvider.tts.voiceCloning` plus the `clonedVoices` count), encrypted voice-sample retention and re-cloning (#258 slice 14: `WA_VOICE_SAMPLE_KEY` — base64 or hex 32-byte AES-256-GCM key — enables the encrypted sample store under `<DATA_DIR>/voice-samples`; without it retention refuses typed `sample_store_unavailable` and cloning is unaffected, and `doctor` reports the store state. `POST /api/persona/voice-clone` accepts `retainSamples` with `retentionDays` (1–365, default 30) and, for donor clones, `donorRetentionConsentAttested` — retention is a separate consent from cloning, legacy records without it cannot retain or re-clone; `POST /api/persona/voice-design/:voiceId/reclone` re-creates the voice from retained samples (optional fresh `consentAudioBase64`), preserving the retention expiry and deleting the replaced provider voice; `DELETE /api/persona/voice-design/:voiceId/samples` destroys retained samples only. Revoking consent, deleting, or erasing a voice destroys its retained samples immediately (local biometric data never waits on the provider; `erasurePending` tracks the provider side), expired samples purge on sight, and `/api/status` reports `llmProvider.tts.sampleRetention` availability, retained count, and nearest expiry), `GEMINI_API_KEY`, `GEMINI_PROVIDER`, `GEMINI_MODEL`, `GEMINI_FALLBACK_MODELS`, `GEMINI_FOLD_MODEL`, `GEMINI_REFLECTION_MODEL`, `GEMINI_TRANSCRIBE_MODEL`, `GOOGLE_CLOUD_PROJECT`, `GCP_PROJECT`, `TYPESAFE_API_KEY`, `TYPESAFE_BASE_URL`; build-time changelog enrichment: `CHANGELOG_AI_MODEL` (must belong to the selected provider; the changelog build stays deterministic without provider credentials) |
| Router | `JEV_ROUTER_ENABLED`, `JEV_EXTERNAL_ROUTING_ALLOWED`, `JEV_CONFIDENCE_THRESHOLD`, `JEV_ROUTER_TIMEOUT_MS` |
| Planner | `AGENT_PLANNER_ALLOW_WRITES`, `AGENT_PLANNER_ALLOWED_SCOPES`, `AGENT_PLANNER_BRAND_ID`, `AGENT_PLANNER_INBOUND`, `AGENT_PLANNER_MAX_STEPS`, `AGENT_AUTOPILOT_BRAND_ID`, `AGENT_CAPABILITIES_AUTOPILOT` |
| Meta Cloud | `META_CLOUD_ACCESS_TOKEN`, `META_CLOUD_APP_SECRET`, `META_CLOUD_VERIFY_TOKEN`, `META_CLOUD_PHONE_NUMBER_ID`, `META_CLOUD_BUSINESS_ACCOUNT_ID`, `META_CLOUD_GRAPH_VERSION` |
| Postgres / Supabase | `DATASTORE` (postgres fails closed), `DATABASE_URL`, `DATABASE_TRANSACTION_URL`, `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SECRET_KEY` |
| Features | `CONTEXT_FOLD_ENABLED`, `AGENT_MEDIA_PYTHON` |
| Proactive quiet hours (#211) | `AGENT_PROACTIVE_QUIET_HOURS` (`21-9` style, hours 0 to 23; a window past midnight wraps, an equal pair means no window) and `AGENT_PROACTIVE_QUIET_TZ` (IANA zone, default the server's zone). Automated proactive sends (the classes the consent recheck covers) are held to the end of the window and then go out; replies to the customer, owner sends, drafts, team sends and transactional reminders are exempt. Unset keeps dispatch unchanged; a malformed value refuses startup. |
| MCP discovery (#206) | `MCP_TOOLS_PAGE_SIZE`: a positive number pages `tools/list` with scope-bound cursors; unset means one full page and every cursor is refused. |
| Runtime mode (#202) | `WA_RUNTIME_MODE`: `owner` (default; only the running agent opens the WhatsApp session, a standalone MCP runner is read-only unless attached) or `legacy` (a standalone MCP runner may own the session with `MCP_WHATSAPP_CHANNEL=managed` or unset; the attach gateway is refused). Switching is a flip and a restart; neither mode writes to the data directory. |
| Runtime attach (an attached stdio MCP client reading and sending through the owner process; see [Runtime attach](#runtime-attach)) | `RUNTIME_ATTACH_TOKEN`, `RUNTIME_ATTACH_ID`, `RUNTIME_ATTACH_PORT`, `RUNTIME_ATTACH_CERT_FILE`, `RUNTIME_ATTACH_KEY_FILE` (server), `RUNTIME_ATTACH_CA_FILE` (client), `RUNTIME_ATTACH_WRITE`, `RUNTIME_ATTACH_PAIR` |
| GitHub review app | `GITHUB_APP_WEBHOOK_SECRET` (the other `GITHUB_APP_*` and `SOURCERY_TOKEN` values are in `.env.example`) |
| Chatwoot bridge (#504) | `CHATWOOT_API_TOKEN` (agent API access token for the mirror), `CHATWOOT_WEBHOOK_SECRET` (the Chatwoot webhook's signing secret; reply-back stays disabled without it). Base URL, account, inbox, the default Chatwoot agent ID, the local-assignee → Chatwoot-agent map, the media/labels/assignment/status sync toggles, the multi-inbox routes (tag/phone-prefix/chat-kind, first match wins), and the group/LID/snooze toggles are owner settings in the dashboard, not env. |

Not read by the runtime despite being in `.env.example`: `DATA_DIR`, `GOOGLE_CLOUD_LOCATION` (the Gemini client takes its location only from a constructor option, default `global`).

Script settings (not the service): `OSV_SCANNER_BIN`, `OSV_SCANNER_TIMEOUT_MS` for `scripts/security-audit.ts`.

Secrets: `GEMINI_API_KEY`, `OPENAI_COMPATIBLE_API_KEY`, `ANTHROPIC_API_KEY`, `TYPESAFE_API_KEY`, `VERTEX_DRAFT_SERVICE_ACCOUNT_JSON` and the service-account credential files named by `VERTEX_DRAFT_SERVICE_ACCOUNT_FILE`/`GOOGLE_APPLICATION_CREDENTIALS`, all tokens and keys above, `META_CLOUD_ACCESS_TOKEN`, `META_CLOUD_APP_SECRET`, `SUPABASE_SECRET_KEY`, `DATABASE_URL`, `DATABASE_TRANSACTION_URL`, `GITHUB_APP_PRIVATE_KEY`, `LOG_HASH_SALT` (if set). Keep them out of logs and screenshots.

## Measured memory

Started with `bun run src/index.ts` on Bun 1.4.5, Linux, unpaired (QR ready), no traffic: **about 96 MiB resident (VmRSS 98,044 kB)** after 14 s. The README's earlier "~80 MB" claim was not backed by a measurement, so it now states this number. A paired session under message load was not measured and will be higher.
