# Fable Agentic WhatsApp

> Browserless WhatsApp copilot and autonomous moderator with SSE streaming, multi-model fallback, SQLite WAL runtime storage, optional PostgreSQL learning-memory integration, PostgreSQL migration tooling, and MCP support.

For an evidence-based breakdown of what is implemented, partial, and planned, see [Implementation status](docs/IMPLEMENTATION_STATUS.md). A source-code implementation or green unit test does not by itself establish live WhatsApp delivery or production readiness.

## Core capabilities

- **Socket transport**: Browserless WebSocket engine powered by `@whiskeysockets/baileys` directly over the Noise Protocol (no browser engine; measured about 96 MiB resident at idle, unpaired, with no traffic, see docs/ENDPOINTS_AND_ENVIRONMENT.md). Supports QR and 8-digit phone pairing.
- **Multi-model fallback**: Full support for Google Gemini 4 generation (`gemini-4-carbon`, `gemini-4-argon`, `gemini-4-hydrogen`, `gemini-4-neon`, `gemini-4-flash`, `gemini-4-pro`) as well as Gemini 3 (`gemini-3.1-pro`, `gemini-3.8-flash`) via Vertex AI using the local gcloud CLI. Fails closed on authentication errors (401/403); falls back automatically on rate limits (429) and upstream server errors (5xx).
- **Human cadence simulation**: Inbound burst accumulator fuses rapid sequential messages into a single turn. Multi-bubble message splitting and randomized typing delays (1500 to 4500 ms) reflect natural conversational pacing.
- **Push-to-talk voice notes & reactions**: Inbound audio notes (`audio/ogg`, `audio/mp4`, `audio/mpeg`) are transcribed via Gemini across both Baileys socket and Meta Cloud API transports. Outbound voice synthesis generates WhatsApp voice notes (`ptt: true`) with configurable voice profiles, alongside native emoji reactions that the model proposes only when it judges them a clear fit; a guard drops laughter or surprise on complaints and bad news, and the owner can turn reactions off via persona settings.
- **Continuous learning & memless retrieval**: Sub-millisecond zero-LLM memory retrieval (`MemlessMemoryIndex`) with Arabic/English bilingual normalization, bitemporal valid/transaction time auditing, and background reflection synthesis extracting procedural rules and semantic contact preferences into durable memory with fail-closed credential scrubbing.
- **Operational moderation & AI disclosure**:
  - *Autopilot*: Automatic responses with simulated typing delay and owner-controlled AI disclosure policy (guaranteed `never-claim-human` invariant and dialect presets: Egyptian, Gulf, Levantine, MSA).
  - *Copilot*: Draft preparation with confidence scores and reasoning traces for one-click human approval.
  - *Human*: Silent observation with manual operator control.
- **Model Context Protocol (MCP) & Runtime Attach**: Native stdio MCP server exposing 152 tools alongside an authorized runtime attach gateway (`/api/attach/*`) with scoped read/write tokens for Claude Desktop, Gemini CLI, Cursor, and external agent integrations. Features proactive conversation initiation (`whatsapp_chat_initiate`) routed through the send ledger with anti-spam cooldown, rate limits, and audit tracking.

- **Fable Patch management**: Dynamic capability configuration and rule hot-patching with visual preview, atomic activation, and one-click rollback (`/settings/patches` and `/api/fable-patch/*`).
- **CRM & Executive Autopilot**: Built-in CRM store (pipeline stages, tags, quick replies, automations, webhooks, scrypt-hashed scoped API keys) alongside time-zone aware executive follow-up autopilot, staff-chat pipeline isolation (keeping internal colleague communication strictly decoupled from customer sales/support funnels), team-coordinator consent controls, and ConflictMediator with owner draft oversight and teammate privacy protection.
- **Persistence, security and migration**: Chat, draft and capability runtime stores use SQLite WAL with sandboxed `DATA_DIR` test isolation. Hardened dashboard security headers (`CSP`, `HSTS`, `X-Frame-Options`), login failure rate-limiting, structured safe runtime logging, and PostgreSQL migration tooling. See [Implementation status](docs/IMPLEMENTATION_STATUS.md).
- **Web cockpit**: React 19 interface with Tailwind CSS, bilingual layout (Arabic RTL and English LTR), real-time Server-Sent Events (SSE), CRM Hub, Brand Brain manager, and owner session authentication.

## Quick start

See [Onboarding guide](docs/ONBOARDING.md) for initial setup, phone pairing, and moderation mode selection.

### Prerequisites

- [Bun](https://bun.sh) (v1.4.0 or later)
- Google Cloud SDK authenticated (`gcloud auth login`) with a configured project
- Writable SQLite storage for the current chat/draft/capability runtime; a PostgreSQL URL is optional for learning memory and migration operations
- Optional: Python 3.9+ for bounded document extraction (`workers/media-python`)

### Installation

```bash
bun install --frozen-lockfile
(cd ui && bun install --frozen-lockfile)
bun run build
```

### Environment diagnostics

```bash
bun run cli doctor
```

### Starting the application

```bash
# Start in development mode with hot reloading
bun run dev

# Or start the production server
bun run start
```

The web cockpit runs at `http://localhost:3000`.

### Terminal testing

```bash
# Test the Gemini moderator decision pipeline without sending a message
bun run cli simulate "السلام عليكم، هو الكورس متاح حالياً وبكام؟"

# Pair a WhatsApp companion client from the command line
bun run cli pair
```

## Configuration

Set environment variables in `.env`. See [`.env.example`](.env.example) for default values.

| Variable | Type | Default | Description |
|---|---|---|---|
| `PORT` | number | `3000` | HTTP port for REST API and web UI |
| `HOST` | string | `127.0.0.1` | Network interface to bind |
| `DATA_DIR` | string | `./data` | Runtime data directory for SQLite databases and WhatsApp session state |
| `GOOGLE_CLOUD_ACCOUNT` | string | | Optional explicit gcloud account; defaults to active account |
| `LLM_PROVIDER` | string | gemini | Which LLM provider adapter answers model calls (#258): `gemini`, `openai-compatible` (chat-completions endpoints such as ChatGPT, DeepSeek, Kimi, OpenRouter, or a local server), or `claude` (the Anthropic Messages API). An unknown value fails closed at boot. Voice-note transcription needs an audio-capable provider (Gemini today); voice replies use the TTS slot selected by `TTS_PROVIDER` regardless of this selection |
| `OPENAI_COMPATIBLE_BASE_URL` | string | | Base URL of the OpenAI-compatible endpoint (required with `LLM_PROVIDER=openai-compatible`), e.g. `https://api.deepseek.com/v1` or `http://127.0.0.1:11434/v1` for a local server. https required; plain http only on loopback |
| `OPENAI_COMPATIBLE_API_KEY` | string | | API key for the OpenAI-compatible endpoint; required off loopback, optional for keyless local servers |
| `OPENAI_COMPATIBLE_MODEL` | string | | Model the endpoint serves (required with `LLM_PROVIDER=openai-compatible`; `LLM_MODEL` also satisfies it) |
| `OPENAI_COMPATIBLE_FALLBACK_MODELS` | string | | Comma-separated fallback models for the OpenAI-compatible provider |
| `OPENAI_COMPATIBLE_ROUTER_TRIVIAL_MODEL` | string | | Trivial-tier routing model for the OpenAI-compatible provider (defaults to `OPENAI_COMPATIBLE_MODEL`) |
| `OPENAI_COMPATIBLE_ROUTER_STANDARD_MODEL` | string | | Standard-tier routing model for the OpenAI-compatible provider (defaults to `OPENAI_COMPATIBLE_MODEL`) |
| `OPENAI_COMPATIBLE_ROUTER_COMPLEX_MODEL` | string | | Complex-tier routing model for the OpenAI-compatible provider (defaults to `OPENAI_COMPATIBLE_MODEL`) |
| `TTS_PROVIDER` | string | google | Which text-to-speech implementation fills the voice-reply slot (#258): `google` (the Google credential route) or `openai-compatible` (an OpenAI-compatible speech endpoint). Independent of `LLM_PROVIDER`; an invalid explicit selection makes the slot refuse with a typed 503 and fails `doctor`. Stored designed voices (`voice_…`) are a Google-only capability behind a consent attestation (#258 slice 9); the OpenAI-compatible endpoint refuses them typed instead of substituting a catalog voice |
| `OPENAI_COMPATIBLE_TTS_BASE_URL` | string | | Base URL of the speech endpoint (required with `TTS_PROVIDER=openai-compatible`; falls back to `OPENAI_COMPATIBLE_BASE_URL`). https required; plain http only on loopback |
| `OPENAI_COMPATIBLE_TTS_API_KEY` | string | | Speech endpoint API key (falls back to `OPENAI_COMPATIBLE_API_KEY`); required off loopback |
| `OPENAI_COMPATIBLE_TTS_MODEL` | string | | Speech model the endpoint serves (required with `TTS_PROVIDER=openai-compatible`), e.g. `gpt-4o-mini-tts` |
| `OPENAI_COMPATIBLE_TTS_MODELS` | string | | Comma-separated speech model catalog; profile models outside it never reach the wire |
| `OPENAI_COMPATIBLE_TTS_VOICE` | string | alloy | Default speech voice; must name a voice in the configured catalog |
| `OPENAI_COMPATIBLE_TTS_VOICES` | string | OpenAI catalog | Comma-separated voice catalog the endpoint serves; persona voices outside it fall back to the default voice |
| `OPENAI_COMPATIBLE_TTS_FORMAT` | string | opus | Requested audio format (`opus`, `wav`, `mp3`, `flac`, `aac`); non-Opus audio is transcoded to WhatsApp Ogg Opus |
| `OPENAI_COMPATIBLE_TTS_SPEED` | number | | Speech speed multiplier, 0.25–4 |
| `OPENAI_COMPATIBLE_TTS_MAX_CHARS` | number | 4096 | Per-request input character limit; longer text is chunked at sentence boundaries |
| `TTS_STREAMING` | string | true | Streaming synthesis for either TTS selection (#258 slice 8): provider audio streams into a progressive Ogg Opus transcode for lower first-audio latency; WhatsApp sends only complete validated audio and a mid-stream failure sends nothing. `false` keeps the buffered paths |
| `TTS_CHUNK_TIMEOUT_MS` | number | 15000 | Longest silence allowed between streamed audio chunks (100–120000); a stalled chunk fails the synthesis instead of hanging the reply |
| `ANTHROPIC_API_KEY` | string | | Anthropic API key; required with `LLM_PROVIDER=claude` off loopback, optional for keyless loopback proxies |
| `ANTHROPIC_MODEL` | string | | Claude model to call (required with `LLM_PROVIDER=claude`; `LLM_MODEL` also satisfies it) |
| `ANTHROPIC_BASE_URL` | string | `https://api.anthropic.com` | Anthropic API base URL; https required, plain http only on loopback |
| `ANTHROPIC_VERSION` | string | `2023-06-01` | Anthropic API version header value (a `YYYY-MM-DD` date) |
| `ANTHROPIC_FALLBACK_MODELS` | string | | Comma-separated fallback models for the Claude provider |
| `ANTHROPIC_ROUTER_TRIVIAL_MODEL` | string | | Trivial-tier routing model for the Claude provider (defaults to `ANTHROPIC_MODEL`) |
| `ANTHROPIC_ROUTER_STANDARD_MODEL` | string | | Standard-tier routing model for the Claude provider (defaults to `ANTHROPIC_MODEL`) |
| `ANTHROPIC_ROUTER_COMPLEX_MODEL` | string | | Complex-tier routing model for the Claude provider (defaults to `ANTHROPIC_MODEL`) |
| `CHANGELOG_AI_MODEL` | string | | Build-time changelog enrichment model; must belong to the selected `LLM_PROVIDER` (unset uses its default model; without credentials the changelog stays deterministic) |
| `VERTEX_DRAFT_MODEL` | string | | Production Vertex REST objective-draft mount (#258): exact pinned publisher model; setting any `VERTEX_DRAFT_*` mounts Vertex drafting, partial/invalid config fails closed |
| `VERTEX_DRAFT_PROJECT` / `VERTEX_DRAFT_LOCATION` | string | `GOOGLE_CLOUD_PROJECT` / `global` | Vertex project and location for the draft mount |
| `VERTEX_DRAFT_TOKEN_SOURCE` | string | `service_account` when a credential is configured | Access-token source: `service_account` (signed JWT exchange) or `metadata` (instance metadata endpoint) |
| `VERTEX_DRAFT_SERVICE_ACCOUNT_JSON` / `VERTEX_DRAFT_SERVICE_ACCOUNT_FILE` | string | | Service-account credential for the Vertex draft mount, by env value or file path (`GOOGLE_APPLICATION_CREDENTIALS` also honored); read once at boot, never logged |
| `GEMINI_PROVIDER` | string | vertex | Gemini credential mode: `vertex`: gcloud/Vertex AI only (local default). `api_key`: `GEMINI_API_KEY` only, no gcloud needed (default in the Docker image). `auto`: gcloud first, then the key |
| `GEMINI_API_KEY` | string | | Gemini Developer API key; required when `GEMINI_PROVIDER=api_key` |
| `GOOGLE_CLOUD_PROJECT` | string | | Google Cloud project ID for Vertex AI |
| `GOOGLE_CLOUD_LOCATION` | string | `us-central1` | Regional location for Vertex AI endpoints |
| `GEMINI_MODEL` | string | `gemini-4-argon` | Primary model identifier (`gemini-4-carbon`, `gemini-4-argon`, `gemini-4-hydrogen`, `gemini-4-neon`, etc.). `LLM_MODEL` overrides it provider-neutrally |
| `GEMINI_FALLBACK_MODELS` | string | | Comma-separated fallback model chain |
| `GEMINI_TRANSCRIBE_MODEL` | string | `gemini-3.8-flash` | Voice note audio transcription model (e.g. `gemini-4-hydrogen` or `gemini-4-neon`) |
| `MAX_MESSAGES_PER_CHAT_PER_MINUTE` | number | `20` | Per-chat outbound cap for every send path (auto, manual, drafts, MCP); refused sends are recorded as `rate_limited` |
| `AGENT_DASHBOARD_TOKEN` | string | | Secret token (24+ characters) required to access web cockpit |
| `AGENT_MAX_AUTOPILOT_REPLIES_PER_CHAT` | integer | `0` | Maximum AI reply turns per chat since the last confirmed dashboard reply, within retained ledger history; 0 disables it |
| `AGENT_SALES_CUSTOMER_STATE_FLOOR` | 0 or 1 | 0 | Let recent, distinct sales turns raise the review requirement for a reply; never grants permission to send |
| `AGENT_DASHBOARD_TRUSTED_PROXY` | string | | Optional exact IPs of controlled immediate proxies for per-client login throttling; proxy must overwrite or append the adjacent client to X-Forwarded-For |
| `AGENT_ALLOWED_ORIGINS` | string | | Comma-separated allowed origins when running behind a reverse proxy |
| `AGENT_ALLOWED_HOSTS` | string | | Comma-separated pinned Host values (`host`, `host:port`, `*.domain`); requests with any other non-loopback Host are rejected (DNS-rebinding guard) |
| `AGENT_TRUSTED_PROXY` | boolean | `false` | Honor `X-Forwarded-Host/Proto` only when a proxy you control sets them; requires a 24+ char `AGENT_DASHBOARD_TOKEN` |
| `DATABASE_URL` | string | | PostgreSQL connection string (Supavisor pooler port 5432) |
| `DATABASE_TRANSACTION_URL` | string | | Supabase transaction pooler connection string (port 6543) |
| `REDIS_URL` | string | | Optional Redis URL for L2 Semantic Memory Cache (auto-wired to `redis://redis:6379` in `docker-compose.yml`) |
| `AGENT_CAPABILITIES_OWNER_TOKEN` | string | | Secret token protecting Brand Brain capability endpoints |
| `AGENT_AUTOPILOT_BRAND_ID` | string | `default` | Tenant identifier for multi-brand memory isolation |
| `MIN_TYPING_DELAY_MS` | number | `2000` | Minimum simulated typing delay |
| `MAX_TYPING_DELAY_MS` | number | `5000` | Maximum simulated typing delay |

## Web cockpit access and security

The web cockpit listens on `127.0.0.1` by default. When deployed on a remote host:

1. Configure `HOST=0.0.0.0` and set `AGENT_DASHBOARD_TOKEN` to a secret of at least 24 characters.
2. Route traffic through an HTTPS reverse proxy (such as Cloudflare or Nginx).
3. Set `AGENT_ALLOWED_ORIGINS` to the public HTTPS domain. The API pins the `Host` header to loopback and configured hosts (the origins above, `AGENT_ALLOWED_HOSTS`, and a specific `HOST` bind), so requests arriving under any other hostname — including a DNS-rebinding domain — are rejected before they reach the API.
4. If the proxy sets `X-Forwarded-Host`/`X-Forwarded-Proto`, set `AGENT_TRUSTED_PROXY=true` so those headers are honored; they are ignored otherwise.
5. The web application authenticates using `AGENT_DASHBOARD_TOKEN` and issues an `HttpOnly`, `SameSite=Strict` session cookie.

Brand Brain management APIs are separately protected by `AGENT_CAPABILITIES_OWNER_TOKEN`.

## MCP server integration

To use WhatsApp Agent tools inside Claude Desktop, Cursor, or Gemini CLI, register the stdio runner:

```json
{
  "mcpServers": {
    "whatsapp": {
      "command": "bun",
      "args": ["run", "/absolute/path/to/whatsapp-agent/src/mcp/cli.ts"]
    }
  }
}
```

The runner starts its own managed WhatsApp socket from the saved session (`./data/session`) and waits up to `MCP_CONNECT_TIMEOUT_MS` (default 20000) for it to connect. If it does not connect, tools still start and `whatsapp_get_status` reports the real state. WhatsApp allows one live socket per session, so do not run the MCP runner while the main app (`bun run start`) uses the same `./data` directory. Set `MCP_WHATSAPP_CHANNEL=none` for a read-only runner with no socket: only the list, read, search, fold and status tools are offered, and reading messages does not mark chats read.

When the main app already owns the session, run the MCP server as an attached client instead of a second socket: set `MCP_WHATSAPP_CHANNEL=attach` with `RUNTIME_ATTACH_ID`, `RUNTIME_ATTACH_PORT`, `RUNTIME_ATTACH_TOKEN` and `RUNTIME_ATTACH_CA_FILE`. It negotiates with the app on a loopback listener, pins the app's certificate, and proxies its tools. By default it gets four read tools (status, list chats, get messages, search chat memory). Sending and approving drafts require the owner to opt in with `RUNTIME_ATTACH_WRITE=1` on both sides and a TLS listener (`RUNTIME_ATTACH_CERT_FILE` / `RUNTIME_ATTACH_KEY_FILE`); the grant is refused without it, and a send still goes through the owner's send ledger, so the caller's `mutationId` is the stable key and a changed payload on the same key is refused. See [Endpoint inventory, permissions and environment](docs/ENDPOINTS_AND_ENVIRONMENT.md#runtime-attach).

Limits of the standalone runner: it does not ingest new inbound messages or delivery receipts while running (the main app does that), so message reads show history up to the last main-app run, and send statuses are not updated by receipts. Closing the stdio session stops the socket, but a send in flight when the process is killed can be left `uncertain` in the ledger. Diagnostics go to stderr; stdout carries only the MCP protocol.

### Available MCP tools

The MCP server exposes 152 tools (`whatsapp_funnel_scatter_gather` is registered when a funnel engine is passed to `createWhatsAppMcpServer`). For the full domain-by-domain schema, parameter reference, and execution contracts, see the [MCP System Architecture](docs/MCP_SYSTEM.md).


| Tool | Parameters | Description |
|---|---|---|
| `whatsapp_list_chats` | `query?: string`, `sortBy?: 'last_active' \| 'name' \| 'unread'`, `cursor?: string`, `limit?: number`, `includeLastMessage?: boolean`, `isGroup?: boolean`, `tag?: string`, `stage?: string`, `unreadOnly?: boolean`, `status?: string`, `assignee?: string`, `unassigned?: boolean`, `needsAttention?: boolean` | Discover chats by Arabic-normalized name/contact/phone/JID query with keyset cursor pagination; rows carry lifecycle state, CRM contact summaries, and framed last-message excerpts. |
| `whatsapp_list_calls` | `chatId?: string`, `status?: string`, `limit?: number`, `offset?: number` | List inbound WhatsApp calls from the call log (newest first) with lifecycle status, video/group flags, auto-reject outcome, and fallback-text outcome. |
| `whatsapp_get_messages` | `chatId: string`, `limit?: number`, `format?: 'structured' \| 'compact'`, `tokenBudget?: number`, `asOf?: number \| string` | Retrieve conversation history with provenance-tagged, sender-resolved message rendering; compact format renders one framed line per message. Edited messages carry `edited`/`editedAt`/`editCount` with the corrected text (compact: `[edited edits=n]`); deleted messages render as tombstones (`deleted`/`deletedAt`, compact: `[deleted]`) with text, transcription, and media affordance withheld. `asOf` (epoch ms or ISO 8601) reads state as of that instant, marked `historical`, without marking the chat read. |
| `whatsapp_search_chat_memory` | `chatId: string`, `query: string`, `limit?: number`, `format?: 'structured' \| 'compact'`, `tokenBudget?: number` | Search a single WhatsApp chat in raw messages and summarized historical folds, rendered through the same provenance-tagged layer as `whatsapp_get_messages`. |
| `whatsapp_search_enterprise_memory` | `scopeId: string`, `query: string`, `scope?: string`, `limit?: number` | Zero-LLM hybrid search (Arabic-normalized BM25+ + Graph RRF) over consolidated enterprise memories. |
| `whatsapp_consolidate_memory` | `scopeId: string`, `text: string`, `scope?: string`, `category?: string` | Consolidate a fact into enterprise memory via AUDN cycle (Add/Update/Delete/Noop) with credential screening. |
| `whatsapp_get_memory_graph` | `scopeId: string`, `query: string`, `depth?: number`, `asOf?: number`, `knownAt?: number` | Traverse the temporal entity-relationship graph. Both cutoffs are Unix milliseconds: `asOf` selects effective time, `knownAt` selects knowledge recorded by that time (omitted: current knowledge). |
| `whatsapp_get_chat_folds` | `chatId: string`, `tier?: number`, `format?: 'structured' \| 'compact'` | List historical fold summaries with derived-content provenance. |
| `whatsapp_get_context_status` | `chatId: string` | Retrieve real-time Dynamic Context Window and Active Context Pruning (ACP) budget status, token usage, compression ratio, active folds count per tier, and pruning recommendations. |
| `whatsapp_compress_context_now` | `chatId: string` | Trigger immediate active context pruning and hierarchical folding for a chat to reclaim context window headroom. |
| `whatsapp_decompress_fold` | `chatId: string`, `foldId: string`, `aroundMessageId?: string`, `offset?: number`, `limit?: number`, `format?: 'structured' \| 'compact'`, `tokenBudget?: number` | Inspect raw messages behind a fold through the provenance-tagged rendering layer (marked historical). |
| `whatsapp_send_message` | `chatId: string`, `text: string`, `replyToMessageId?: string`, `mutationId?: string` | Send a WhatsApp message or reply to a contact as a human moderator with realistic typing delay. |
| `whatsapp_send_interactive` | `chatId: string`, `interactive: object`, `replyToMessageId?: string`, `mutationId?: string` | Offer tappable reply buttons or a list (Meta Cloud native choices; Baileys sends numbered text). |
| `whatsapp_send_reaction` | `chatId: string`, `messageId: string`, `emoji: string`, `mutationId?: string` | React to a WhatsApp message with an emoji (e.g. 👍, ❤️, 🙏, 😂). |
| `whatsapp_get_status` | *(none)* | Check WhatsApp companion device connection status, authenticated account phone number, and pending moderator drafts. |
| `whatsapp_inbound_archive_status` | `limit?: number` | Inspect inbound durability: raw webhook archive counts, replay and drop totals, failed inbound jobs, and recent dead/error rows needing operator action. |
| `whatsapp_inbound_archive_requeue` | `id: string` | Requeue a dead or error inbound archive row for replay through the same parser and dispatch; delivery is idempotent by message id. |
| `whatsapp_inbound_job_requeue` | `id: string` | Requeue a terminally failed inbound job with a fresh attempt budget. |
| `whatsapp_set_chat_mode` | `chatId: string`, `mode: string` | Set the agent operation mode for a specific chat: autopilot (AI replies automatically), copilot (AI prepares drafts for human approval), or human (AI disabled). |
| `whatsapp_set_conversation_status` | `chatId: string`, `status: string` | Set a conversation lifecycle status: open (needs handling), pending (parked, still handled), or resolved (done; a new customer message reopens it). Status is independent of agent mode. |
| `whatsapp_assign_conversation` | `chatId: string`, `assignee?: string` | Assign a conversation to the owner or a roster member (team-coordinator member id). Omit assignee or pass null to unassign. |
| `whatsapp_get_conversation_metrics` | *(none)* | Conversation lifecycle metrics: counts by status, unassigned/needs-attention totals, reopens, conversations awaiting a first response, and average/median first-response and first-human-response times. |
| `whatsapp_get_conversation_lifecycle` | `chatId: string`, `limit?: number` | Lifecycle state and audit trail (status changes, assignments, reopens, first inbound/response) for one conversation. |
| `whatsapp_approve_draft` | `draftId: string`, `editedText?: string` | Approve and send a pending AI moderator draft reply to the contact. |
| `whatsapp_manage_memory` | `chatId: string`, `action: string`, `content?: string`, `index?: number` | Manage explicit contact facts, preferences, and long-term memory (save, list, delete by index, or clear). Intercepts and rejects credentials. |
| `whatsapp_set_chat_style` | `chatId: string`, `style: string` | Configure conversational persona and tone for a specific contact: professional, casual, playful, assertive, or empathetic. |
| `whatsapp_get_current_time` | `timezone?: string` | Get the authoritative current system date, time, day of week, and timezone for real-time temporal grounding. |
| `whatsapp_check_temporal_freshness` | `prompt: string`, `timezone?: string`, `mode?: string` | Classify a message or query into STATIC, VERSIONED, VOLATILE, or LIVE freshness class and build a TemporalEnvelope. |
| `whatsapp_get_crm_overview` | *(none)* | Get CRM KPIs: contact counts by stage, tags, quick replies, active automations, API keys, and webhook delivery stats. |
| `whatsapp_list_quick_replies` | *(none)* | List saved quick-reply snippets with shortcuts and usage counts. |
| `whatsapp_create_quick_reply` | `title: string`, `contentText: string`, `shortcut?: string`, `category?: string` | Create a reusable quick-reply snippet supporting {{name}}, {{phone}}, and {{stage}} template variables. |
| `whatsapp_list_tags` | *(none)* | List all CRM contact tags. |
| `whatsapp_manage_contact_tags` | `chatId: string`, `tags: array`, `mode?: string` | Add or replace CRM tags on a WhatsApp contact. |
| `whatsapp_list_automations` | *(none)* | List deterministic keyword/event CRM automation rules and their run counts. |
| `whatsapp_toggle_automation` | `id: string`, `enabled: boolean` | Enable or disable a CRM automation rule by id. |
| `whatsapp_audit_key_transparency` | `allowFallback?: boolean` | Audit WhatsApp E2EE Key Transparency log via Cloudflare Plexi (whatsapp.key-transparency.v1). |
| `whatsapp_check_reply_window` | `chatId: string` | Check Meta 24-hour Customer Service Window eligibility for a WhatsApp chat. |
| `whatsapp_get_usage_summary` | `accountId?: string` | Inspect AI token usage and micro-USD cost ledger summary. |
| `whatsapp_query_sql_readonly` | `sql: string`, `maxRows?: number` | Execute a guardrailed, single-statement read-only SELECT query against allowlisted SQLite tables. |
| `whatsapp_funnel_scatter_gather` | `method: string`, `payload?: object`, `queryParams?: object`, `timeoutMs?: number` | Execute concurrent scatter-gather or hedged race dispatch across multiple external APIs/ERPs/CRMs with automatic circuit breaking and telemetry receipt. |
| `whatsapp_get_persona_settings` | *(none)* | Get full AI persona, model, system prompt, rules, voice profiles, typing delays, and autonomy policy settings. |
| `whatsapp_update_persona_settings` | `persona?: object`, `policy?: object` | Update AI persona and autonomy policy settings (name, language, tone, systemPrompt, rules, model, temperature, minConfidence, simulateTypingDelay, minTypingDelayMs, maxTypingDelayMs, voiceName, voiceProfiles, reactions, policy.defaultAction, policy.minConfidence, policy.rules). |
| `whatsapp_design_voice_ai` | `description: string` | Generate an AI voice design plan (voice prompt, style, and parameters) from a natural-language description. |
| `whatsapp_create_designed_voice` | `name: string`, `description: string`, `baseVoice?: string`, `consentAttested: boolean` | Create a stored designed voice via the configured voice synthesizer (#258 slice 9). `consentAttested` must be `true` — the voice is a synthetic design from a written profile, not a clone of a real person without their consent. Returns the durable designed-voice record to persist with the voice profile; designed voices refuse typed on providers without stored-voice support. |
| `whatsapp_clone_voice` | `name: string`, `sourceAudioBase64: string`, `consentAudioBase64: string`, `sampleOwnership: string`, `consentAttested: boolean`, `donorConsentAttested?: boolean`, `retainSamples?: boolean`, `retentionDays?: number`, `donorRetentionConsentAttested?: boolean` | Clone a voice from WAV samples via Google Voices replication (#258 slice 13). Requires the clone consent attestation (own voice, or a donor voice with the donor's consent); the provider verifies the consent recording from the same speaker. Samples are discarded unless `retainSamples` keeps them in the encrypted sample store (#258 slice 14: AES-256-GCM under `WA_VOICE_SAMPLE_KEY`, bounded expiry 1–365 days, donor retention needs `donorRetentionConsentAttested`) so the voice can be re-cloned; the returned record carries hash provenance, the retention state, and the `voice-clone-consent-v1` statement. Cloned voices share the designed-voice lifecycle (revoke/delete destroy retained samples) and their audio is labelled synthetic. |
| `whatsapp_reclone_voice` | `voiceId: string`, `name?: string`, `consentAudioBase64?: string` | Re-clone a cloned voice from its retained encrypted samples (#258 slice 14): consent is re-checked from the durable record, the retention expiry is preserved, and the replaced provider voice is deleted with its outcome reported. |
| `whatsapp_erase_voice_samples` | `voiceId: string` | Destroy a cloned voice's retained encrypted samples without touching the voice (#258 slice 14); re-cloning stops being possible. |
| `whatsapp_list_designed_voices` | — | List stored designed and cloned voices with origin, clone provenance, sample-retention state, lifecycle state, and usage audit (#258 slices 10/13/14). |
| `whatsapp_revoke_designed_voice_consent` | `voiceId: string` | Revoke a designed voice's consent attestation; the voice becomes immediately unspeakable and its profile is disabled (#258 slice 10). |
| `whatsapp_delete_designed_voice` | `voiceId: string`, `erase?: boolean` | Delete a designed voice provider-side (Google) with an honest local tombstone; `erase` removes the local profile once provider deletion is confirmed (#258 slice 10). |
| `whatsapp_rename_designed_voice` | `voiceId: string`, `name: string` | Rename a designed voice profile locally; the provider display name has no update method (#258 slice 10). |
| `whatsapp_connect_whatsapp` | `pairingPhoneNumber?: string`, `refresh?: boolean` | Initiate WhatsApp pairing or reconnection (QR code or phone pairing code). |
| `whatsapp_disconnect_whatsapp` | `clearSession?: boolean` | Disconnect the active WhatsApp session and optionally clear saved auth credentials. |
| `whatsapp_get_runtime_capabilities` | *(none)* | Inspect runtime profile, transport mode, enabled capability matrix, and persisted delivery diagnostics. |
| `whatsapp_get_fast_decision_tasks` | *(none)* | Get Jev fast-decision tasks with lifecycle state, concordance evidence, coverage, latency, cost, breaker state and promotion blockers (#456). |
| `whatsapp_set_fast_decision_state` | `taskId: string`, `state: string`, `confirm: boolean`, `acknowledgeBlockers?: boolean`, `reason?: string` | Promote/demote a Jev fast-decision task (off/observing/deciding); promotion requires explicit confirmation (#456). |
| `whatsapp_simulate_reply` | `text: string`, `senderName?: string` | Simulate how the AI moderator would respond to a test message in dry-run mode without sending or saving to live chats. |
| `whatsapp_list_drafts` | *(none)* | List all pending AI reply drafts waiting for approval or rejection. |
| `whatsapp_reject_draft` | `draftId: string` | Reject a pending AI draft and record moderation feedback for continuous learning. |
| `whatsapp_retry_send_intent` | `intentId: string` | Retry a failed or uncertain outbound WhatsApp send intent. |
| `whatsapp_delete_chat` | `chatId: string` | Delete a chat and its stored records. |
| `whatsapp_clear_chat_messages` | `chatId: string` | Clear all messages inside a specific WhatsApp chat. |
| `whatsapp_get_contact_dossier` | `chatId: string` | Retrieve the structured contact dossier (name, stage, facts, commitments). |
| `whatsapp_update_contact_dossier` | `chatId: string`, `name?: string`, `stage?: string`, `addFact?: string`, `addCommitment?: string` | Update a contact dossier (name, stage, addFact, addCommitment, or replace facts/commitments). |
| `whatsapp_get_predictive_scores` | `limit?: number` | List predictive lead-buy and churn-risk scores across contacts. |
| `whatsapp_recompute_predictive_scores` | `queueDrafts?: boolean` | Recompute predictive lead and churn scores for all contacts and optionally queue drafts. |
| `whatsapp_get_learning_state` | *(none)* | Get continuous learning workbook rules, notebook, compaction status, and recent reflection runs. |
| `whatsapp_add_learning_rule` | `rule: string` | Add a permanent enforced rule to the AI learning workbook. |
| `whatsapp_trigger_reflection` | `chatId?: string` | Trigger offline learning reflection on a specific chatId or sweep all cold threads. |
| `whatsapp_compact_learning` | *(none)* | Compact and distill the continuous learning workbook rules. |
| `whatsapp_get_rsi_status` | `brandId?: string` | Get Recursive Self-Improvement (RSI) generations, recent transitions, and JEPA OPF diagnostics. |
| `whatsapp_rollback_rsi_generation` | `brandId?: string`, `generationId: number` | Roll back an RSI generation by generationId. |
| `whatsapp_search_learning_harness` | `query?: string`, `chatId?: string` | Search or list entries in the dual-memory learning harness store. |
| `whatsapp_list_crm_contacts` | `stage?: string`, `tag?: string`, `search?: string` | List CRM contacts with stage, tags, dossier facts/commitments, and predictive scores. |
| `whatsapp_update_contact_stage` | `chatId: string`, `stage: string` | Update a CRM contact pipeline stage (lead, qualified, proposal, negotiation, won, lost, customer, vip, archived). |
| `whatsapp_create_tag` | `name: string`, `color?: string` | Create a CRM tag (or return existing tag with same name). |
| `whatsapp_delete_tag` | `tagId: string` | Delete a CRM tag by ID. |
| `whatsapp_update_quick_reply` | `id: string`, `shortcut?: string`, `title?: string`, `body?: string`, `category?: string` | Update an existing CRM quick-reply template. |
| `whatsapp_delete_quick_reply` | `id: string` | Delete a CRM quick-reply template by ID. |
| `whatsapp_render_quick_reply` | `id: string`, `chatId?: string`, `variables?: object` | Render a CRM quick-reply template with contact/custom variables without sending it. |
| `whatsapp_create_automation` | `name: string`, `triggerType: string`, `triggerConfig?: object`, `actions: array`, `enabled?: boolean`, `cooldownSeconds?: number` | Create a CRM keyword/event automation rule. |
| `whatsapp_delete_automation` | `id: string` | Delete a CRM automation rule by ID. |
| `whatsapp_list_webhooks` | *(none)* | List configured CRM outbound webhook endpoints and the transport event catalog. |
| `whatsapp_list_webhook_alerts` | *(none)* | List CRM webhook operator alerts (circuit-breaker trips and dead-letters) with active/acknowledged counts. |
| `whatsapp_acknowledge_webhook_alert` | `id: string` | Acknowledge (mute) one unresolved CRM webhook alert; recovery still resolves and re-arms it. |
| `whatsapp_create_webhook` | `url: string`, `events: array` | Register a new CRM outbound webhook endpoint subscribed to catalog events (returns signing secret once on creation). |
| `whatsapp_update_webhook_events` | `id: string`, `events: array` | Replace a webhook endpoint's catalog event subscriptions. |
| `whatsapp_test_webhook` | `id: string`, `event?: string` | Send a test delivery: a catalog sample envelope, or the legacy `webhook.test` probe. |
| `whatsapp_delete_webhook` | `id: string` | Delete a CRM outbound webhook endpoint by ID. |
| `whatsapp_get_webhook_deliveries` | `id: string`, `limit?: number` | Inspect recent delivery logs for a CRM webhook endpoint. |
| `whatsapp_redrive_webhook_delivery` | `deliveryId: string` | Redrive a dead/failed webhook delivery: fresh retry chain under the same delivery id. |
| `whatsapp_resume_webhook` | `id: string` | Resume a circuit-breaker-paused webhook endpoint with a half-open probe delivery. |
| `whatsapp_list_api_keys` | *(none)* | List scoped CRM API keys (metadata and prefixes only; never exposes raw secret hashes). |
| `whatsapp_create_api_key` | `name: string`, `scopes: array` | Create a scoped CRM API key. |
| `whatsapp_delete_api_key` | `id: string` | Revoke and delete a scoped CRM API key by ID. |
| `whatsapp_list_broadcasts` | `limit?: number` | List WhatsApp broadcast campaigns with status and delivery counts. |
| `whatsapp_get_broadcast` | `id: string` | Get details, delivery stats, and recipients for a specific broadcast campaign. |
| `whatsapp_preview_broadcast_audience` | `filter?: object`, `audiencePrompt?: string` | Preview matching recipients for a broadcast audience filter or natural-language audience prompt. |
| `whatsapp_create_broadcast` | `name: string`, `goal: string`, `richContent: object`, `audienceFilter?: object`, `audiencePrompt?: string`, `templateVariableValuesByChatId?: object`, `permissionConfirmed?: boolean` | Create and prepare a WhatsApp broadcast campaign with personalized or rich content. |
| `whatsapp_control_broadcast` | `id: string`, `action: string` | Approve, pause, or cancel a broadcast campaign. |
| `whatsapp_tick_broadcast_followups` | *(none)* | Run a follow-up check tick for active broadcast campaigns. |
| `whatsapp_list_meta_templates` | *(none)* | List synced Meta message templates with normalized lifecycle status, sendability, and last-sync state. |
| `whatsapp_sync_meta_templates` | *(none)* | Sync Meta message templates and their approval lifecycle from the WhatsApp Business Account. |
| `whatsapp_get_sales_config` | `brandId?: string` | Get Sales Agent playbook configuration (enabled, personaStyle, dialect, maxDiscountPct, autoFollowUpHours, followUpTemplate, valueProposition, guaranteeStatement). |
| `whatsapp_update_sales_config` | `brandId?: string`, `enabled?: boolean`, `personaStyle?: string`, `dialect?: string`, `maxDiscountPct?: number`, `requireApprovalAboveCents?: number`, `autoFollowUpHours?: number`, `followUpTemplate?: string`, `valueProposition?: string`, `guaranteeStatement?: string` | Update Sales Agent playbook configuration for a brand. |
| `whatsapp_list_sales_catalog` | `brandId?: string`, `query?: string` | List or search products in the brand sales catalog. |
| `whatsapp_upsert_sales_product` | `brandId?: string`, `sku: string`, `name: string`, `category?: string`, `priceCents: number`, `currency?: string`, `stockCount: number`, `description?: string`, `externalId?: string`, `imageUrls?: string[]`, `presentationText?: string` | Create or update a product in the brand sales catalog. |
| `whatsapp_delete_sales_product` | `brandId?: string`, `sku: string` | Delete a product from the brand sales catalog by SKU. |
| `whatsapp_list_catalog_feed_sources` | `brandId?: string` | List feed configuration summaries without remote URLs. |
| `whatsapp_plan_catalog_feed` | `brandId?: string`, `sourceId: string`, `content?: string` | Record a dry-run import plan without changing the catalog. |
| `whatsapp_apply_catalog_feed` | `brandId?: string`, `sourceId: string`, `content?: string` | Apply the catalog update while holding large price changes for dashboard approval. |
| `whatsapp_catalog_sync_health` | `brandId?: string` | Report sync status and the number of orders awaiting verification. |
| `whatsapp_list_sales_orders` | `brandId?: string`, `parked?: boolean`, `chatId?: string` | List order states without customer details. |
| `whatsapp_store_event_log` | `brandId?: string`, `provider?: string` | Store webhook delivery log: metadata-only summaries, status counts, id-only deliveries awaiting credentials. |
| `whatsapp_order_timeline` | `brandId?: string`, `orderId: string` | Chronological timeline for one store order, without customer details. |
| `whatsapp_get_sales_pipeline` | `brandId?: string` | Get active sales deals and pipeline metrics for a brand. |
| `whatsapp_get_pipeline_intelligence` | `brandId?: string` | Get pipeline intelligence for a brand: per-currency weighted forecast with explicit unknown buckets, suggest-only stage calibration, intentScore calibration, loss analytics by reason/category/stage/currency, at-risk radar with executive alert state, monthly goal progress and the owner next-action inbox. |
| `whatsapp_get_radar_alerts` | `brandId?: string` | Get active executive radar alerts for a brand (at-risk deals routed to the CEO path) with severity, score, risk codes and alert counts, plus the recent alert decision ledger. Metadata only; never customer text. |
| `whatsapp_update_radar_alert_settings` | `brandId?: string`, `enabled?: boolean`, `minSeverityScore?: number`, `cooldownMinutes?: number` | Update executive radar alert settings for a brand: enable or disable CEO alerting for at-risk deals, the minimum radar severity score that alerts (0-30), and the per-deal cooldown in minutes (15-10080). Alerts stay off until enabled. |
| `whatsapp_update_sales_deal` | `brandId?: string`, `chatId: string`, `stage?: string`, `valueCents?: number`, `currency?: string`, `expectedCloseAt?: number`, `probabilityPct?: number`, `recurringValueCents?: number`, `recurringPeriod?: string`, `nextBestAction?: string`, `nextActionDueAt?: number`, `lostReason?: string`, `wonReason?: string` | Owner update of a sales deal forecast fields (value, currency, expected close, probability, recurring, next action), or confirm an outcome: stage lost requires a taxonomy lostReason, stage post_sale records a win, stage discovery reopens a closed deal. |
| `whatsapp_simulate_sales` | `brandId?: string`, `text: string`, `contactId?: string` | Simulate a dry-run Sales Agent turn for a prospect message. |
| `whatsapp_list_brand_sources` | `brandId?: string` | List BrandBrain knowledge sources configured for a brand. |
| `whatsapp_add_brand_source` | `brandId?: string`, `title: string`, `content: string`, `type?: string`, `authority?: string`, `locale?: string` | Ingest a knowledge source (text, faq, csv) into BrandBrain. |
| `whatsapp_delete_brand_source` | `brandId?: string`, `sourceId: string` | Retire/delete a BrandBrain knowledge source by ID. |
| `whatsapp_retrieve_brand_knowledge` | `brandId?: string`, `question: string`, `limit?: number` | Query BrandBrain knowledge base for grounded evidence answering a question. |
| `whatsapp_list_brand_conflicts` | `brandId?: string` | List detected knowledge conflicts in BrandBrain. |
| `whatsapp_list_agent_tools` | `brandId?: string` | List registered BrandBrain / Harness tools available to the internal autonomous agent. |
| `whatsapp_connect_google_sheets` | `brandId?: string`, `sheetId: string`, `gid?: string` | Connect a Google Sheet inventory source to BrandBrain for a brand. |
| `whatsapp_run_agent_plan` | `brandId?: string`, `contactId: string`, `goal: string`, `context?: object` | Run the bounded autonomous agent planner for a customer contact goal. |
| `whatsapp_get_brand_quality` | `brandId?: string` | Get BrandBrain quality evaluation summary and metrics. |
| `whatsapp_context_find` | `query: string`, `chatId?: string`, `brandId?: string`, `domains?: array`, `level?: number`, `limit?: number`, `eventsTimeDecayProtection?: boolean` | Search tiered WhatsApp context (memories, folds, experiences) with category-aware time-decay and hotness scoring. |
| `whatsapp_context_inspect` | `uri: string`, `level?: number` | Load L0 abstract, L1 overview, or L2 full detail for a ctx:// virtual context URI. |
| `whatsapp_plan_retrieval` | `messageText: string`, `hasQuotedReply?: boolean` | Run the zero-LLM Turn Intent & Retrieval Planner on a WhatsApp message to inspect whether retrieval triggers and which typed queries are planned. |
| `whatsapp_experience_recall` | `query: string`, `intent?: string`, `brandId?: string`, `limit?: number` | Recall proven past Agent Evolution cases/experiences weighted by empirical outcome success rate. |
| `whatsapp_experience_stats` | `experienceUri: string`, `brandId?: string`, `limit?: number` | Get linked trajectories and 5-outcome distribution (success/partial/failed/escalated/corrected) for an experience URI. |
| `whatsapp_memory_history` | `scopeId: string`, `scope?: string`, `memoryId?: string`, `brandId?: string`, `limit?: number` | Read immutable provenance audit history (ADD/UPDATE/DELETE) for enterprise memories in a scope. |
| `whatsapp_memory_search_federated` | `query: string`, `targets: array`, `brandId?: string`, `limit?: number` | Federated multi-scope hybrid retrieval with salience decay across contact, chat, agent, and brand scopes. |
| `whatsapp_memory_smart_search` | `query: string`, `chatId?: string`, `brandId?: string`, `domains?: array`, `level?: number`, `limit?: number`, `diversityMMR?: boolean` | Bilingual query expansion + Reciprocal Rank Fusion (RRF) + MMR diversity search across tiered memories, folds, and experiences. |
| `whatsapp_memory_consolidate` | `brandId?: string`, `dedupThreshold?: number`, `maxAgeDays?: number` | Consolidate ExperienceLedger: deduplicate near-identical cases, flag stale entries, and detect semantic contradictions. |
| `whatsapp_task_switch` | `action: string`, `brandId?: string`, `taskId?: string`, `fromTaskId?: string`, `toTaskId?: string`, `title?: string`, `description?: string`, `chatId?: string`, `assigneeId?: string`, `assigneeName?: string`, `priority?: string`, `summary?: string`, `nextStep?: string`, `contextUris?: array` | Claim tasks, pause with context checkpoint and switch to another task, resume, or view ready queue. |
| `whatsapp_chat_initiate` | `chatId: string`, `recipientName?: string`, `purpose: string`, `goal: string`, `initialMessage: string`, `linkedTaskId?: string`, `brandId?: string` | Proactively open a WhatsApp conversation with a contact or team member with anti-spam cooldown and goal tracking. |
| `whatsapp_team_consensus` | `action: string`, `topic?: string`, `options?: array`, `eligibleVoters?: array`, `quorumRatio?: number`, `deadlineAt?: number`, `proposalId?: string`, `voterChatId?: string`, `optionKey?: string`, `reason?: string`, `requiredCapabilities?: array` | Manage team consensus proposals (with optional deadline escalation and named dissent), cast weighted votes, read proposal status, sweep deadlines, recommend assignees, or detect circular deadlocks. Vote reasons and brief text are never returned. |
| `whatsapp_get_ceo_settings` | *(none)* | Get CEO Executive Autopilot settings, active follow-up threads, team roster, and conflicts. |
| `whatsapp_update_ceo_settings` | `settings: object` | Update CEO Executive Autopilot settings (ceoPhone, executionMode, autoFollowUpEnabled, quietStartHour, quietEndHour, nudgeIntervalsMinutes, digestTimes). |
| `whatsapp_get_workspace_stats` | *(none)* | Get workspace database storage statistics, connection state, and transport mode. |
| `whatsapp_clean_workspace` | *(none)* | Clean temporary workspace caches and vacuum the SQLite database. |
| `whatsapp_reset_workspace` | `target: string`, `confirm: boolean` | Reset a specific workspace data scope (cache, drafts, learning, memories, chats, session, or all). Requires confirm: true. |
| `whatsapp_list_funnel_methods` | *(none)* | List registered Fable Funnel scatter-gather methods and stats. |
| `whatsapp_reset_funnel_circuit_breaker` | `targetId: string` | Reset a tripped circuit breaker for a Fable Funnel target. |
| `whatsapp_list_external_mcp` | *(none)* | List connected external MCP servers and their available tools. |
| `whatsapp_call_external_mcp_tool` | `namespacedName: string`, `args?: object` | Invoke a tool on a connected external MCP server by namespacedName. |
| `whatsapp_get_ai_traffic` | `limit?: number` | Inspect AI traffic radar telemetry and recent detections. |

Graph history recorded before the version-history migration cannot be reconstructed reliably. The migration establishes a baseline at upgrade time; knowledge-cutoff queries before that baseline omit those legacy rows. The HTTP memory-graph endpoint also accepts the optional `asOf` and `knownAt` cutoffs. The legacy PostgreSQL importer does not yet support these durable graph tables and refuses databases containing them rather than silently dropping history.

#### Catalog feed and store orders

Feed plans are reviewable before applying, and a held price change requires the confirmation ID for that exact price change. A missing or incomplete feed cannot retire listings implicitly. Store events retain submitted phone numbers as candidates; an owner must verify and assign a direct recipient before the agent can report order status in a conversation. Catalog picture delivery uses checked bytes on Baileys; Meta Cloud catalog pictures are not enabled.

## Transport event catalog (webhooks + SSE)

Outbound webhooks subscribe to the typed event catalog in `src/domain/event-catalog.ts` — the single source of truth for endpoint validation, the CRM hub picker, and the MCP webhook tools. Every catalog emission is fanned out once: to subscribed webhook endpoints through the durable outbox (retry ladder, circuit-breaker, redrive), to SSE subscribers under the same dotted event name, and to the delivery log. Internal cockpit SSE events (`draft_updated`, `agent_thought`, …) stay internal and are never sent to webhook endpoints.

Each delivery body is `{ event, timestamp, version: 1, occurredAt, source, data }` (HMAC-SHA256 signed as before); `data` carries the versioned envelope `{ event, version, occurredAt, source, chatId?, ...fields, data: { ...fields } }`, so existing consumers reading `data.<field>` keep working unchanged. Payloads carry ids and states only — never tokens, raw provider bodies, or pairing credentials (a QR update signals that a fresh QR is ready, never the QR itself).

| Event                            | Sources                  | Payload fields                                                                                                                                               |
|----------------------------------|--------------------------|--------------------------------------------------------------------------------------------------------------------------------------------------------------|
| `message.received`               | Baileys, Meta Cloud      | `chatId`, `messageId`, `text?`, `messageType`, `timestamp`                                                                                                   |
| `message.sent`                   | CRM, Baileys, Meta Cloud | `chatId`, `text?`, `status?`, `messageId?`                                                                                                                   |
| `contact.created`                | Baileys, Meta Cloud, CRM | `chatId`                                                                                                                                                     |
| `contact.stage_changed`          | CRM                      | `chatId`, `stage?`                                                                                                                                           |
| `contact.tagged`                 | CRM                      | `chatId`, `tag?`, `tags?`                                                                                                                                    |
| `automation.triggered`           | CRM                      | `chatId`, `ruleId?`, `ruleName?`, `selectionId?`                                                                                                             |
| `conversation.status_changed`    | CRM                      | `chatId`, `status?`                                                                                                                                          |
| `conversation.assigned`          | CRM                      | `chatId`, `assignee?`                                                                                                                                        |
| `conversation.reopened`          | CRM                      | `chatId`, `status?`, `messageId?`                                                                                                                            |
| `connection.state_changed`       | Baileys                  | `state` (`open`/`connecting`/`close`), `rawState?`, `reason?`                                                                                                |
| `connection.qr_updated`          | Baileys                  | `pairing` (`qr`/`pairing_code`), `state?`                                                                                                                    |
| `message.receipt_updated`        | Baileys                  | `chatId`, `messageId`, `receipt` (`delivered`/`read`/`played`)                                                                                               |
| `message.status_changed`         | Meta Cloud, Baileys      | `chatId`, `messageId`, `status` (`sent`/`delivered`/`read`/`failed`), `error?` (classified)                                                                  |
| `template.status_changed`        | Meta Cloud               | `templateName`, `languageCode`, `change` (`status`/`quality`), `providerStatus?`, `status?`, `qualityScore?`, `previousQualityScore?`, `providerTemplateId?` |
| `interactive.prompt_sent`        | Meta Cloud, Baileys      | `chatId`, `promptIntentId`, `promptMessageId?`, `deliveryMode` (`native`/`numbered`), `promptKind`, `choiceCount?`, `state?`                                 |
| `interactive.selection_matched`  | Meta Cloud               | `chatId`, `messageId?`, `selectedId`, `selectedTitle?`, `tapKind?`, `promptMessageId?`, `promptIntentId?`                                                    |
| `interactive.selection_rejected` | Meta Cloud               | `chatId`, `messageId?`, `selectedId`, `status` (`unknown_selection`/`stale_prompt`/`expired_prompt`/`no_prompt`), `promptMessageId?`, `promptIntentId?`      |
| `presence.updated`               | Baileys                  | `chatId`, `presence`, `lastSeenAt?` (emitter lands with #508/#496)                                                                                           |
| `call.received`                  | Baileys                  | `chatId`, `callId`, `isVideo?`, `status?` (emitter lands with #500)                                                                                          |

Manage endpoints in the CRM hub (Integrations tab), via `POST/PATCH /api/crm/webhooks`, or with the `whatsapp_*_webhook*` MCP tools. `POST /api/crm/webhooks/:id/test` with `{ "event": "<catalog name>" }` sends a catalog sample in the real envelope shape; with no body it keeps the legacy `webhook.test` probe. Message edit/delete events are tracked separately in #495; Kafka/RabbitMQ/SQS/NATS/Pusher sinks are deliberately out of scope — webhook + SSE covers the integrator need without the ops burden.

## Meta template lifecycle

Meta Cloud template broadcasts are gated on Meta's approval lifecycle. Sync the WhatsApp Business Account's templates with `bun run cli templates sync`, `POST /api/broadcasts/templates/sync`, or the `whatsapp_sync_meta_templates` MCP tool; `GET /api/broadcasts/templates` and `whatsapp_list_meta_templates` report each template's normalized status (`approved`, `pending`, `rejected`, `paused`, `disabled`, `unknown`), sendability, and last-sync state, and `doctor` warns when the sync is missing, stale, or holding non-sendable templates. Provider statuses are normalized (`PENDING_REVIEW`/`IN_APPEAL` → `pending`, `LIMIT_EXCEEDED` → `paused`, unrecognized → `unknown`), `message_template_status_update` and quality webhooks update the stored status between syncs, and a complete sync marks templates Meta stopped returning as missing. Campaign creation and dispatch fail fast — pausing mid-campaign with recipients intact — when the synced status is not `approved`; templates with no sync record at all keep the pre-sync behavior until the first successful sync.

Template body variables bind positionally (`templateVariables`, entry *i* binds `{{i+1}}`) from contact fields (`name`, `first_name`, `phone`, `stage`, `chat_id`) and explicit values, with precedence per-recipient (`templateVariableValuesByChatId`) over campaign (`templateVariableValues`) over contact field; empty values count as absent and fall through the chain. Variable counts are validated against the campaign's `templateBody` and the synced template body, header media/text variables (`templateHeaderMediaUrl`, `templateHeaderVariable`) and URL-button parameters (a `{{name}}` placeholder in `urlOrPayload` binds per recipient) are preflighted against the synced components, and explicit values no binding references are rejected at campaign creation. A recipient whose variables cannot be bound fails preflight with the variable named and receives nothing, while other recipients proceed.

## Command-line interface

```bash
# Install preflight plus live readiness (model credentials, WhatsApp session or Meta config).
# Exits 1 when any check fails. `--preflight` checks only the install; `--strict` also fails on warnings.
bun run cli doctor

# Simulate inbound message processing and print reasoning traces
bun run cli simulate "Can I get pricing for the enterprise tier?"

# Pair a WhatsApp companion client via QR code or phone pairing code
bun run cli pair

# Show the schema version of each SQLite data file (read-only, for support)
bun run cli db status

# Show or refresh synced Meta template approval statuses (Meta Cloud transport)
bun run cli templates list
bun run cli templates sync

# Run PostgreSQL schema migrations
bun run db:postgres --schema

# Import existing SQLite chat records into PostgreSQL offline
bun run db:postgres --import --apply --data-dir ./data --legacy-brand <brand-id>

# Execute polyglot dependency vulnerability audit
bun run security:audit
```

## Architecture

```
whatsapp-agent/
├── src/
│   ├── index.ts                 # Server setup, Hono routes, SSE streaming, turn loop
│   ├── cli.ts                   # CLI entry point (doctor, simulate, pair)
│   ├── agent/                   # Autonomous workflows, CRM/context harness, and team coordinator
│   ├── ai/                      # Model routing, reflection, audio transcription, and voice synthesis
│   ├── crm/                     # Contacts, tags, quick replies, automations, webhooks, scoped API keys
│   ├── domain/                  # SQLite WAL stores, context folding/tiering, enterprise memory
│   ├── founder/                 # Founder economics lab and unit-economics models
│   ├── funnel/                  # Scatter-gather external API fan-out and circuit breakers
│   ├── identity/                # Reversible contact identity and phone/LID directory
│   ├── mcp/                     # MCP server, tool registry, domain tool modules, and stdio runner
│   ├── persistence/             # PostgreSQL schema migrations and learning store
│   ├── sales/                   # Sales agent playbook, catalog, pipeline, and predictive scoring
│   ├── security/                # Credential scrubber, key transparency audit, privacy logging
│   └── server/                  # Hono REST endpoints, owner session auth, and SSE broadcaster
├── docs/                        # Architecture guides (docs/ARCHITECTURE.md) and QA audits
├── changelog-site/              # Static product updates center (Vite, React 19)
├── ui/                          # Web cockpit (Vite, React 19, Tailwind CSS, Astryx)
│   └── src/
│       ├── components/            # ChatThread, ModeratorDrawer, BrandBrain, etc.
│       └── i18n.tsx               # Bilingual layout (Arabic RTL and English LTR)
├── workers/                     # Bounded microservices
│   └── media-python/            # Document extraction worker (CSV, Excel, PDF)
└── tests/                       # Automated test suites
```

## Verification and testing

Run verification before opening a pull request:

```bash
bun run lint:ts                  # Type-aware oxlint across backend, UI, scripts, and tests
bun run lint:python              # Ruff / mypy checks on Python workers and QA scripts
bun run typecheck                # Backend and UI TypeScript type checking
bun test                         # Backend test suite
(cd ui && bun test:ui)           # UI SSR component and bundle budget tests
(cd ui && bun run build)         # Frontend production bundle
bun run security:audit           # Polyglot dependency vulnerability audit
```

## Contributing and release workflow

Create a branch for each independently reviewable change. Run the verification commands above, open a pull request, and resolve required checks and review threads before merging. For dependent changes, merge the prerequisite pull request first and update the next branch against the merged commit.

Keep `.env` files, runtime databases, WhatsApp session credentials, local agent state, and private working documents out of Git. Use `.git/info/exclude` for machine-specific files that should not affect other contributors. The tracked `.env.example` files are configuration templates, not credential stores.

Release Please prepares version and changelog changes from merged commits. Merge its release pull request only after verification; the release workflow publishes the corresponding tag and container image. See [GitHub releases](https://github.com/imMamdouhaboammar/whatsapp-agent/releases) for published versions.

## Self-hosting with Docker & Redis

`docker-compose.yml` provisions `whatsapp-agent` alongside a bounded `redis:7-alpine` service (`128 MB`, `allkeys-lru`, AOF persistence) with `REDIS_URL=redis://redis:6379`:

```bash
cp .env.example .env
# Set AGENT_DASHBOARD_TOKEN (min 24 chars) and Vertex AI credentials in .env
docker compose up -d --build
```

How Redis supports Agentic Memory:

- **L2 Distributed Semantic Cache**: `EnterpriseMemoryStore` uses Bun's native `RedisClient` (`src/domain/redis-cache.ts`) as a persistent L2 cache for AUDN consolidation decisions (`ADD`/`UPDATE`/`DELETE`/`NOOP`), surviving container restarts and avoiding redundant LLM calls.
- **Graceful Fallback**: When `REDIS_URL` is unset (such as local `bun run dev`) or Redis is unreachable, the agent falls back to its in-memory `O(1)` LRU `SemanticMemoryCache` with exponential backoff and jitter.

## Migration and enterprise storage

The repository has an offline import path to Supabase PostgreSQL, but the current chat, draft and capability runtime writers still use SQLite WAL. Only learning memory switches to PostgreSQL when configured; completing the runtime cutover requires further implementation and verification:

- Run schema migrations: `bun run db:postgres --schema`
- Perform offline migration from SQLite: `bun run db:postgres --import --apply --data-dir ./data --legacy-brand <brand-id>`
- See [PostgreSQL migration guide](docs/POSTGRES_MIGRATION.md) for details on IPv4 pooler setup, schema namespaces, and rollback steps.

## License

Source code authored in this repository is licensed under the [Mozilla Public License 2.0](LICENSE) (`MPL-2.0`).

- Free to run, modify, and self-host for commercial and private use.
- Modifications to MPL-covered files must be made available under the same license when distributed.
- Separately developed extensions, plugins, and custom skills may maintain their own licensing terms.
- See [Licensing and Extensions](docs/LICENSING.md) for details. WhatsApp and Meta trademarks belong to their respective owners.

### Customer-facing BrandBrain knowledge

Customer turns do not share BrandBrain documents by default. To opt in, use the owner-authenticated `PUT /api/persona` endpoint with `persona.consultBeforeReply: true`, `persona.knowledgeMode: "search"` (matching excerpts) or `"direct_read"` (a bounded read), and `persona.customerKnowledgeSources` containing up to 32 `{"sourceId":"…","versionId":"…"}` pairs returned by ingestion. Only explicitly selected current official versions of the same brand are available. Editing or retiring a source stops the old approval from applying. Disable the consult or clear the selections to stop sharing. This is separate from catalog pricing and never authorizes a discount, commercial promise or send. Direct-read does not expose a document-reading MCP tool.
