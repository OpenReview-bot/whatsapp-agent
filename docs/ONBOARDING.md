# Onboarding guide

This guide takes a new operator from a clean checkout to a running agent. It describes what the code on `main` does. Where something has not been proven against live WhatsApp or Meta, it says so.

## 1. Before you start

- Bun 1.4.4 or later.
- A model credential: either `GEMINI_API_KEY`, or the Google Cloud CLI signed in (`gcloud auth login`) with a project set.
- A WhatsApp number to link. Pick one transport (section 4):
  - `baileys` (default): links a personal or business account as a companion device. Unofficial; the account can be restricted by WhatsApp.
  - `meta-cloud`: the official WhatsApp Business Cloud API. Needs a Meta business account, an app and a phone number ID.
- Optional: PostgreSQL for the learning store. Chats, drafts and capabilities stay in SQLite either way. See [PostgreSQL migration](POSTGRES_MIGRATION.md).

## 2. Install and check

```bash
bun install --frozen-lockfile
(cd ui && bun install --frozen-lockfile)   # the root install does not cover the UI package
bun run build
cp .env.example .env     # then edit; leave unknown values empty
bun run cli doctor
```

`doctor` on `main` checks the Bun runtime, whether a Google credential is reachable, and that local storage opens. When the agent is running, it also asks the agent for its live WhatsApp channel state; before the first start it warns that the agent is not running. A pass does not prove the model, WhatsApp or Meta settings are correct. It does not check your transport.

Run every `bun run cli` command as the account that owns the data directory, or as root. Another local account is refused with a message saying so.

## 3. Minimum configuration

| Setting | Why |
| --- | --- |
| `GEMINI_API_KEY`, or a signed-in `gcloud` with `GOOGLE_CLOUD_PROJECT` | The model needs credentials. `.env.example` ships a sample `GOOGLE_CLOUD_PROJECT`; the client uses that value over your active gcloud project, so replace it with a project you can access or empty it. |
| `HOST` and `AGENT_DASHBOARD_TOKEN` | The cockpit binds `127.0.0.1` by default. If you set another `HOST`, startup refuses to run unless the token is at least 24 characters. |
| `AGENT_ALLOWED_ORIGINS` | Only when the cockpit sits behind a reverse proxy. |
| `AGENT_AUTOPILOT_BRAND_ID` | Names the tenant for memory isolation. Needed for Meta mode. |

Leave `DATABASE_URL` empty unless you want the PostgreSQL learning store.

Note: `.env.example` lists `DATA_DIR` and `GOOGLE_CLOUD_LOCATION`. The runtime entry point does not read them. State goes to `./data`. Do not rely on either setting.

## 4. Link WhatsApp

### Baileys (default)

```bash
bun run dev                 # starts the server and the agent
```

Open `http://localhost:3000`. The pairing dialog shows a QR code. In WhatsApp, open Linked devices and scan it. To use an 8-digit pairing code instead, stop `bun run dev` first (both use the session in `./data/session`), run `bun run cli pair <phone>` and enter the code shown in the terminal. While the agent is running, `pair` refuses and points you to the dashboard instead of opening a second connection, unless the runtime attach pairing grant is set up (`RUNTIME_ATTACH_PAIR=1` on both sides): then it pairs through the agent and draws the QR in the terminal. To watch messages, receipts and connection changes from a terminal, run `bun run cli events` (it uses `AGENT_DASHBOARD_TOKEN` when the dashboard has one; message text and pairing codes are never printed). `--since <id>` resumes after the last event id it showed.

The session is stored under `./data`. Back that directory up like a credential.

### Meta Cloud API

```bash
export WHATSAPP_TRANSPORT=meta-cloud
export META_CLOUD_GRAPH_VERSION=...      # for example v23.0
export META_CLOUD_PHONE_NUMBER_ID=...
export META_CLOUD_BUSINESS_ACCOUNT_ID=...
export META_CLOUD_ACCESS_TOKEN=...
export META_CLOUD_APP_SECRET=...
export META_CLOUD_VERIFY_TOKEN=...       # a random string you also enter in Meta
export AGENT_AUTOPILOT_BRAND_ID=...
bun run start
```

In the Meta app dashboard, set the webhook callback to `https://<your-public-host>/webhooks/meta` and the verify token to the same value. Meta calls this route without your dashboard cookie, so the route is public by design: GET is checked with the verify token and POST with an HMAC of the raw body. Your proxy must pass the body and the `X-Hub-Signature-256` header through unchanged. Also connect your WhatsApp Business Account to the app and subscribe the app to the `messages` webhook field. A verified callback alone does not make Meta deliver customer messages. Details: [webhook routes](meta-cloud-webhook-routes.md) and [API adapter](meta-cloud-api-adapter.md).

#### Connecting the number from the cockpit instead (Embedded Signup, #901)

Instead of copying the phone number ID, business account ID and token by hand, you can let the owner connect the number through Meta's own popup:

```bash
export META_EMBEDDED_SIGNUP_ENABLED=1
export META_APP_ID=...                    # your Meta app
export META_EMBEDDED_SIGNUP_CONFIG_ID=... # the Embedded Signup configuration in that app
export META_CLOUD_APP_SECRET=...          # the same secret the webhook uses
```

Add the dashboard's domain to the app's allowed domains. Meta mode stops at startup when it has no credentials, and the runtime reads its Meta settings only when it starts, so the first connection takes two starts:

1. Start once without `WHATSAPP_TRANSPORT=meta-cloud` (the default transport is fine, and nothing needs pairing), with the four settings above.
2. In Settings → AI assistant, use **Connect a Meta Cloud number**, and enter the PIN if it asks for one.
3. Stop the agent, set `WHATSAPP_TRANSPORT=meta-cloud` with `META_CLOUD_APP_SECRET`, `META_CLOUD_VERIFY_TOKEN` and `AGENT_AUTOPILOT_BRAND_ID` (no access token or IDs), set up the webhook as described above, and start again.

The owner finishes Meta's flow, the server exchanges the code and saves the number with its business token sealed in the data directory (`meta-cloud-connection.json`, mode 0600). A number that still needs its two-step verification PIN gets a six-digit field. When `META_CLOUD_ACCESS_TOKEN` is not set, the runtime, `doctor` and `templates sync` use the saved number, as long as it is registered and its token opens with the current key (otherwise Meta mode reports the missing token at startup); `META_CLOUD_APP_SECRET` and `META_CLOUD_VERIFY_TOKEN` still come from the environment. A token in the environment always wins, and an environment phone number ID or business account ID for a different number keeps the saved token out. The section stays hidden while the flag is off, and the dashboard's Content Security Policy allows Meta's hosts only while it is on. This flow has been tested with placeholder Meta values only ([resolver tests](../tests/meta-cloud-config.test.ts), [route tests](../tests/meta-embedded-signup-routes.test.ts)); no real Meta app has been used to verify it.

Free-form text is only sent within 24 hours of the customer's latest inbound message; after that the adapter rejects it. This is tested with a fake Graph API only. No real Meta account has been used to verify it.

## 5. Choose a mode before real customers write in

Each chat has a mode: `autopilot`, `copilot` or `human`. **The default for a new chat is `autopilot`, which replies on its own.** There is no setting for a default mode, and a chat can only be switched after it exists. So the first message from a new sender is answered in `autopilot` before you can change it. If that is not acceptable, do not link a number that receives live traffic yet. This is a known gap, not a feature.

Set a chat's mode in the cockpit, or:

```bash
curl -X POST http://localhost:3000/api/chats/<chatId>/mode \
  -H 'content-type: application/json' -d '{"mode":"copilot"}'
```

(Add your dashboard token if one is set.) In `copilot`, replies appear as drafts. Approve with `POST /api/drafts/:draftId/approve` or the cockpit, or reject with `POST /api/drafts/:draftId/reject`. In `human`, the agent only watches.

## 6. Dry run without sending

```bash
bun run cli simulate "السلام عليكم، هو الكورس متاح حالياً وبكام؟"
```

This runs the moderator decision on a test message and prints the action, intent, confidence and proposed reply. It sends nothing to WhatsApp. It calls the model, so it needs the credential from section 3, and it may record the test message in local storage.

## 7. Connect an AI assistant (optional)

`bun run mcp` starts the stdio MCP server. Register it as shown in the [README](../README.md#mcp-server-integration). While the agent runs it owns the WhatsApp session, so the stdio server is read-only unless you attach it to the agent (`MCP_WHATSAPP_CHANNEL=attach`); `WA_RUNTIME_MODE=legacy` lets it own the session on its own. Treat its send tools as live send tools once it can send.

## 8. Day-two checks

- `GET /api/status` shows the connection state. `GET /api/diagnostics` shows runtime details.
- `bun test` runs the backend suite. `cd ui && bun run build` builds the cockpit.
- `bun run security:audit` scans dependency lockfiles.

## 9. What is not proven here

- Delivery over a real WhatsApp account, a real Meta number, or a real PostgreSQL service has not been exercised by the tests in this repository.
- The PostgreSQL cutover of chats, drafts and capabilities is not complete. Only the learning store moves.
