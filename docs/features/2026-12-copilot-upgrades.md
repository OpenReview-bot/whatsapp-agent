# Copilot upgrades (December 2026)

This document covers one batch of changes to the WhatsApp copilot ("Yahya", a senior account manager persona). Each section says what changed for the owner, how it works, where the code is, and how it is tested.

| # | Change | Owner-visible effect |
| --- | --- | --- |
| 1 | [One model for everything](#1-one-model-for-everything) | The model chosen in Settings answers customers, the team and the CEO |
| 2 | [Voice notes over the Gemini API key](#2-voice-notes-over-the-gemini-api-key) | Voice replies work with a plain API key, in a configured voice profile |
| 3 | [Replies split across several bubbles](#3-replies-split-across-several-bubbles) | An approved draft is sent as separate WhatsApp messages, in order |
| 4 | [Reminders the assistant starts with the CEO](#4-reminders-the-assistant-starts-with-the-ceo) | "Remind me Thursday at 2" becomes a message the assistant sends on time |
| 5 | [Team roster: who they are and what they own](#5-team-roster-who-they-are-and-what-they-own) | Each member has a responsibilities description; members can be edited |
| 6 | [In-app confirmation dialogs](#6-in-app-confirmation-dialogs) | No more browser `confirm()` popups; one accessible dialog everywhere |
| 7 | [Local single-user setup fixes](#7-local-single-user-setup-fixes) | QR-paired sessions, local owner mode, and test isolation work out of the box |

Database change: the executive SQLite store moves from schema version 5 to 7 (migrations 6 `ceo_reminders` and 7 `roster_context`). Both are additive.

---

## 1. One model for everything

**Before.** The model picked in Settings → Models answered only ordinary customer turns. The turn router sent other turns to other models: disputes to `gemini-4-carbon`, greetings to `gemini-4-hydrogen`, media to `gemini-4-neon`. Other features each had their own default, usually `gemini-4-argon`: the CEO command router, team follow-ups, reflection, the planner, the sales agent and web search. If the API key could not use one of those models, that feature failed while the rest worked. This happened in practice: `gemini-4-argon` returns 404 for new API-key users.

**Now.** The persona model from Settings is the only text model:

- `GeminiClient.setUnifiedModel(resolver)` takes a function that returns the current Settings model. `generateContent` uses that model whatever a caller passed as `options.model`. It reads the resolver on every call, so a change in Settings applies at once, without a restart.
- A `thinkingConfig` that a caller chose for a different model is dropped rather than sent to a model that may not support it.
- `orchestrateModel` still classifies each turn (trivial, standard, complex, multimodal) and still sets the thinking level from that tier, but `selectedModel` and the fallback chain always come from the Settings model. The routing reason says so, for example `High-stakes or dispute signals detected; answered by the Settings model gemini-4-neon`.
- The resolver is wired in all three composition roots: `src/index.ts` (server), `src/mcp/cli.ts` (MCP) and `src/cli.ts` (CLI).

Not affected: text-to-speech keeps its own voice model (for example `gemini-3.8-flash-tts`), because it is a separate audio model.

**Safety net.** A `404` (model unavailable) now falls back along the chain for both API-key and Vertex auth, not only Vertex. `401`/`403` still fail closed and never switch models (FL-059, AGENTS.md §2). With the unified model, this fallback only matters if the chosen model itself is retired.

**Thought signatures on tool calls.** Gemini thinking models (such as `gemini-4-neon`) attach a `thoughtSignature` to each function call. When the call is sent back in history with the tool result, the signature must stay on the same part. Otherwise the API answers `400 Function call is missing a thought_signature`. The client dropped it, so every turn that used a tool, such as a catalog lookup for a price question, failed and went to human review with no reply. Now:

- `GeminiClient` returns the signature with each function call (`GeminiFunctionCall`).
- `functionCallTurn(calls)` rebuilds the model turn with the signature on each call.
- The MCP tool loop (`src/mcp/gemini-tool-adapter.ts`) and the bounded planner (`src/agent/bounded-planner.ts`) both use it.

**Code.** `src/ai/gemini-client.ts`, `src/ai/model-orchestrator.ts`, `src/mcp/gemini-tool-adapter.ts`, `src/agent/bounded-planner.ts`, `src/index.ts`, `src/mcp/cli.ts`, `src/cli.ts`.

**Tests.** `tests/gemini-4-models.test.ts` covers the signature round trip; that test fails without the fix. It also covers the unified model: it overrides the caller's model, follows Settings changes and drops a mismatched thinking config. It also covers 404 fallback on the API key and no switch on 403. `tests/model-orchestrator*.test.ts` now expect the Settings model for every tier.

---

## 2. Voice notes over the Gemini API key

**Before.** Gemini TTS worked only through Vertex AI (`gcloud` credentials). With `GEMINI_PROVIDER=api_key`, voice replies fell through to an error.

**Now.**

- `VoiceSynthesizer` accepts `provider: 'vertex' | 'api_key' | 'auto'` and `apiKey`:
  - `api_key` calls the Developer API (`generativelanguage.googleapis.com/v1beta/models/<model>:generateContent`, header `x-goog-api-key`) and requires a key.
  - `auto` tries `gcloud` first and falls back to the key.
- The Chirp fallback is skipped on the API-key route, since it needs Vertex.
- Gemini returns WAV. `ffmpeg` (with libopus) transcodes it to OGG/Opus so WhatsApp shows it as a push-to-talk voice note.
- Before speaking, text cleanup turns the bubble separator `|||` into a sentence break, so it is never read aloud.
- New endpoint `POST /api/chats/:chatId/voice`:
  - Body: `{ text, clientMutationId?, replyToMessageId? }`, where `text` is up to 2000 characters.
  - The voice note goes through the send ledger (`sourceKind: 'ui'`), so it gets the same rate limits, idempotency and audit trail as other sends.
  - Returns 503 when no synthesizer is configured.
- Voice profiles (`persona.voiceProfiles`) set the voice name, TTS model and a style prompt. Example: the `Umbriel` voice with a "confident, warm senior account manager from Cairo, Egyptian Arabic with natural English business terms" style.

**Requirements.** `ffmpeg` built with libopus on the host (`brew install ffmpeg` on macOS).

**Code.** `src/ai/voice-synthesizer.ts`, `src/index.ts`, `src/server/api.ts`.

**Tests.** `tests/voice-synthesizer.test.ts` covers the API-key route and rejects a missing key. `tests/voice-note-api.test.ts` covers the endpoint.

---

## 3. Replies split across several bubbles

**Before.** The model can mark bubble breaks with `|||`, and autopilot replies were split on them. Drafts approved from the dashboard were sent as one message, with the literal `|||` in the text.

**Now.**

- `SendIntentService.approveDraft` runs text drafts through the same `MessageSplitter` as autopilot. It splits on `|||`, then paragraphs, then sentences, with at most 3 bubbles.
- `SendLedger.approveDraft(..., parts)` inserts the parts as one ordered batch (`batchId`/`batchOrdinal`). The existing predecessor gate guarantees order:
  - Part 1 keeps the draft id as its source id, and keeps the quoted reply.
  - Later parts use source ids `<draftId>:part-N-of-M` and no quote.
- Parts are sent one after another. Sending stops at the first part that is not accepted, so a failed bubble is never followed by later ones.
- Voice drafts are not split.
- In the UI, the draft drawer (`ModeratorDrawer`) previews the bubbles as a numbered list. The edit box has a hint that `|||` starts a new bubble.

**Code.** `src/domain/send-intent-service.ts`, `src/domain/send-ledger.ts`, `ui/src/components/ModeratorDrawer.tsx`, `ui/src/index.css`.

**Tests.** `tests/draft-bubbles.test.ts` covers:

- splitting and order
- a single bubble
- edited text
- stopping after a failed part
- voice drafts that stay whole

---

## 4. Reminders the assistant starts with the CEO

**Goal.** Suppose the CEO says "tomorrow morning let's think about the new client's campaign", or "remind me Thursday at 2 to call Medhat about the payment". The assistant should bring it up at that time, without being asked again.

**How it works.**

- The CEO command router prompt (`CeoCommandHandler`) now includes:
  - the CEO's local date, time and weekday, in their configured time zone
  - the list of open reminders
  - a reminder case, in which the model returns `remindAtLocal` (`YYYY-MM-DDTHH:MM`), a topic, and the message to send later, written in the assistant's own voice
- `zonedLocalToEpoch` (`src/domain/zoned-time.ts`) converts that local time to an instant in the CEO's time zone.
- `CeoReminderStore` (`src/agent/team-coordinator/executive/ceo-reminders.ts`) keeps reminders in the `ceo_reminders` table:
  - Idempotent per source message.
  - The due time must be in the future and at most 180 days ahead.
  - At most 50 pending.
  - After 5 failed send attempts the reminder is cancelled.
- The CEO can cancel a reminder by asking; the router returns `cancelReminderId`.
- `FollowUpAutopilot.tick` (every 5 minutes) calls `deliverDueReminders`:
  - Due reminders are sent even in quiet hours, because the CEO picked the time.
  - If the CEO chat is missing, it is created in autopilot mode.
  - Sends go through the executive sender with the logical id `ceo_reminder:<id>`, so a restart never sends a reminder twice (FL-067).
- Routes:
  - `GET /api/team-coordinator/v1/executive/reminders`
  - `POST /api/team-coordinator/v1/executive/reminders/:id/cancel`
- UI: the Team Coordinator **Tasks** section shows pending reminders, each with a Cancel action (`CeoRemindersPanel`).
- The CEO phone must include its country code. A number like `01…` never matches a WhatsApp chat id, so the CEO was never recognised. The server and the UI both reject it.

**Privacy.** `ceo_reminders` is registered in the data-subject inventory (`src/persistence/data-subject/inventory.ts`).

**Tests.** `tests/team-coordinator/ceo-reminders.test.ts` (8 tests) covers:

- local-time parsing
- recording a reminder
- asking for a time instead of guessing
- cancelling on request
- one delivery under a fixed logical id
- retries up to the limit
- refusing a CEO number without its country code

 The executive schema version expectations moved to 7.

---

## 5. Team roster: who they are and what they own

**Before.** A roster member was a name, a role label and a phone number. Neither the CEO router nor the employee-reply classifier could tell which member owns ads, design or billing. A member could not be edited: changing the number created a second member.

**Now.**

- **Data.** `team_roster.context` (migration 7), up to 2000 characters. If an older database never had the roster table, the migration creates it.
- **API.** `PUT /api/team-coordinator/v1/executive/roster`:
  - Accepts `context`. Leaving it out keeps the saved text; an empty string clears it. Non-text or over-long values get a 400.
  - Sending `id` edits that member in place, including a new phone number. If the new number belongs to another member, the call is refused with that member's name.
  - Numbers without a country code are refused.
- **Assistant.**
  - `describeRosterMember` adds `responsible for: …` to each roster line in the CEO router prompt. The router is told to pick the member whose responsibilities cover the task when the CEO names an area instead of a person ("whoever runs the ads").
  - The employee-reply classifier sees the responsibilities too, so "I'm waiting on whoever does design" resolves to a member.
  - `TaskSwitchEngine.recommendAssignee` scores the responsibilities text alongside the role and aliases.
- **UI (Team tab).**
  - A "Who they are and what they own" text area with a character counter.
  - The responsibilities are shown under each member.
  - An Edit action loads a member into the form, with Save changes and Cancel edit.
  - A hint appears when a number has no country code.

**Live check.** With Gemini, a roster of Mona (media buying) and Omar (designer), and no names in the instructions:

- "Tell whoever handles the ads to send me this week's campaign report" was drafted to Mona.
- "Have whoever does design prepare 3 posts" was drafted to Omar.

**Tests.** `tests/team-coordinator/roster-context.test.ts` covers:

- save, keep and clear the context
- edit a member's number in place
- refuse a number that belongs to another member
- migrate a database from before the column existed
- the API's validation
- the prompt line and the assignee recommendation

---

## 6. In-app confirmation dialogs

**Before.** Delete and other irreversible actions used the browser's native `window.confirm()` (18 call sites). It cannot be styled or translated, and some embedded browsers block it.

**Now.**

- `ui/src/components/confirm.ts` is a promise-based queue:
  - `confirmDialog(options): Promise<boolean>` fails closed (resolves `false`) when no host is mounted.
  - `confirmThen(options, onConfirm)` is for event handlers.
- `ConfirmHost` (`confirm-dialog.tsx`) is mounted once in `main.tsx`. It renders the existing `ConfirmAction` dialog, which now supports a description and a `danger` tone. The dialog keeps `role="dialog"`, `aria-modal`, focus handling and Escape to cancel (AGENTS.md §4).
- All 18 call sites are replaced. They are in the CRM hub, Brand Brain, CEO command panel, project libraries, enrollment requests, grant availability and the decision queue.
- `no-alert: error` in both oxlint configs keeps native popups from coming back.

**Tests.** `ui/tests/confirm-dialog.test.ts` covers:

- failing closed with no host
- one request shown at a time
- running the action only after confirmation
- cancelling pending requests on unmount

---

## 7. Local single-user setup fixes

These came up while setting the app up on a single machine.

- **QR-paired sessions read as unpaired.** Baileys sets `creds.registered = true` only on the phone-code pairing path. A QR pairing leaves it `false` and saves the identity in `creds.me.id`. `isPairedCreds` (`src/transport/paired-creds.ts`) accepts either signal, so a QR-paired account is recognised as the receiving account. This does not change the FL-055 rule against flushing credentials.
- **Local owner mode.** `AGENT_LOCAL_OWNER=true` is honoured only with no `AGENT_DASHBOARD_TOKEN`, which keeps the server on loopback. It lets same-origin requests act as the owner, so Customization and Brand Brain work without a token. The cross-origin guard still refuses mutations from other sites. The setting is documented in `.env.example`.
- **WhatsApp's own service chat.** `0@s.whatsapp.net` posts the "Welcome to WhatsApp Business" and security notices. Its messages are stored so the owner sees them. It gets no reply job, follow-up or broadcast tracking, and is excluded from broadcast audiences (`src/transport/service-chats.ts`, `broadcast-store.ts`).
- **MCP channel message.** When the main app already owns the WhatsApp session, the stand-alone MCP server now explains this. It suggests connecting to the app's `/mcp` endpoint instead, or `MCP_WHATSAPP_CHANNEL=none` for read-only tools.
- **Test isolation.** The test preload removes owner tokens, `AGENT_LOCAL_OWNER` and Gemini keys loaded from a developer `.env`. Before this, a local `.env` turned open-local API tests into 401s and could let a real key reach the network.

**Tests.** `tests/paired-creds.test.ts`, `tests/capability-local-owner.test.ts`, `tests/service-chats.test.ts` and the updated `tests/broadcast-system.test.ts`.

---

## 8. CEO and team chats on WhatsApp's hidden IDs, and follow-ups that keep going

These came up when the CEO used the assistant to follow up with a team member. Each problem, its cause and its fix are described in [2026-12-team-follow-up-fixes.md](./2026-12-team-follow-up-fixes.md).

- **LID senders are matched to their phone.** WhatsApp can deliver a chat from an `@lid` id with no phone attached, so the CEO went unrecognised and was answered by the customer lane. `canonicalizeJid` (`src/transport/whatsapp-socket.ts`) now uses, in order: the phone in `key.remoteJidAlt` / `key.participantAlt`, the stored LID mapping, Baileys' `lidMapping.getPNForLID`, and finally `getLIDForPN` for the CEO and roster phones (at most once a minute, up to 60 phones). The pairs are cached both ways.
- **One chat per person.** When a phone chat arrives for which an older `@lid` chat exists, `mergeChat` (`src/domain/db.ts`) moves its messages, drafts and contact memory into the phone chat in one transaction and removes the duplicate. Send intents and inbound jobs stay as audit records.
- **Names in any language.** Roster lines carry the member id (`[id: …]`) and the CEO router returns `rosterMemberId`, so "ممدوح" resolves to the roster member "mamdouh". The name match remains the fallback.
- **The CEO hears the first answer.** The first reply on a follow-up the CEO asked for is sent to the CEO right away, even when the policy would keep it for the digest. Later progress updates still go to the digest, and `digest_only` still sends nothing right away.
- **The assistant answers the team member.** In direct mode, `composeEmployeeFollowUp` (`employee-follow-up.ts`) writes a short reply: it acknowledges, confirms an agreed time, and, when asked, says who it is (the persona name, working with the CEO). It promises nothing on the CEO's behalf, skips acknowledgements, and sends with the deterministic id `employee_followup:<chat>:<message>`. Approval mode stays silent toward the team.
- **Introductions.** Roster members the assistant has never written to are flagged in the router prompt, so the first message introduces the assistant.
- **Holding the team to their word.** A later deadline than the one committed to is escalated to the CEO for a decision (`deadline_extension`), and the original deadline stands until they approve. A request for the CEO's answer is escalated too (`asks_ceo`). The assistant pushes back on slips and vague answers, and a question with no task news (`no_task_news`) no longer clears the deadline.

**Tests.** `tests/lid-chat-merge.test.ts`, the LID cases in `tests/bounded-caches.test.ts`, the roster-id case in `tests/team-coordinator/ceo-command-handler.test.ts`, and the follow-up cases in `tests/team-coordinator/employee-reply-triage.test.ts`.

---

## Verification

Run on macOS with Bun 1.4.4 and Node 26:

| Command | Result |
| --- | --- |
| `bun run test` (parallel) | 2519 pass, 0 fail |
| `bun run typecheck` | pass |
| `bun run lint:ts` | pass |
| `cd ui && bun run build` | pass |
| `cd ui && bun run test:ui` | 134 pass, 0 fail |

Checked by hand in the running app:

- the in-app delete dialog (Escape cancels, Delete deletes)
- adding and editing a roster member with responsibilities
- a voice note delivered to WhatsApp
- the CEO reminder router and the responsibilities-based routing, run against Gemini with nothing sent
- customer turns answered by the Settings model
