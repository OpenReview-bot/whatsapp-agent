<h1 align="center">Fable Agentic WhatsApp</h1>

<div align="center">

<img src="docs/assets/fable-readme-hero.png" width="100%" alt="Fable: AI for WhatsApp. Hosted by you. Original brand illustration.">

**An open-source AI agent for WhatsApp customer conversations, sales, support, and team follow-up.**

Host it on your own infrastructure. Bring your own AI model. Decide what the assistant can handle and when it needs you.

[![Release](https://img.shields.io/github/v/release/imMamdouhaboammar/whatsapp-agent?color=047857)](https://github.com/imMamdouhaboammar/whatsapp-agent/releases)
[![License](https://img.shields.io/badge/license-MPL--2.0-047857)](LICENSE)
[![Runtime](https://img.shields.io/badge/runtime-Bun-18181B)](https://bun.sh)

[![Open in GitHub Codespaces](https://github.com/codespaces/badge.svg)](https://codespaces.new/imMamdouhaboammar/whatsapp-agent?quickstart=1)
[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/imMamdouhaboammar/whatsapp-agent)
[![Deploy to Koyeb](https://www.koyeb.com/static/images/deploy/button.svg)](https://app.koyeb.com/deploy?type=git&repository=https%3A%2F%2Fgithub.com%2FimMamdouhaboammar%2Fwhatsapp-agent&name=fable-whatsapp-agent&builder=dockerfile&ports=3000;http;/&env=HOST%3D0.0.0.0&env=PORT%3D3000&env=DATA_DIR%3D%2Fapp%2Fdata&env=WHATSAPP_TRANSPORT%3Dbaileys&env=LLM_PROVIDER%3Dgemini&env=GEMINI_PROVIDER%3Dapi_key&env=AGENT_TRUSTED_PROXY%3Dtrue)
[![Deploy on Coolify](https://img.shields.io/badge/Coolify-Docker_Compose-6B21A8?style=for-the-badge&logo=coolify&logoColor=white)](DEPLOYMENT.md#deploy-on-coolify)
[![Deploy on Dokploy](https://img.shields.io/badge/Dokploy-Blueprint-0EA5E9?style=for-the-badge&logo=docker&logoColor=white)](DEPLOYMENT.md#deploy-on-dokploy)
[![Live Docs / Site](https://img.shields.io/badge/Live_Docs-GitHub_Pages-047857?style=for-the-badge&logo=githubpages&logoColor=white)](https://immamdouhaboammar.github.io/whatsapp-agent)

[![DeepWiki](https://img.shields.io/badge/DeepWiki-Architecture-111827?style=for-the-badge&logo=bookstack&logoColor=white)](https://deepwiki.com/imMamdouhaboammar/whatsapp-agent)
[![GitDiagram](https://img.shields.io/badge/GitDiagram-Code_Map-1D4ED8?style=for-the-badge&logo=diagram&logoColor=white)](https://gitdiagram.com/immamdouhaboammar/whatsapp-agent)
[![GitMCP](https://img.shields.io/badge/GitMCP-Connect_Agent-047857?style=for-the-badge&logo=modelcontextprotocol&logoColor=white)](https://gitmcp.io/imMamdouhaboammar/whatsapp-agent)
[![Gitingest](https://img.shields.io/badge/Gitingest-LLM_Digest-7C3AED?style=for-the-badge&logo=markdown&logoColor=white)](https://gitingest.com/imMamdouhaboammar/whatsapp-agent)
[![uithub JSON 50k](https://img.shields.io/badge/uithub-JSON_50k-0F766E?style=for-the-badge&logo=json&logoColor=white)](https://uithub.com/imMamdouhaboammar/whatsapp-agent?accept=application%2Fjson&maxTokens=50000)
[![Add Docs MCP to Cursor](https://img.shields.io/badge/Cursor-Add_Docs_MCP-000000?style=for-the-badge&logo=cursor&logoColor=white)](cursor://anysphere.cursor-deeplink/mcp/install?name=whatsapp-agent-docs&config=eyJ1cmwiOiJodHRwczovL2dpdG1jcC5pby9pbU1hbWRvdWhhYm9hbW1hci93aGF0c2FwcC1hZ2VudCJ9)

**[Quick start](#quick-start) · [Capabilities](#core-capabilities) · [MCP](#mcp-server-integration) · [Architecture](#architecture) · [Documentation](#documentation)**

</div>

---

## Built around your business

<table>
<tr>
<td width="33%" valign="top">

### Your infrastructure

Run Fable on your machine or server. Keep the application and its operational data under your control.

</td>
<td width="33%" valign="top">

### Your AI provider

Use Gemini, Claude or an OpenAI-compatible endpoint. Choose the model that meets your needs.

</td>
<td width="33%" valign="top">

### Your level of autonomy

Let the assistant respond, prepare a draft for you, or leave the conversation in human hands.

</td>
</tr>
</table>

The [MPL-2.0 core](LICENSE) is free to run and modify. No Fable subscription is required for the open-source application; hosting, AI usage, official WhatsApp API fees where applicable, and optional services are separate.

> **Before connecting a real business number:** Fable is actively developed. Use a dedicated permitted test number first. Read the [implementation status](docs/IMPLEMENTATION_STATUS.md) and validate your chosen transport, provider, and business workflows.

## Core capabilities

<table>
<tr>
<td width="50%" valign="top">

### Conversations with context

- AI-powered inbox, message burst merging, and natural multi-bubble replies
- Conversation history, contact memory and background learning
- Versioned business knowledge, FAQs and approved source retrieval

</td>
<td width="50%" valign="top">

### Sales & CRM

- Contact tags, pipeline stages, quick replies and automations
- Catalog-grounded answers, buying signals and follow-up suggestions
- Commercial claim checks and review of unsupported offers

</td>
</tr>
<tr>
<td valign="top">

### Voice & media

- Inbound voice-note transcription and WhatsApp voice replies
- Configurable voice profiles
- Bounded document extraction on supported hosts

</td>
<td valign="top">

### Team follow-up

- Roster, delegated tasks, reminders, and commitments
- Follow-up and approval workflows with the owner
- Staff communications separated from customer sales flows

</td>
</tr>
<tr>
<td valign="top">

### Customer engagement

- Templates, eligible broadcasts, opt-outs and scheduled follow-ups
- Delivery visibility and configurable outbound controls
- Some proactive flows require additional eligibility providers

</td>
<td valign="top">

### Developer integrations

- MCP tools, scoped REST APIs, signed webhooks, configurable Chatwoot bridge
- Runtime attach with scoped permissions
- Fable Patch configuration preview, activation and rollback

</td>
</tr>
</table>

**Arabic and English from the start.** The cockpit supports RTL/LTR, Egyptian, Gulf, Levantine and MSA persona styles, as well as configurable voice-note workflows.

## One assistant, three ways to work

<table>
<tr>
<td width="33%" valign="top">

### Autopilot

**Let the assistant respond.**

Eligible replies can be sent automatically within configured permissions and delivery controls.

</td>
<td width="33%" valign="top">

### Copilot

**Review before sending.**

Fable prepares a draft. You can edit, approve or reject it.

</td>
<td width="33%" valign="top">

### Human

**Take the conversation yourself.**

The operator handles messages manually; automatic AI replies stay off for that chat.

</td>
</tr>
</table>

The mode is configurable per conversation. New chats currently default to Autopilot, so evaluate the assistant on a dedicated test number before linking customer traffic. See [onboarding](docs/ONBOARDING.md) and [assistant disclosure](docs/DISCLOSURE.md).

## Architecture

A customer can send a question, then a voice note, then a follow-up. Fable can combine them into one turn, consult the selected business knowledge and memory, and apply the chosen reply policy.

```mermaid
flowchart LR
    WA["WhatsApp"] --> IN["Inbound queue"]
    IN --> AI["AI decision"]
    KNOW["Business knowledge"] --> AI
    MEM["Conversation memory"] --> AI
    AI --> CTRL{"Reply policy"}
    CTRL -->|Autopilot| DEL["Send ledger"]
    CTRL -->|Copilot| REVIEW["Owner review"]
    REVIEW -->|Approved| DEL
    CTRL -->|Human| MANUAL["Manual handling"]
    MANUAL -->|Operator sends| DEL
    DEL --> WA

    classDef focal fill:#047857,stroke:#047857,color:#FFFFFF
    classDef support fill:#ECFDF5,stroke:#A7F3D0,color:#064E3B
    classDef policy fill:#F7F7F5,stroke:#E4E4E0,color:#18181B
    class WA,AI,DEL focal
    class KNOW,MEM,IN support
    class REVIEW,MANUAL,CTRL policy
```

<details>
<summary><b>Technical stack and runtime components</b></summary>

| Layer | Technology |
| --- | --- |
| Runtime & API | Bun, TypeScript, Hono |
| WhatsApp transport | Baileys WebSocket companion, or Meta Cloud API |
| AI | Gemini, Anthropic and OpenAI-compatible provider adapters |
| Cockpit | React 19, Vite, Tailwind CSS, Arabic/English RTL/LTR, Server-Sent Events |
| State | SQLite WAL for the operational runtime; optional PostgreSQL learning memory and offline migration tooling |
| Media & cache | Optional Redis, bounded Python document worker, FFmpeg/Opus |
| Integration | MCP, REST APIs, signed webhooks and scoped runtime attach |

Read [Architecture](docs/ARCHITECTURE.md) for the complete topology, [implementation status](docs/IMPLEMENTATION_STATUS.md) for verified boundaries, and [persistence ownership](docs/persistence-ownership.md) for authoritative state.

</details>

## Quick start

**Before starting:** you need [Bun](https://bun.sh) 1.4.4 or later, writable local storage, an AI model credential and a dedicated WhatsApp test number. Voice features may need FFmpeg; document extraction has an optional Python worker.

### Try the demo first (no WhatsApp, no API key)

```bash
bun run demo
```

This boots the real cockpit on a simulator transport with a seeded synthetic workspace (Arabic and English chats, pending drafts, a small catalog) and prints a loopback URL. It needs no WhatsApp pairing and no model credential, and nothing can be sent: the demo refuses to start on a non-loopback host, with real credentials in the environment, or against a real data directory, and its data lives in a throwaway directory deleted on exit. Pass `--empty` to skip the seed world, `--keep` to keep the demo data directory for inspection, or set `DEMO_PORT` to choose the port. The cockpit shows a persistent **DEMO** badge while it runs.

### 1. Install

```bash
git clone https://github.com/imMamdouhaboammar/whatsapp-agent.git
cd whatsapp-agent
bun install --frozen-lockfile
(cd ui && bun install --frozen-lockfile)
bun run build
cp .env.example .env
```

### 2. Configure

For a local Gemini API-key setup, edit `.env` and replace the placeholders:

```dotenv
HOST=127.0.0.1
PORT=3000
WHATSAPP_TRANSPORT=baileys
LLM_PROVIDER=gemini
GEMINI_PROVIDER=api_key
GEMINI_API_KEY=<your-key>
GEMINI_MODEL=<model-available-to-your-account>
AGENT_DASHBOARD_TOKEN=<random-secret-at-least-24-characters>
```

Generate the owner token with `openssl rand -hex 32`. See [provider configuration](#configuration) for Claude, OpenAI-compatible endpoints, or Vertex AI.

### 3. Start and pair

```bash
bun run cli doctor --preflight
bun run start
```

Open **[localhost:3000](http://localhost:3000)**, sign in, configure the assistant, then pair your test number using the dashboard. Do not run two sockets against the same session directory.

<details>
<summary><b>Test without sending a WhatsApp message</b></summary>

```bash
bun run cli simulate "السلام عليكم، المنتج متوفر وبكام؟"
```

The simulator calls the configured model and may record local test data; it does not send the WhatsApp reply. Run `bun run cli doctor` after startup to inspect runtime state. A passing diagnostic check is not proof of live delivery.

Use `bun run dev` for hot reloading. If you use `bun run cli pair` for offline pairing, stop the running owner process first.

</details>

[Full onboarding guide](docs/ONBOARDING.md) · [Need-to-path table](docs/NEED_TO_PATH.md) · [Troubleshooting and deployment drills](docs/runbooks/install-upgrade-rollback-drills.md)

## Self-hosting with Docker & Redis

Prefer containers? The included Compose configuration runs Fable and Redis with persistent application state.

```bash
git clone https://github.com/imMamdouhaboammar/whatsapp-agent.git
cd whatsapp-agent
cp .env.example .env
# Set GEMINI_API_KEY and AGENT_DASHBOARD_TOKEN in .env
docker compose up -d --build
```

The stock Docker image uses Gemini API-key credentials and does not include `gcloud` or FFmpeg. Compose publishes port `3000`; restrict access with a private bind or firewall and an HTTPS reverse proxy. Protect the persistent volume: it contains sensitive session and business state.

[Container deployment guide](DEPLOYMENT.md) · [Storage and backup/restore](docs/persistence-ownership.md)

## Choose your WhatsApp connection

| | **Baileys (default)** | **Meta Cloud API** |
| --- | --- | --- |
| Sign in | Linked Devices, QR or phone pairing | Meta app, business account and access token, or the cockpit's Embedded Signup popup (off by default) |
| Browser | Not required | Not required |
| API billing | No Meta Cloud API account or API billing required | Applicable Meta pricing and template policies |
| Important | Unofficial; WhatsApp can restrict or disconnect accounts | Official transport; verify account permissions and live delivery |

Baileys is independent of WhatsApp and must be used with permission and within applicable terms. For Meta, follow the [official-channel activation guide](docs/B2_RUNTIME_ACTIVATION.md) and [webhook configuration](docs/meta-cloud-webhook-routes.md).

## Configuration

Choose the provider with `LLM_PROVIDER`.

| Provider | Configuration |
| --- | --- |
| Gemini | `GEMINI_PROVIDER=api_key` + `GEMINI_API_KEY`, or Vertex AI with your Google Cloud project |
| Claude | `ANTHROPIC_API_KEY` + `ANTHROPIC_MODEL` |
| OpenAI-compatible | `OPENAI_COMPATIBLE_BASE_URL` + `OPENAI_COMPATIBLE_MODEL` + API key where required |

Model fallback is provider-specific and fails closed on authentication errors. Transcription requires an audio-capable Gemini configuration; TTS uses a separate provider. Check your instance's capability status: provider features are not interchangeable.

[Environment template](.env.example) · [Endpoints, authentication and variables](docs/ENDPOINTS_AND_ENVIRONMENT.md)

## MCP server integration

<div align="center">

**263 tools in the full runtime profile**  
Chat, memory, CRM, sales, approved actions, knowledge, scheduling, and team workflows

</div>

Connect the stdio server to an MCP client:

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

The full profile supports a registry exposing 263 tools; available tools depend on mode, transport, and configured services. A standalone runner can serve a smaller named bundle with `MCP_TOOL_PROFILE` (`core`, `support`, `sales`, `readonly`); Integrations → MCP shows each bundle's size. The standalone runner defaults to read-only in owner mode. The scoped runtime-attach gateway uses explicit credentials and certificate pinning; writes and draft approval require owner opt-in.

[Complete MCP catalog](docs/MCP_SYSTEM.md) · [Verified contract inventory](docs/architecture/mcp-contract-inventory.md) · [Runtime attach](docs/ENDPOINTS_AND_ENVIRONMENT.md#runtime-attach)

## Security & pilot readiness

Fable provides owner authentication, delivery tracking and rate controls, scoped tool permissions, commercial claim checks, credential screening, redacted diagnostics and contact data management. Self-hosting does not make cloud AI local: configured providers may receive conversation excerpts, media, and business data.

**What needs your verification:** real WhatsApp delivery and receipt reconciliation, model accuracy with your business data, consent and privacy requirements, configured external connectors, and recovery. Full PostgreSQL runtime cutover is not implemented; application state remains SQLite-backed.

[Security policy](SECURITY.md) · [Implementation status](docs/IMPLEMENTATION_STATUS.md) · [Launch readiness](docs/MVP_LAUNCH_READINESS.md) · [Outbound budget](docs/outbound-budget.md)

## Documentation

| I want to... | Where to go |
| --- | --- |
| Install and pair | [Onboarding](docs/ONBOARDING.md) |
| Find the right guide for a task, and the evidence behind it | [Need-to-path table](docs/NEED_TO_PATH.md) |
| Deploy and operate | [Deployment](DEPLOYMENT.md), [Runbooks](docs/runbooks/) |
| Understand implementation | [Architecture](docs/ARCHITECTURE.md), [Implementation status](docs/IMPLEMENTATION_STATUS.md) |
| Build integrations | [API and environment](docs/ENDPOINTS_AND_ENVIRONMENT.md), [MCP contracts](docs/MCP_SYSTEM.md) |
| Configure data and recover | [Persistence ownership](docs/persistence-ownership.md), [PostgreSQL migration](docs/POSTGRES_MIGRATION.md) |
| See what changed recently | [Operator and connection updates](docs/features/2026-12-operator-and-connection-updates.md), [Copilot upgrades](docs/features/2026-12-copilot-upgrades.md) |
| Follow development | [Changelog](CHANGELOG.md), [Releases](https://github.com/imMamdouhaboammar/whatsapp-agent/releases), [Issues](https://github.com/imMamdouhaboammar/whatsapp-agent/issues) |

<details>
<summary><b>Contributing, verification and release workflow</b></summary>

Contributors use Bun and committed lockfiles; install the required Node.js runtime for UI tests (see [package engines](package.json)). Read [AGENTS.md](AGENTS.md), work on a focused branch and run relevant checks:

```bash
bun run docs:verify
bun run lint:ts
bun run lint:python
bun run typecheck
bun test --parallel
(cd ui && bun run test:ui)
bun run build
bun run security:audit
```

Report reproducible issues on [GitHub](https://github.com/imMamdouhaboammar/whatsapp-agent/issues). Report vulnerabilities privately following [SECURITY.md](SECURITY.md). Never commit credentials, private conversations, session files or runtime state. Release Please manages versioned releases through reviewed PRs.

</details>

## License

The project-authored core is available under [MPL-2.0](LICENSE), unless explicitly specified otherwise. Commercial or personal self-hosting is permitted under the license; distributing modified MPL-covered files carries source and notice obligations. Separately developed extensions may have distinct licensing. See [Licensing and extensions](docs/LICENSING.md).

Fable is independent of WhatsApp and Meta; their marks belong to their respective owners.

---

## Technical appendix

The detailed operator and integration references below are kept here for existing users and developers. Expand only the sections you need; the [MCP discovery schema](docs/architecture/mcp-contract-inventory.json) and source code remain the authority for available tools.

<details>
<summary>Detailed environment variable reference</summary>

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
| `AGENT_DASHBOARD_TOKEN` | string | | Owner dashboard secret, required for non-loopback binds (24+ characters) |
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

</details>

<details>
<summary>Runtime attach and standalone behavior</summary>

By default (`WA_RUNTIME_MODE=owner`) the running agent is the only process that opens the WhatsApp session, so the standalone runner opens no socket: it runs read-only (`MCP_WHATSAPP_CHANNEL=none`), offering the list, read, search, fold and status tools, and reading messages does not mark chats read. `MCP_WHATSAPP_CHANNEL=managed` is refused in owner mode. To let the runner own the session itself, as older setups did, set `WA_RUNTIME_MODE=legacy`: it then starts its own managed socket from the saved session (`./data/session`) and waits up to `MCP_CONNECT_TIMEOUT_MS` (default 20000) for it to connect. If it does not connect, tools still start and `whatsapp_get_status` reports the real state. WhatsApp allows one live socket per session, so do not run a legacy runner while the main app (`bun run start`) uses the same `./data` directory.

When the main app already owns the session, run the MCP server as an attached client instead of a second socket: set `MCP_WHATSAPP_CHANNEL=attach` with `RUNTIME_ATTACH_ID`, `RUNTIME_ATTACH_PORT`, `RUNTIME_ATTACH_TOKEN` and `RUNTIME_ATTACH_CA_FILE`. It negotiates with the app on a loopback listener, pins the app's certificate, and proxies its tools. By default it gets four read tools (status, list chats, get messages, search chat memory). Sending and approving drafts require the owner to opt in with `RUNTIME_ATTACH_WRITE=1` on both sides and a TLS listener (`RUNTIME_ATTACH_CERT_FILE` / `RUNTIME_ATTACH_KEY_FILE`); the grant is refused without it, and a send still goes through the owner's send ledger, so the caller's `mutationId` is the stable key and a changed payload on the same key is refused. See [Endpoint inventory, permissions and environment](docs/ENDPOINTS_AND_ENVIRONMENT.md#runtime-attach).

Limits of the standalone runner: it does not ingest new inbound messages or delivery receipts while running (the main app does that), so message reads show history up to the last main-app run, and send statuses are not updated by receipts. Closing the stdio session stops the socket, but a send in flight when the process is killed can be left `uncertain` in the ledger. Diagnostics go to stderr; stdout carries only the MCP protocol.

</details>

<details>
<summary>Complete MCP tool reference and typed parameters</summary>

### Use the server from another agent

A pack for outside agents (Claude Code, Cursor, Codex, any stdio MCP client) lives in
[`plugins/whatsapp-agent`](plugins/whatsapp-agent/README.md): a marketplace and plugin manifest, a
read-only server entry, and three skills for reading the inbox, the drafts and the brand sources.
[External agent pack](docs/EXTERNAL_AGENT_PACK.md) explains the shapes it follows, what is unsafe and
what is out of bounds.

### Available MCP tools

The MCP server exposes 263 tools (`whatsapp_funnel_scatter_gather` is registered when a funnel engine is passed to `createWhatsAppMcpServer`). For the full domain-by-domain schema, parameter reference, and execution contracts, see the [MCP System Architecture](docs/MCP_SYSTEM.md).


| Tool | Parameters | Description |
|---|---|---|
| `whatsapp_list_chats` | `query?: string`, `sortBy?: 'last_active' \| 'name' \| 'unread'`, `cursor?: string`, `limit?: number`, `includeLastMessage?: boolean`, `isGroup?: boolean`, `tag?: string`, `stage?: string`, `unreadOnly?: boolean`, `status?: string`, `assignee?: string`, `unassigned?: boolean`, `needsAttention?: boolean` | Discover chats by Arabic-normalized name/contact/phone/JID query with keyset cursor pagination; rows carry lifecycle state, CRM contact summaries, and framed last-message excerpts. |
| `whatsapp_list_calls` | `chatId?: string`, `status?: string`, `limit?: number`, `offset?: number` | List inbound WhatsApp calls from the call log (newest first) with lifecycle status, video/group flags, auto-reject outcome, and fallback-text outcome. |
| `whatsapp_find_free_slots` | `serviceId: string`, `providerId: string`, `fromMs: number`, `toMs: number` | Find verified free appointment slots for a service/provider; returns sync_stale with no slots when the bound external calendar cannot be verified. |
| `whatsapp_book_appointment` | `serviceId: string`, `providerId: string`, `contactId: string`, `startMs: number` | Book a known direct contact in one call: fresh calendar verification, time-boxed hold, confirmation, and idempotent calendar write-back. Priced services return a payment_pending hold with the hosted checkout link instead of confirming. |
| `whatsapp_reschedule_appointment` | `appointmentId: string`, `startMs: number` | Move a held or confirmed appointment with fresh calendar verification; the freed slot is offered to the waitlist. |
| `whatsapp_cancel_appointment` | `appointmentId: string` | Cancel an appointment, delete its external calendar event, and offer the freed slot to the waitlist. |
| `whatsapp_join_waitlist` | `serviceId: string`, `providerId: string`, `contactId: string`, `earliestMs: number`, `latestMs: number`, `urgency?: number`, `consent: boolean` | Join a consenting known contact to the appointment waitlist; promotion is urgency-first with time-boxed offers. |
| `whatsapp_list_appointments` | `fromMs: number`, `toMs: number` | List appointments overlapping a time range with calendar sync state. |
| `whatsapp_configure_public_booking_page` | `slug: string`, `serviceId: string`, `providerId: string`, `title: string`, `description?: string`, `enabled: boolean` | Create/update a public booking page at /book/:slug bound to a service/provider schedule; off until enabled, availability always from the verified calendar path. |
| `whatsapp_list_public_booking_pages` | *(none)* | List public booking pages with slug, binding, title, enabled state, and path. |
| `whatsapp_remove_public_booking_page` | `slug: string` | Remove a public booking page by slug; existing bookings keep their manage links. |
| `whatsapp_list_public_waitlist` | *(none)* | List public waitlist entries (visitors who joined from /book/:slug) with status, urgency, window, and live offer. |
| `whatsapp_remove_public_waitlist_entry` | `entryId: string` | Remove a public waitlist entry; a live offer's hold is released to the next in line. |
| `whatsapp_set_public_waitlist_urgency` | `entryId: string`, `urgency: number` | Set a waiting public entry's urgency tier (0-3); visitors never self-declare urgency. |
| `whatsapp_get_agenda_message_settings` | *(none)* | Read agenda message settings: approved Meta templates for out-of-window offers/reminders, reminder enable flag and lead. |
| `whatsapp_set_agenda_message_settings` | `offerTemplate?: object`, `reminderTemplate?: object`, `remindersEnabled?: boolean`, `reminderLeadMinutes?: number` | Save agenda message settings; validates templates against the synced Meta registry and refuses unapproved, missing, or mis-bound templates. |
| `whatsapp_list_agenda_consent_aliases` | *(none)* | List consent-based identity aliases: public visitors whose form consent bound their phone as a delivery identity, with state and consent/revoke moments. |
| `whatsapp_revoke_agenda_consent_alias` | `jid: string` | Revoke a consent identity alias by chat id; pending agenda offers/reminders to that number are superseded. |
| `whatsapp_offer_booking_slots` | `chatId: string`, `serviceId: string`, `providerId: string`, `locale?: string` | Send a customer an interactive booking offer: verified free slots as tappable choices; a tap holds with fresh calendar verification and a confirm tap books. |
| `whatsapp_list_booking_offers` | *(none)* | List in-chat booking offers with state (offered, held, confirmed, lapsed, superseded, cancelled) and the appointment each produced. |
| `whatsapp_get_booking_payments` | `limit?: number` | Read the booking payment slot: config by env-var name, checkout/webhook readiness, per-service prices, and payment rows by honest state. |
| `whatsapp_set_booking_payments` | `config?: object`, `serviceId?: string`, `providerId?: string`, `payment?: object` | Configure the payment slot (env-var names only) and per-service prices with optional deposit splits; hosted checkout links only, no card data. |
| `whatsapp_manage_booking_payment` | `action: string`, `appointmentId: string`, `amountMinor?: number` | Retry a checkout link for the outstanding leg, mark a deposit/balance leg paid manually, or request/complete an honest-manual refund (partial amounts supported). |
| `whatsapp_get_reminder_channels` | — | Read reminder channel state on every channel: per-service WhatsApp/email/SMS enablement and lead minutes, WhatsApp send readiness, transport readiness (env-var names only), and delivery counts by honest state. |
| `whatsapp_set_reminder_channels` | `serviceId?: string`, `providerId?: string`, `reminderChannels?: object`, `transports?: object` | Configure per-service WhatsApp/email/SMS reminders and brand transports by env-var name; WhatsApp sends through the SendLedger, email/SMS fail closed as unconfigured until the named vars resolve. |
| `whatsapp_test_reminder_channel` | `channel: string, address: string` | Send an owner test message proving one reminder channel end-to-end (WhatsApp tests go only to the owner's configured number, through the unified ledger, rate-limited). |
| `whatsapp_list_reminder_deliveries` | `limit?: number` | List audited reminder deliveries on every channel (sent, failed, dead, suppressed, unconfigured, no_address, missed, uncertain, held) with attempt counts, failure codes, and the unified SendLedger state for WhatsApp rows. |
| `whatsapp_manage_reminder_suppression` | `action: string`, `channel?: string`, `address?: string`, `reason?: string`, `contactId?: string`, `email?: string`, `smsPhone?: string`, `locale?: string` | Record or lift an email/SMS opt-out for an address, or set a contact's reminder addresses and locale. |
| `whatsapp_list_reminder_optouts` | `limit?: number` | List the inbound opt-out audit trail (SMS STOP/START, email unsubscribe and reversals, owner actions) and current suppressions with sources. |
| `whatsapp_download_media` | `chatId: string`, `messageId: string` | Fetch a message's media on demand by reference through the durable descriptor (cache-hit dedupe, per-kind size caps, SHA-256 integrity); returns metadata plus a scoped, expiring download reference — media keys and CDN URLs are never returned (#579). |
| `whatsapp_group_metadata` | `groupId: string`, `refresh?: boolean` | Read a WhatsApp group's metadata: subject, description, settings (announce/restrict/member-add/join-approval), ephemeral duration, participant count and roster with roles, and this number's own role. Serves the stored snapshot, refreshed when stale or on request; drift is reported as changedFields. |
| `whatsapp_group_invite_get` | `groupId: string` | Get the current invite link for a WhatsApp group this number participates in (invite code, chat.whatsapp.com link, invite generation). |
| `whatsapp_group_invite_revoke` | `groupId: string` | Revoke a WhatsApp group's invite link and rotate its code so the previous link stops admitting anyone. Requires this number to be a group admin. |
| `whatsapp_group_invite_send` | `groupId: string`, `chatId: string`, `message?: string`, `locale?: string` | Send a group's invite link to one direct chat through the send ledger (pacing and dedupe apply). Requires a group admin role and refuses opted-out recipients. |
| `whatsapp_group_create` | `subject: string`, `participants: string[]` | Create a WhatsApp group with this number as owner. Opted-out contacts and this number itself are excluded and reported in refused. |
| `whatsapp_group_participants_update` | `groupId: string`, `action: string`, `participants: string[]`, `confirmationToken?: string` | Add, remove, promote, or demote group participants with per-target outcomes (ok / failed with transport status / refused with reason). Removing an admin or more than 5 participants is two-step: the first call returns a single-use confirmationToken; repeat the identical call with it to execute. |
| `whatsapp_group_update_subject` | `groupId: string`, `subject: string` | Rename a WhatsApp group (1-100 characters), following the group restrict setting. |
| `whatsapp_group_update_description` | `groupId: string`, `description: string` | Set or clear a WhatsApp group description (max 512 characters; null/empty clears). |
| `whatsapp_group_update_picture` | `groupId: string`, `imageBase64: string` | Replace a WhatsApp group picture from base64 JPEG/PNG/WebP bytes (max 512 KiB, magic-byte verified). |
| `whatsapp_group_update_settings` | `groupId: string`, `announce?: boolean`, `restrict?: boolean`, `memberAddMode?: boolean`, `joinApprovalMode?: boolean`, `ephemeralDuration?: number` | Change group settings: announce, restrict, memberAddMode, joinApprovalMode, ephemeralDuration (0/86400/604800/7776000). Admin-only; only changed fields apply. |
| `whatsapp_group_leave` | `groupId: string`, `confirmationToken?: string` | Leave a WhatsApp group. Two-step destructive: the first call returns a single-use confirmationToken; repeat with it to leave. |
| `whatsapp_group_audit` | `groupId: string`, `limit?: number` | Read the group-admin audit trail for one group (every mutation attempt with outcome and targets, newest first). |
| `whatsapp_group_join_requests` | `groupId: string`, `refresh?: boolean`, `includeResolved?: boolean` | List pending join requests for a group with join approval on (requester, method, requested time, queue generation). Admin-only; refresh polls WhatsApp authoritatively. |
| `whatsapp_group_join_request_decide` | `groupId: string`, `action: string`, `participants: string[]` | Approve or reject pending join requests with per-request outcomes (ok / failed with transport status, stays pending / refused with reason). Admin-only; opted-out approvals are refused. |
| `whatsapp_group_join_policy_get` | `groupId: string` | Read a group's join-request auto-policy (enabled, auto-approve mode, allowlist/denylist, methods, hourly cap, delay, revision). Off by default; admin-only. |
| `whatsapp_group_join_policy_update` | `groupId: string`, `enabled?: boolean`, `autoApprove?: string`, `autoRejectDenylist?: boolean`, `allowlist?: string[]`, `denylist?: string[]`, `approveMethods?: string[]`, `maxAutoDecisionsPerHour?: number`, `autoApproveDelayMs?: number` | Save the auto-policy (fail-closed validation; denylist rejects first, opt-out always blocks auto-approve). Evaluates the pending queue on save and on every ingestion. |
| `whatsapp_group_anti_forward_flags` | `status?: string`, `groupId?: string`, `limit?: number` | List group anti-forward owner-review flags (#961): forwarded-newsletter posts flagged in opted-in groups, metadata only. Flag-only; configure via `groupAntiForward` persona settings, off by default. |
| `whatsapp_group_anti_forward_flag_resolve` | `flagId: string`, `resolution: string` | Resolve one anti-forward flag after owner review (dismissed / exempted_sender / exempted_channel). Records the verdict only; idempotent. |
| `whatsapp_get_messages` | `chatId: string`, `limit?: number`, `format?: 'structured' \| 'compact'`, `tokenBudget?: number`, `asOf?: number \| string` | Retrieve conversation history with provenance-tagged, sender-resolved message rendering; compact format renders one framed line per message. Edited messages carry `edited`/`editedAt`/`editCount` with the corrected text (compact: `[edited edits=n]`); deleted messages render as tombstones (`deleted`/`deletedAt`, compact: `[deleted]`) with text, transcription, and media affordance withheld. `asOf` (epoch ms or ISO 8601) reads state as of that instant, marked `historical`, without marking the chat read. |
| `whatsapp_live_location_start` | `chatId: string`, `latitude: number`, `longitude: number`, `durationSeconds: number`, `caption?: string`, `accuracyInMeters?: number`, `speedInMps?: number`, `clientSequence?: number`, `mutationId?: string` | Start an owner live-location share to a chat (Baileys only); sequenced updates follow via `whatsapp_live_location_update`. |
| `whatsapp_live_location_stop` | `chatId: string` | Stop the active owner live-location share in a chat; idempotent when no share is active. |
| `whatsapp_live_location_update` | `chatId: string`, `latitude: number`, `longitude: number`, `clientSequence: number`, `accuracyInMeters?: number`, `speedInMps?: number` | Send one position tick for the active owner live share; ticks inside the wire bound coalesce without a send. |
| `whatsapp_search_chat_memory` | `chatId: string`, `query: string`, `limit?: number`, `format?: 'structured' \| 'compact'`, `tokenBudget?: number` | Search a single WhatsApp chat in raw messages and summarized historical folds, rendered through the same provenance-tagged layer as `whatsapp_get_messages`. |
| `whatsapp_get_verification_stats` | — | OnWhatsApp verification cache health: verdict counts by status/freshness, live-check vs cache-hit counters, circuit-breaker state, and transport support (honestly unsupported on Meta Cloud). |
| `whatsapp_get_contact_verification` | `chatId?: string`, `phone?: string` | The cached onWhatsApp verdict for one contact (status, source, captured LID, freshness) without triggering a live check. |
| `whatsapp_recheck_whatsapp_number` | `chatId?: string`, `phone?: string` | Force a live onWhatsApp recheck for one number, bypassing the cache and attempt cooldown (still rate-guarded). |
| `whatsapp_list_verification_records` | `status?: string`, `staleOnly?: boolean`, `limit?: number`, `offset?: number` | List cached verification verdicts newest first, optionally filtered by status or staleness. |
| `whatsapp_search_messages` | `query?: string`, `matchMode?: string`, `chatId?: string`, `senderJid?: string`, `senderPhone?: string`, `after?: number`, `before?: number`, `direction?: string`, `isFromMe?: boolean`, `type?: string`, `hasMedia?: boolean`, `limit?: number`, `cursor?: string`, `includeContext?: boolean`, `contextBefore?: number`, `contextAfter?: number`, `format?: 'structured' \| 'compact'`, `tokenBudget?: number` | Search stored messages across all chats with filters, stable cursor pagination, and optional per-hit context. Read-only; never marks chats read. |
| `whatsapp_get_message_context` | `messageId: string`, `chatId?: string`, `before?: number`, `after?: number`, `format?: 'structured' \| 'compact'`, `tokenBudget?: number` | Return the messages surrounding one stored message, by message id alone, with the anchor marked. |
| `whatsapp_search_enterprise_memory` | `scopeId: string`, `query: string`, `scope?: string`, `limit?: number` | Zero-LLM hybrid search (Arabic-normalized BM25+ + Graph RRF) over consolidated enterprise memories. |
| `whatsapp_consolidate_memory` | `scopeId: string`, `text: string`, `scope?: string`, `category?: string` | Consolidate a fact into enterprise memory via AUDN cycle (Add/Update/Delete/Noop) with credential screening. |
| `whatsapp_get_memory_graph` | `scopeId: string`, `query: string`, `depth?: number`, `asOf?: number`, `knownAt?: number` | Traverse the temporal entity-relationship graph. Both cutoffs are Unix milliseconds: `asOf` selects effective time, `knownAt` selects knowledge recorded by that time (omitted: current knowledge). |
| `whatsapp_get_chat_folds` | `chatId: string`, `tier?: number`, `format?: 'structured' \| 'compact'` | List historical fold summaries with derived-content provenance. |
| `whatsapp_get_context_status` | `chatId: string` | Retrieve real-time Dynamic Context Window and Active Context Pruning (ACP) budget status, token usage, compression ratio, active folds count per tier, and pruning recommendations. |
| `whatsapp_compress_context_now` | `chatId: string` | Trigger immediate active context pruning and hierarchical folding for a chat to reclaim context window headroom. |
| `whatsapp_decompress_fold` | `chatId: string`, `foldId: string`, `aroundMessageId?: string`, `offset?: number`, `limit?: number`, `format?: 'structured' \| 'compact'`, `tokenBudget?: number` | Inspect raw messages behind a fold through the provenance-tagged rendering layer (marked historical). |
| `whatsapp_send_message` | `chatId: string`, `text: string`, `replyToMessageId?: string`, `mutationId?: string` | Send a WhatsApp message or reply to a contact as a human moderator with realistic typing delay. |
| `whatsapp_send_interactive` | `chatId: string`, `interactive: object`, `replyToMessageId?: string`, `mutationId?: string` | Offer tappable reply buttons or a list (Meta Cloud native choices; Baileys sends numbered text). |
| `whatsapp_send_poll` | `chatId: string`, `poll: object`, `replyToMessageId?: string`, `mutationId?: string` | Send a native WhatsApp poll (Baileys transport; Meta Cloud has no poll message type). Votes are decrypted and aggregated durably. |
| `whatsapp_get_poll_results` | `chatId: string`, `pollMessageId: string` | Read a poll's live results: per-option tallies with voters, total voters, lifecycle state, and uncounted vote counts. |
| `whatsapp_close_poll` | `chatId: string`, `pollMessageId: string` | Close a poll now: the tally freezes, poll.closed fires, and later votes are never counted. |
| `whatsapp_send_reaction` | `chatId: string`, `messageId: string`, `emoji: string`, `mutationId?: string` | React to a WhatsApp message with an emoji (e.g. 👍, ❤️, 🙏, 😂). |
| `whatsapp_send_location` | `chatId: string`, `latitude: number`, `longitude: number`, `name?: string`, `address?: string`, `replyToMessageId?: string`, `mutationId?: string` | Send a native WhatsApp location pin through the send ledger (Baileys and Meta Cloud). |
| `whatsapp_send_contact` | `chatId: string`, `displayName: string`, `firstName?: string`, `lastName?: string`, `organization?: string`, `title?: string`, `phones: array`, `emails?: array`, `url?: string`, `replyToMessageId?: string`, `mutationId?: string` | Send a native WhatsApp contact card with owner-selected fields only; phones normalize to canonical international form. |
| `whatsapp_status_list` | `limit?: number` | List WhatsApp Status posts with delivery/view statistics (Baileys only; the Meta Cloud API has no Status endpoint). |
| `whatsapp_status_get` | `id: string` | Get one Status post with its statistics and per-viewer receipts. |
| `whatsapp_status_preview_audience` | `filter?: object` | Preview the segment audience for a Status post; opted-out contacts are always excluded. |
| `whatsapp_status_create` | `kind: string`, `text: string`, `mediaUrl?: string`, `backgroundColor?: string`, `font?: number`, `audienceFilter?: object`, `scheduledAt?: number` | Create or schedule a text, image or video Status post to a segment audience; visible for 24 hours. |
| `whatsapp_status_cancel` | `id: string` | Cancel a scheduled Status post before it dispatches. |
| `whatsapp_status_reschedule` | `id: string`, `scheduledAt: number` | Move a scheduled Status post to a new time. |
| `whatsapp_status_delete` | `id: string` | Delete a posted Status post from WhatsApp. |
| `whatsapp_status_repost` | `id: string`, `scheduledAt?: number` | Repost a Status post whose dispatch outcome is uncertain, as a fresh revision. |
| `whatsapp_send_file` | `chatId: string`, `mediaRef: string`, `caption?: string`, `replyToMessageId?: string`, `mutationId?: string` | Send a document, image, or audio file from the allowlisted media store (never arbitrary host paths) through the send ledger with size/type caps and duplicate protection. |
| `whatsapp_send_shareable_contact` | `chatId: string`, `sourceId: string`, `replyToMessageId?: string`, `mutationId?: string` | Send an owner-configured contact card by source id through the send ledger; card fields come from settings, never from the caller. |
| `whatsapp_send_shareable_location` | `chatId: string`, `sourceId: string`, `replyToMessageId?: string`, `mutationId?: string` | Send an owner-configured business location by source id through the send ledger; coordinates come from settings, never from the caller. |
| `whatsapp_send_voice_note` | `chatId: string`, `mediaRef?: string`, `text?: string`, `replyToMessageId?: string`, `mutationId?: string` | Send a voice note (PTT) with real Ogg/Opus duration and waveform: from allowlisted audio (converted to Opus when needed) or synthesized from text. |
| `whatsapp_get_status` | *(none)* | Check WhatsApp companion device connection status, authenticated account phone number, and pending moderator drafts. |
| `whatsapp_get_chat_history_coverage` | `chatId: string` | Read how far back local history reaches for one chat: oldest stored message, message count, coverage state (complete, partial, or unknown), last sync source, and backfill progress. |
| `whatsapp_fetch_older_history` | `chatId: string`, `count?: number` | Fetch one bounded batch (count ≤ 100) of older WhatsApp history anchored at the oldest stored message; backfilled messages are stored side-effect-free and interrupted fetches resume from the persisted anchor. Meta Cloud returns an honest unsupported result. |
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
| `whatsapp_list_shareable_sources` | *(none)* | List the owner-configured business locations and contact cards that may be shared (ids and labels only). |
| `whatsapp_list_tags` | *(none)* | List all CRM contact tags. |
| `whatsapp_list_custom_fields` | `includeArchived?: boolean` | List owner-defined custom contact field definitions (read-only). |
| `whatsapp_get_contact_custom_fields` | `chatId: string` | Read a contact's custom field values; null means empty and is never invented (read-only). |
| `whatsapp_manage_contact_tags` | `chatId: string`, `tags: array`, `mode?: string` | Add or replace CRM tags on a WhatsApp contact. |
| `whatsapp_list_automations` | *(none)* | List deterministic keyword/event CRM automation rules and their run counts. |
| `whatsapp_toggle_automation` | `id: string`, `enabled: boolean` | Enable or disable a CRM automation rule by id. |
| `whatsapp_audit_key_transparency` | `allowFallback?: boolean` | Audit WhatsApp E2EE Key Transparency log via Cloudflare Plexi (whatsapp.key-transparency.v1). |
| `whatsapp_check_reply_window` | `chatId: string` | Check Meta 24-hour Customer Service Window eligibility for a WhatsApp chat. |
| `whatsapp_get_usage_summary` | `accountId?: string` | Inspect AI token usage and micro-USD cost ledger summary. |
| `whatsapp_get_budget_state` | none | Where each AI budget stands now: window spend from the durable ledger, what remains, status (ok, warning, exhausted) and when it resets. |
| `whatsapp_query_sql_readonly` | `sql: string`, `maxRows?: number` | Execute a guardrailed, single-statement read-only SELECT query against allowlisted SQLite tables. |
| `whatsapp_funnel_scatter_gather` | `method: string`, `payload?: object`, `queryParams?: object`, `timeoutMs?: number` | Execute concurrent scatter-gather or hedged race dispatch across multiple external APIs/ERPs/CRMs with automatic circuit breaking and telemetry receipt. |
| `whatsapp_get_outbound_health` | *(none)* | Get the number-health read model for the paired Baileys number: outbound budget remaining per minute/hour/day, warm-up day and effective budgets, pause state, last refusal and held-send count. Meta numbers are governed by Meta messaging tiers, not this budget. |
| `whatsapp_pause_outbound` | *(none)* | Pause agent-initiated (proactive) sends on the Baileys number. Customer replies keep flowing; held initiated sends resume when outbound is resumed. Returns the updated number health. |
| `whatsapp_resume_outbound` | *(none)* | Resume agent-initiated sends on the Baileys number after a manual or automatic pause, and dispatch held sends that are due. Returns the updated number health. |
| `whatsapp_get_persona_settings` | *(none)* | Get full AI persona, model, system prompt, rules, voice profiles, typing delays, and autonomy policy settings. |
| `whatsapp_update_persona_settings` | `persona?: object`, `policy?: object` | Update AI persona and autonomy policy settings (name, language, tone, systemPrompt, rules, model, temperature, minConfidence, simulateTypingDelay, minTypingDelayMs, maxTypingDelayMs, voiceName, voiceProfiles, reactions, policy.defaultAction, policy.minConfidence, policy.rules). |
| `whatsapp_design_voice_ai` | `description: string` | Generate an AI voice design plan (voice prompt, style, and parameters) from a natural-language description. |
| `whatsapp_create_designed_voice` | `name: string`, `description: string`, `baseVoice?: string`, `consentAttested: boolean` | Create a stored designed voice via the configured voice synthesizer (#258 slice 9). `consentAttested` must be `true` — the voice is a synthetic design from a written profile, not a clone of a real person without their consent. Returns the durable designed-voice record to persist with the voice profile; designed voices refuse typed on providers without stored-voice support. |
| `whatsapp_clone_voice` | `name: string`, `sourceAudioBase64: string`, `consentAudioBase64: string`, `sampleOwnership: string`, `consentAttested: boolean`, `donorConsentAttested?: boolean`, `retainSamples?: boolean`, `retentionDays?: number`, `donorRetentionConsentAttested?: boolean`, `donorRoster?: object` | Clone a voice from WAV samples via Google Voices replication (#258 slice 13). Requires the clone consent attestation (own voice, or a donor voice with the donor's consent); the provider verifies the consent recording from the same speaker. Samples are discarded unless `retainSamples` keeps them in the encrypted sample store (#258 slice 14: AES-256-GCM under `WA_VOICE_SAMPLE_KEY`, bounded expiry 1–365 days, donor retention needs `donorRetentionConsentAttested`) so the voice can be re-cloned; the returned record carries hash provenance, the retention state, and the `voice-clone-consent-v1` statement. Cloned voices share the designed-voice lifecycle (revoke/delete destroy retained samples) and their audio is labelled synthetic. |
| `whatsapp_reclone_voice` | `voiceId: string`, `name?: string`, `consentAudioBase64?: string` | Re-clone a cloned voice from its retained encrypted samples (#258 slice 14): consent is re-checked from the durable record, the retention expiry is preserved, and the replaced provider voice is deleted with its outcome reported. |
| `whatsapp_erase_voice_samples` | `voiceId: string` | Destroy a cloned voice's retained encrypted samples without touching the voice (#258 slice 14); re-cloning stops being possible. |
| `whatsapp_list_designed_voices` | — | List stored designed and cloned voices with origin, clone provenance, sample-retention state, lifecycle state, and usage audit (#258 slices 10/13/14). |
| `whatsapp_revoke_designed_voice_consent` | `voiceId: string` | Revoke a designed voice's consent attestation; the voice becomes immediately unspeakable and its profile is disabled (#258 slice 10). |
| `whatsapp_delete_designed_voice` | `voiceId: string`, `erase?: boolean` | Delete a designed voice provider-side (Google) with an honest local tombstone; `erase` removes the local profile once provider deletion is confirmed (#258 slice 10). |
| `whatsapp_rename_designed_voice` | `voiceId: string`, `name: string` | Rename a designed voice profile locally; the provider display name has no update method (#258 slice 10). |
| `whatsapp_connect_whatsapp` | `pairingPhoneNumber?: string`, `refresh?: boolean` | Initiate WhatsApp pairing or reconnection (QR code or phone pairing code). |
| `whatsapp_get_pairing` | none | Read the current pairing state: the 8-digit pairing code, or the QR text to render, while pairing is waiting. |
| `whatsapp_disconnect_whatsapp` | `clearSession?: boolean` | Disconnect the active WhatsApp session and optionally clear saved auth credentials. |
| `whatsapp_get_runtime_capabilities` | *(none)* | Inspect runtime profile, transport mode, enabled capability matrix, and persisted delivery diagnostics. |
| `whatsapp_get_fast_decision_tasks` | *(none)* | Get Jev fast-decision tasks with lifecycle state, concordance evidence, coverage, latency, cost, breaker state and promotion blockers (#456). |
| `whatsapp_set_fast_decision_state` | `taskId: string`, `state: string`, `confirm: boolean`, `acknowledgeBlockers?: boolean`, `reason?: string` | Promote/demote a Jev fast-decision task (off/observing/deciding); promotion requires explicit confirmation (#456). |
| `whatsapp_simulate_reply` | `text: string`, `senderName?: string` | Simulate how the AI moderator would respond to a test message in dry-run mode without sending or saving to live chats. |
| `whatsapp_list_drafts` | *(none)* | List all pending AI reply drafts waiting for approval or rejection. |
| `whatsapp_get_draft_calibration` | `intent?: string`, `threshold?: number`, `since?: number`, `until?: number` | Draft-outcome calibration report (#297): per-intent accuracy by model-confidence bucket, auto-send coverage, estimated error at a threshold, and which intents have enough decided drafts to calibrate. Read-only shadow data; the gate itself is unchanged. |
| `whatsapp_get_shadow_calibration` | `intent?: string`, `targetErrorRate?: number`, `currentThreshold?: number`, `since?: number`, `until?: number` | Shadow calibrator evaluation (#297): the would-be calibrated autopilot threshold per intent and pooled — lowest candidate whose Wilson error upper bound meets the target error rate with at least 50 decided drafts above it — with projected coverage/error deltas against the current threshold. Shadow only (`applied: false`); activation awaits the #297 decision brief. |
| `whatsapp_reject_draft` | `draftId: string` | Reject a pending AI draft and record moderation feedback for continuous learning. |
| `whatsapp_retry_send_intent` | `intentId: string` | Retry a failed or uncertain outbound WhatsApp send intent. |
| `whatsapp_get_operation` | `operationId: string` | Durable, payload-free handle for one send operation: state, terminal flag, whether it can still be cancelled, last attempt and recent history (#209). |
| `whatsapp_cancel_operation` | `operationId: string`, `confirm: true` | Cancel a send operation that is still queued; a claimed operation runs to an outcome (#209). |
| `whatsapp_delete_chat` | `chatId: string` | Delete a chat and its stored records. |
| `whatsapp_clear_chat_messages` | `chatId: string` | Clear all messages inside a specific WhatsApp chat. |
| `whatsapp_resolve_contact` | `query: string`, `limit?: number` | Resolve a partial name, phone (incl. Arabic-Indic digits), JID, or LID to ranked contact candidates; ambiguous matches return candidates, never a guess (#582). |
| `whatsapp_get_contact_chats` | `contact: string`, `limit?: number`, `cursor?: string` | List every chat involving a contact: direct chat plus groups where they sent stored messages, with last-message summary, unread, lifecycle, and stable keyset pagination (#582). |
| `whatsapp_get_last_interaction` | `contact: string` | Most recent message involving a contact across all chats, either direction, with provenance and a contextRef linkable to the anchored message-context tool (#582). |
| `whatsapp_get_contact_dossier` | `chatId: string` | Retrieve the structured contact dossier (name, stage, facts, commitments). |
| `whatsapp_update_contact_dossier` | `chatId: string`, `name?: string`, `stage?: string`, `addFact?: string`, `addCommitment?: string`, `reextract?: boolean` | Update a contact dossier (name, stage, addFact, addCommitment, or replace facts/commitments). |
| `whatsapp_get_predictive_scores` | `limit?: number` | List predictive lead-buy and churn-risk scores across contacts. |
| `whatsapp_recompute_predictive_scores` | `queueDrafts?: boolean` | Recompute predictive lead and churn scores for all contacts and optionally queue drafts. |
| `whatsapp_get_learning_state` | *(none)* | Get continuous learning workbook rules, notebook, compaction status, and recent reflection runs. |
| `whatsapp_get_flywheel_gaps` | *(none)* | Get the live flywheel Evolution gaps (#458): judged-turn failure classes, knowledge near-misses and empty retrievals, proposal queue states, applied lessons with regression/review flags, and judge budget settings. Read-only; proposals apply only through the owner-gated apply tool. |
| `whatsapp_get_flywheel_routes` | *(none)* | Get flywheel route accounting (#458 slice 3): per-route (tier + model) judged failure rates, turn latency, router coverage stats, handoff outcomes by reason, and stage-transition counts. Read-only metadata; never customer text. |
| `whatsapp_get_grounding_trace` | `turnId: string` | Get the historical grounding trace for a past reply (#458 slice 3): consult state, knowledge sources, durable-fact references (hashes only), lessons active at reply time, route, and stage — reconstructed as of the reply time with missing sources declared. Accepts the reply message id or the inbound message id. Read-only; never returns message text. |
| `whatsapp_apply_flywheel_proposal` | `proposalId: string`, `editedBullet?: string`, `reviewByDays?: number`, `overrideGate?: boolean`, `overrideReason?: string`, `acknowledgeConflicts?: boolean` | Apply a flywheel improvement proposal as the owner (#458 slice 2): publishes a new prompt version, adds a workbook rule, ingests a knowledge entry, or activates a router tier preference after the evaluation-fixture gate. Fails closed on gate regression unless overrideGate with a reason; conflicts need acknowledgeConflicts. This is the owner approval action — proposals never apply themselves. |
| `whatsapp_revert_flywheel_lesson` | `lessonId: string`, `reason?: string` | Revert an applied flywheel lesson (#458 slice 2): prompt pointer moves back (or a minus-section version publishes), the workbook rule is removed, the knowledge source is retired, or the router tier preference is deactivated. Audit-logged. |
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
| `whatsapp_rename_tag` | `tagId: string`, `name: string` | Rename a CRM tag by ID; the rename propagates to the linked WhatsApp label when label sync is available. |
| `whatsapp_label_sync_status` | *(none)* | Report WhatsApp label ↔ CRM tag sync status: support, hydration, linked labels with member counts, last reconcile summary, and recent conflicts. |
| `whatsapp_reconcile_labels` | `dryRun?: boolean`, `direction?: string` | Reconcile WhatsApp labels with CRM tags (two-way by default; `pull` or `push` for one direction). `dryRun` previews the plan without writing. |
| `whatsapp_update_quick_reply` | `id: string`, `shortcut?: string`, `title?: string`, `body?: string`, `category?: string` | Update an existing CRM quick-reply template. |
| `whatsapp_delete_quick_reply` | `id: string` | Delete a CRM quick-reply template by ID. |
| `whatsapp_render_quick_reply` | `id: string`, `chatId?: string`, `variables?: object` | Render a CRM quick-reply template with contact/custom variables without sending it. |
| `whatsapp_create_automation` | `name: string`, `triggerType: string`, `triggerConfig?: object`, `actions: array`, `enabled?: boolean`, `cooldownSeconds?: number` | Create a CRM keyword/event automation rule. |
| `whatsapp_delete_automation` | `id: string` | Delete a CRM automation rule by ID. |
| `whatsapp_list_webhooks` | *(none)* | List configured CRM outbound webhook endpoints and the transport event catalog. |
| `whatsapp_list_webhook_alerts` | *(none)* | List CRM webhook operator alerts (circuit-breaker trips and dead-letters) with active/acknowledged counts. |
| `whatsapp_list_notices` | personId?:, limit?:, unreadOnly?: | List active deduped operator notices for one person with per-person read state and unread count. |
| `whatsapp_raise_notice` | key:, kind:, title:, body?:, severity?:, responsible?:, subscribers?: | Raise a born-once operator notice by unique key, routed to a responsible person plus subscribers. |
| `whatsapp_mark_notice_read` | personId?:, id?:, all?: | Mark one operator notice (or all) read for one person; other recipients stay unread. |
| `whatsapp_acknowledge_webhook_alert` | `id: string` | Acknowledge (mute) one unresolved CRM webhook alert; recovery still resolves and re-arms it. |
| `whatsapp_create_webhook` | `url: string`, `events: array` | Register a new CRM outbound webhook endpoint subscribed to catalog events (returns signing secret once on creation). |
| `whatsapp_update_webhook_events` | `id: string`, `events: array` | Replace a webhook endpoint's catalog event subscriptions. |
| `whatsapp_test_webhook` | `id: string`, `event?: string` | Send a test delivery: a catalog sample envelope, or the legacy `webhook.test` probe. |
| `whatsapp_delete_webhook` | `id: string` | Delete a CRM outbound webhook endpoint by ID. |
| `whatsapp_get_webhook_deliveries` | `id: string`, `limit?: number` | Inspect recent delivery logs for a CRM webhook endpoint. |
| `whatsapp_redrive_webhook_delivery` | `deliveryId: string` | Redrive a dead/failed webhook delivery: fresh retry chain under the same delivery id. |
| `whatsapp_chatwoot_status` | — | Read the Chatwoot bridge status (#504): enabled/configured state, settings (inbox routes, group/LID/snooze toggles), mirror health (incl. snoozed/overdue), sync counters (labels/assignments/statuses/media/reactions/templates/expired snoozes), pause reason, and last sync. |
| `whatsapp_chatwoot_redrive_dead` | — | Redrive every dead-lettered Chatwoot mirror delivery under its original idempotency key. |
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
| `whatsapp_update_sales_config` | `brandId?: string`, `enabled?: boolean`, `personaStyle?: string`, `dialect?: string`, `maxDiscountPct?: number`, `requireApprovalAboveCents?: number`, `autoFollowUpHours?: number`, `followUpTemplate?: string`, `valueProposition?: string`, `guaranteeStatement?: string`, `deliveryEstimateDays?: object` | Update Sales Agent playbook configuration for a brand. |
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
| `whatsapp_add_brand_source` | `brandId?: string`, `title: string`, `content: string`, `type?: string`, `authority?: string`, `locale?: string`, `chunkTemplate?: string` | Ingest a knowledge source (text, faq, csv) into BrandBrain; `chunkTemplate` picks the cut when WA_BRAND_CHUNK_TEMPLATES is on. |
| `whatsapp_preview_brand_chunks` | `content: string`, `type?: string`, `chunkTemplate?: string` | Show how a knowledge source would be cut by a chunk template, without ingesting anything. |
| `whatsapp_delete_brand_source` | `brandId?: string`, `sourceId: string` | Retire/delete a BrandBrain knowledge source by ID. |
| `whatsapp_retrieve_brand_knowledge` | `brandId?: string`, `question: string`, `limit?: number` | Query BrandBrain knowledge base for grounded evidence answering a question. |
| `whatsapp_list_brand_conflicts` | `brandId?: string` | List detected knowledge conflicts in BrandBrain. |
| `whatsapp_list_agent_tools` | `brandId?: string` | List registered BrandBrain / Harness tools available to the internal autonomous agent. |
| `whatsapp_connect_google_sheets` | `brandId?: string`, `sheetId: string`, `gid?: string` | Connect a Google Sheet inventory source to BrandBrain for a brand. |
| `whatsapp_run_agent_plan` | `brandId?: string`, `contactId: string`, `goal: string`, `context?: object` | Run the bounded autonomous agent planner for a customer contact goal. |
| `whatsapp_get_brand_quality` | `brandId?: string` | Get BrandBrain quality evaluation summary and metrics. |
| `whatsapp_preview_brand_artifacts` | `brandId?: string`, `sourceId: string`, `versionId: string` | Preview the artifacts a compile step would produce from one BrandBrain source: an outline, FAQ pairs and case playbooks. Nothing is stored, nothing is enabled, and no model is called. |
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
| `whatsapp_call_external_mcp_tool` | `namespacedName: string`, `args?: object`, `approved?: boolean` | Invoke a tool on a connected external MCP server by namespacedName. Tools flagged as requiring human approval refuse unless approved is true. |
| `whatsapp_get_ai_traffic` | `limit?: number` | Inspect AI traffic radar telemetry and recent detections. |
| `whatsapp_claim_backfill_status` | *(none)* | Historical claim-gate backfill audit: the run ledger plus a live pending scan (paired / ambiguous / unpaired / already-present counts). Writes nothing. |
| `whatsapp_backfill_claim_traces` | `dryRun?: boolean`, `confirm?: boolean`, `batchSize?: number`, `cursor?: string` | Run one bounded batch of the historical claim-gate backfill: joins draft-held gate verdicts to sent replies only where pairing is provable (exact replyToId, exact sent-text match, or single-pending order); ambiguous pairs are refused and counted. Dry-run by default; set dryRun false with confirm true to write. Resume with the returned nextCursor. |
| `whatsapp_list_integration_drafts` | `integrationId?: string`, `includeSuperseded?: boolean`, `offset?: number` | List imported integration manifest drafts newest first, with revision, manifest digest, blocked flag and risk counts; nothing is approved or activated (#221). |
| `whatsapp_get_integration_draft` | `draftId: string` | Read one imported integration manifest draft: the parsed manifest, its digests, the static risk review, the latest sandbox verification (#222) and its approval state (#223). Read-only. |
| `whatsapp_list_published_integration_tools` | *(none)* | List the tools of every active, unrevoked integration revision, with effect and approved manifest digest. Read-only (#223). |
| `whatsapp_list_accounts` | `includeDeleted?: boolean` | List registered account instances (opaque id, transport, number served, own directories, status) and the account this process runs as; enabled false without a registry. Read-only (#217). |
| `whatsapp_resolve_account` | `selector?: string` | Resolve an account id or alias, or the default; returns account_selection_required with the candidates instead of guessing. Read-only (#218). |

Graph history recorded before the version-history migration cannot be reconstructed reliably. The migration establishes a baseline at upgrade time; knowledge-cutoff queries before that baseline omit those legacy rows. The HTTP memory-graph endpoint also accepts the optional `asOf` and `knownAt` cutoffs. The legacy PostgreSQL importer does not yet support these durable graph tables and refuses databases containing them rather than silently dropping history.

#### Catalog feed and store orders

Feed plans are reviewable before applying, and a held price change requires the confirmation ID for that exact price change. A missing or incomplete feed cannot retire listings implicitly. Store events retain submitted phone numbers as candidates; an owner must verify and assign a direct recipient before the agent can report order status in a conversation. Catalog picture delivery uses checked bytes on Baileys; Meta Cloud catalog pictures are not enabled.

</details>

<details>
<summary>Webhook events, SSE and Meta template lifecycle</summary>

## Transport event catalog (webhooks + SSE)

Outbound webhooks subscribe to the typed event catalog in `src/domain/event-catalog.ts`: the single source of truth for endpoint validation, the CRM hub picker, and the MCP webhook tools. Every catalog emission is fanned out once: to subscribed webhook endpoints through the durable outbox (retry ladder, circuit-breaker, redrive), to SSE subscribers under the same dotted event name, and to the delivery log. Internal cockpit SSE events (`draft_updated`, `agent_thought`, …) stay internal and are never sent to webhook endpoints.

Each delivery body is `{ event, timestamp, version: 1, occurredAt, source, data }` (HMAC-SHA256 signed as before); `data` carries the versioned envelope `{ event, version, occurredAt, source, chatId?, ...fields, data: { ...fields } }`, so existing consumers reading `data.<field>` keep working unchanged. Payloads include event-specific fields (some include message text). They do not include tokens, raw provider bodies or pairing credentials. A QR update signals that a new QR is ready, not the QR itself. Treat webhook payloads as customer data.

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
| `presence.updated`               | Baileys                  | `chatId`, `presence`, `lastSeenAt?` (see sources for current emitter coverage)                                                                               |
| `call.received`                  | Baileys                  | `chatId`, `callId`, `isVideo?`, `status?` (see sources for current emitter coverage)                                                                         |
| `contact.verification_updated`   | Baileys, CRM             | `chatId`, `status` (`on_whatsapp`/`not_on_whatsapp`), `previousStatus?`, `source`, `lidJid?`, `checkedAt?`, `expiresAt?`                                     |

Manage endpoints in the CRM hub (Integrations tab), via `POST/PATCH /api/crm/webhooks`, or with the `whatsapp_*_webhook*` MCP tools. `POST /api/crm/webhooks/:id/test` with `{ "event": "<catalog name>" }` sends a catalog sample in the real envelope shape; with no body it keeps the legacy `webhook.test` probe. Customer edits and deletes emit `message.edited` / `message.deleted` (#495). When the corrected message already has a delivered agent reply, `reply.correction_flagged` fires with ids only, and if a dossier commitment rested on that message the owner gets a correction draft that quotes the delivered reply; nothing is sent automatically (#624); Kafka/RabbitMQ/SQS/NATS/Pusher sinks are deliberately out of scope: webhook + SSE covers the integrator need without the ops burden.

## Meta template lifecycle

Meta Cloud template broadcasts are gated on Meta's approval lifecycle. Sync the WhatsApp Business Account's templates with `bun run cli templates sync`, `POST /api/broadcasts/templates/sync`, or the `whatsapp_sync_meta_templates` MCP tool; `GET /api/broadcasts/templates` and `whatsapp_list_meta_templates` report each template's normalized status (`approved`, `pending`, `rejected`, `paused`, `disabled`, `unknown`), sendability, and last-sync state, and `doctor` warns when the sync is missing, stale, or holding non-sendable templates. Provider statuses are normalized (`PENDING_REVIEW`/`IN_APPEAL` → `pending`, `LIMIT_EXCEEDED` → `paused`, unrecognized → `unknown`), `message_template_status_update` and quality webhooks update the stored status between syncs, and a complete sync marks templates Meta stopped returning as missing. Campaign creation and dispatch fail fast: pausing mid-campaign with recipients intact: when the synced status is not `approved`; templates with no sync record at all keep the pre-sync behavior until the first successful sync.

Template body variables bind positionally (`templateVariables`, entry *i* binds `{{i+1}}`) from contact fields (`name`, `first_name`, `phone`, `stage`, `chat_id`) and explicit values, with precedence per-recipient (`templateVariableValuesByChatId`) over campaign (`templateVariableValues`) over contact field; empty values count as absent and fall through the chain. Variable counts are validated against the campaign's `templateBody` and the synced template body, header media/text variables (`templateHeaderMediaUrl`, `templateHeaderVariable`) and URL-button parameters (a `{{name}}` placeholder in `urlOrPayload` binds per recipient) are preflighted against the synced components, and explicit values no binding references are rejected at campaign creation. A recipient whose variables cannot be bound fails preflight with the variable named and receives nothing, while other recipients proceed.

</details>

<details>
<summary>CLI commands and maintenance</summary>

## Command-line interface

```bash
# Install preflight plus live readiness (model credentials, WhatsApp session or Meta config).
# Exits 1 when any check fails. `--preflight` checks only the install; `--strict` also fails on warnings.
bun run cli doctor

# Same checks, plus a redacted diagnostic bundle for a support request (#212).
# Secrets, chat ids, phone numbers and emails are stripped; nothing is uploaded.
# Pass a path, or `-` for stdout. The dashboard's Agent status card offers the same file.
bun run cli doctor --export diagnostics.json

# Simulate inbound message processing and print reasoning traces
bun run cli simulate "Can I get pricing for the enterprise tier?"

# Pair a WhatsApp companion client via QR code or phone pairing code
bun run cli pair

# Show the schema version of each SQLite data file (read-only, for support)
bun run cli db status

# Operator reads. Chat ids and phone-only names are masked and excerpts are bounded, but
# message text is not masked and can still hold a number. --show-phones unmasks the ids;
# messages search --raw prints whole texts and warns on stderr.
bun run cli chats list --limit 20
bun run cli chats search "Ahmed"
bun run cli messages search "invoice" --chat <chatId>

# One contact's stage, facts and commitments from a private copy (audited; the contact's id is
# masked, the facts and notes are printed as stored)
bun run cli inspect dossier --chat <chatId>

# Counts, newest message and schema versions, read from a private copy (safe while the agent runs)
bun run cli inspect status

# Stream agent events as NDJSON with a resumable cursor (advances only with --ack)
bun run cli events --watch --cursor-file ./events.cursor --ack

# Send through the running agent's SendLedger (default off: CLI_SEND_ENABLED=1,
# kill switch CLI_SEND_KILL_SWITCH=1). Receipt-before-submit idempotency:
# replaying a key never resends; uncertain outcomes exit 8, never auto-resend.
bun run cli send <chatId> --text "Hello" --idempotency-key order-42
bun run cli sends lookup --idempotency-key order-42

# Every command accepts --json: exactly one {ok, command, data|error} object
# on stdout (watch: NDJSON). Semantic exit codes: 0 ok, 2 invalid input,
# 3 unavailable, 4 access refused, 5 login needed, 6 human action required,
# 7 wait deadline, 8 uncertain outcome, 9 terminal failure.
bun run cli chats list --json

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

</details>

<details>
<summary>How customer-facing Brand Brain knowledge is approved</summary>

### Customer-facing BrandBrain knowledge

Customer turns do not share BrandBrain documents by default. To opt in, use the owner-authenticated `PUT /api/persona` endpoint with `persona.consultBeforeReply: true`, `persona.knowledgeMode: "search"` (matching excerpts) or `"direct_read"` (a bounded read), and `persona.customerKnowledgeSources` containing up to 32 `{"sourceId":"…","versionId":"…"}` pairs returned by ingestion. Only explicitly selected current official versions of the same brand are available. Editing or retiring a source stops the old approval from applying. Disable the consult or clear the selections to stop sharing. This is separate from catalog pricing and never authorizes a discount, commercial promise or send. Direct-read does not expose a document-reading MCP tool.

</details>
