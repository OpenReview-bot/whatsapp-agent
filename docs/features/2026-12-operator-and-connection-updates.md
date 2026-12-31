# Operator and connection updates (late December 2026)

This page covers one batch of changes merged between December 29 and 31, 2026. Each section says what changed for the owner or the operator, how to turn it on, and where the code and tests are.

| # | Change | Who sees it |
| --- | --- | --- |
| 1 | [Connect a Meta Cloud number from the cockpit](#1-connect-a-meta-cloud-number-from-the-cockpit) | Owner, operator |
| 2 | [Scoped client tokens](#2-scoped-client-tokens) | Owner |
| 3 | [Installable cockpit and device notifications](#3-installable-cockpit-and-device-notifications) | Owner |
| 4 | [Replies that look human](#4-replies-that-look-human) | Owner, customers |
| 5 | [MCP tool profiles](#5-mcp-tool-profiles) | Operator, MCP hosts |
| 6 | [Private CLI reads](#6-private-cli-reads) | Operator |
| 7 | [Interface listings and removed-entry report](#7-interface-listings-and-removed-entry-report) | Contributors |
| 8 | [Provider checks without real keys](#8-provider-checks-without-real-keys) | Contributors |

---

## 1. Connect a Meta Cloud number from the cockpit

**What changed.** With Embedded Signup turned on, Settings → AI assistant shows **Connect a Meta Cloud number**. It opens Meta's own popup; the server exchanges the code, looks the number up, subscribes the app, registers the number when it is not on the WhatsApp Business app, and saves the number with its business token sealed. A number that still needs its two-step verification PIN gets a six-digit field. The runtime, `bun run cli doctor` and `bun run cli templates sync` start from the saved number when `META_CLOUD_ACCESS_TOKEN` is not set, the number is registered (no PIN still pending) and its token opens with the current key; otherwise they use the environment alone.

**Turn it on.** `META_EMBEDDED_SIGNUP_ENABLED=1`, `META_APP_ID`, `META_EMBEDDED_SIGNUP_CONFIG_ID` and `META_CLOUD_APP_SECRET`, all under your own Meta app. The first connection takes two starts: connect the number with the default transport, then restart with `WHATSAPP_TRANSPORT=meta-cloud`, because the runtime reads its Meta settings only at startup. Steps: [Onboarding, Embedded Signup](../ONBOARDING.md#connecting-the-number-from-the-cockpit-instead-embedded-signup-901).

**Safety.** Off by default. The browser never sees the token, only the IDs. Popup results are read only from facebook.com windows over https. The dashboard's Content Security Policy allows Meta's SDK and frames only while the feature is on. A token in the environment always wins; an environment ID for a different number keeps the saved token out.

**Not proven.** Tested with placeholder Meta values and a fake Graph API only. Before turning it on for a customer, run it once with a real Meta app.

Code: `src/server/meta-embedded-signup-routes.ts`, `src/transport/meta-cloud-config.ts`, `src/server/dashboard-secure-headers.ts`, `ui/src/components/MetaEmbeddedSignupPanel.tsx`. Tests: `tests/meta-embedded-signup-routes.test.ts`, `tests/meta-cloud-config.test.ts`, `tests/dashboard-secure-headers.test.ts`, `ui/tests/meta-embedded-signup-ui.test.mjs`. Issue #901.

## 2. Scoped client tokens

**What changed.** Settings → Data & privacy → **Tokens for other devices and apps** lets the owner issue a token for a second phone, a CLI on another machine or an integration, with only the scopes it needs: `read`, `drafts`, `send`, `settings` or `admin`, and an optional expiry. The secret is shown once. Revoking is immediate, and every create and revoke goes to the audit chain without the secret. The owner token stays the break-glass key.

**Safety.** Every dashboard route maps to one scope or to none. A route segment that nobody classified refuses every client token, and a test fails the build when a registered route is left unclassified. Tokens work over HTTPS or from the same machine.

Code: `src/security/client-token-scopes.ts`, `src/security/client-token-store.ts`, `src/server/client-token-routes.ts`, `ui/src/components/ClientTokensPanel.tsx`. Tests: `tests/client-token-route-coverage.test.ts` and the client token suites. Issue #1112.

## 3. Installable cockpit and device notifications

**What changed.** The cockpit ships a web app manifest and a service worker, so a browser can install it as an app. Settings → General → **Notifications on this device** turns on local alerts per kind: drafts waiting, calls, handoffs and connection problems. All kinds are off until the owner turns one on, and permission is asked only from that switch. A click opens the conversation or the connection page the alert is about.

**Safety.** An alert says what kind of thing happened and never carries customer text, names or phone numbers. Each event alerts once, at most five per minute. These are local notifications while the cockpit is open or installed; there is no server push.

Code: `ui/src/pwa/`, `ui/public/manifest.webmanifest`, `ui/src/components/DeviceNotificationsSection.tsx`. Issue #1058.

## 4. Replies that look human

Settings → AI assistant now groups the timing of automatic replies:

- **Wait before replying (minimum and maximum, seconds):** a random wait in that range before each automatic reply; thinking time counts toward it. `0/0` replies at once, as before. If the customer writes again or the owner replies during the wait, the pending reply is cancelled. The wait counts from the first unanswered message.
- **Honest typing:** on Baileys, "typing" shows for the planned wait before each bubble. With a reply delay set, typing also stops showing while the model works, so the customer sees it only right before the reply; with `0/0` it starts as the message arrives, as before.
- **Wait while the customer types**, and **Online presence** (always online, or online only while replying, Baileys only).
- **Voice note replies:** only when the customer asks, or whenever the customer sends a voice note. Links, numbers and codes follow the voice note as text, and long replies stay text.

Never claiming to be human is unchanged: replies that do are held as owner drafts. Issue #1040 tracks the remaining ideas.

## 5. MCP tool profiles

**What changed.** A standalone MCP runner can serve a named bundle instead of the whole catalog: `MCP_TOOL_PROFILE=core` (20 chat, draft and status tools), `support`, `sales` or `readonly`; unset or `full` keeps every tool. A tool outside the profile is not listed and is refused like a name that does not exist. Integrations → MCP shows every profile with its tool count and marks the one the environment selects, with a warning when the value is unknown. In the same issue, voice notes that arrive with chat history on Baileys are no longer downloaded or transcribed, so a history sync spends nothing on them.

**Safety.** A profile only removes tools; approvals, the trifecta tiers and the send ledger still apply inside it. An unknown name stops the runner at start. An attached session keeps the tools its attach grant gives it.

Details: [MCP system](../MCP_SYSTEM.md). Code: `src/mcp/tool-profiles.ts`, `src/server/mcp-tool-profile-routes.ts`, `ui/src/components/McpToolProfilesPanel.tsx`. Issue #1056.

## 6. Private CLI reads

- `chats list`, `chats search` and `messages search` mask chat ids and names that are only a phone number; `--show-phones` shows them. Message text is not masked, so an excerpt can still hold a number someone typed. `messages search --raw` prints whole message texts instead of excerpts and warns on stderr.
- `inspect dossier --chat <id>` or `--phone <number>` prints one contact's stage, facts and commitments from a private copy of the data. The contact's id is masked unless `--show-phones`; facts, commitments and notes are printed as stored. Each read is audited.
- `contact export` refuses to write inside the data directory, symlinks included, so a backup or restore never carries an export.

Issue #1060.

## 7. Interface listings and removed-entry report

`docs/architecture/interfaces/` lists the CLI commands, HTTP routes and MCP tools, generated from the source. `bun run interfaces:check` fails when a listing is stale and CI runs it; `bun run interfaces:write` regenerates. `bun run interfaces:breaking` lists the entries a branch removes compared with `origin/main`, and CI prints that list in the job summary of every pull request without failing. Every CLI command needs a help line. Details: [interface listings](../architecture/interfaces/README.md). Issue #1061.

## 8. Provider checks without real keys

`tests/provider-dummy-credential-rehearsal.test.ts` builds the OpenAI-compatible and Claude providers from environment variables with placeholder keys and sends a request through the real HTTP path to a local stand-in server. It checks the URL, the auth header, the request body and the parsed reply without calling a paid API. The real-key run stays opt-in: `LIVE_PROVIDER_TESTS=1 bun test tests/live-provider-verification.test.ts`, which reads keys from `.env` or `LIVE_ENV_FILE` and skips any provider whose keys are missing. Issue #718.
