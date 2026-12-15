# Team follow-up fixes: problems and solutions (December 2026)

These problems came up while the CEO used the assistant ("Yahya") on WhatsApp to follow up with a team member. Each entry says what the CEO saw, why it happened and what changed. The feature overview is in [2026-12-copilot-upgrades.md](./2026-12-copilot-upgrades.md).

The flow in question: the CEO asks the assistant to follow up with a roster member, and the assistant messages them. When the member replies, the reply is classified, routed (`ignore`, `digest`, `notify` or `decide`) and the follow-up thread is updated.

---

## 1. The assistant stopped answering

**Symptom.** Every turn that used a tool failed, and each message fell back to human review.

**Cause.** Gemini 3+ models return a `thoughtSignature` with each function call and reject the next request (HTTP 400) unless the signature is sent back. The client dropped it.

**Fix.** `ContentPart` and the candidate parser keep `thoughtSignature`. `functionCallTurn` (`src/ai/gemini-client.ts`) rebuilds the model turn with the signatures. `gemini-tool-adapter.ts` and `bounded-planner.ts` use it.

**Tests.** The signature round trip in `tests/gemini-4-models.test.ts`.

---

## 2. The CEO was treated as a customer

**Symptom.** The CEO asked the assistant to message Mamdouh, who is in the Team tab. The assistant asked for Mamdouh's number instead, and its replies waited for dashboard approval.

**Cause.** WhatsApp delivered the CEO's chat from a hidden `@lid` id with no phone number attached. No stored mapping existed, so the sender did not match the CEO phone. The message went to the customer lane.

**Fix.** `canonicalizeJid` (`src/transport/whatsapp-socket.ts`) resolves an `@lid` sender in this order:

1. the phone in `key.remoteJidAlt` / `key.participantAlt`
2. the stored LID mapping
3. Baileys `lidMapping.getPNForLID`
4. `getLIDForPN` for the CEO and roster phones, at most once a minute and for up to 60 phones

Each resolved pair is cached both ways. `src/index.ts` supplies the known phones.

**Tests.** The LID cases in `tests/bounded-caches.test.ts`.

---

## 3. The same person appeared in two chats

**Symptom.** After the fix above, the CEO's history sat in an `@lid` chat and new messages in a phone chat.

**Cause.** Messages stored before the fix were keyed by the LID.

**Fix.** When a phone chat arrives and an older `@lid` chat exists for it, `mergeChat` (`src/domain/db.ts`) runs in one transaction. It moves messages, drafts, folds, contact memory and the related tables into the phone chat. It combines the chat rows, keeping the real name, the later last message and the summed unread count. Then it deletes the duplicate. Send intents and inbound jobs stay as audit records.

**Tests.** `tests/lid-chat-merge.test.ts`.

---

## 4. "ممدوح" did not match "mamdouh"

**Symptom.** The CEO wrote the name in Arabic and the roster has it in English, so the assistant found nobody.

**Cause.** Roster lookup compared names literally.

**Fix.** Each roster line in the CEO router prompt carries the member id (`[id: …]`). The router returns `rosterMemberId`, matching names across languages and spellings. The handler resolves by id first, with the name match as a fallback.

**Tests.** The Arabic-name case in `tests/team-coordinator/ceo-command-handler.test.ts`.

---

## 5. After the team member replied, nothing happened

**Symptom.** Mamdouh answered that he needed three to four days and asked who was writing. The assistant did not answer him, and the CEO heard nothing until the daily digest.

**Causes.**

- Under the default `important` policy, a reply with a new time is routed to the digest. This applied even when it was the answer the CEO was waiting for.
- The employee-reply path classified and logged the reply, but never answered the employee.
- The first message to Mamdouh did not say who was writing.

**Fixes.**

- The first answer on a follow-up reaches the CEO right away. `digest_only` still sends nothing right away.
- In direct mode, `composeEmployeeFollowUp` (`src/agent/team-coordinator/executive/employee-follow-up.ts`) writes the reply to the team member. It acknowledges what they said, confirms an agreed time and answers their questions, including who is writing (the persona name, working for the CEO).
  - It is sent with the deterministic id `employee_followup:<chat>:<message>`.
  - Acknowledgements get no reply, and approval mode stays silent toward the team.
- Roster members the assistant has never written to are flagged in the router prompt, so the first message introduces the assistant.

**Tests.** "The first answer to a CEO request" and "the assistant answers the team member" in `tests/team-coordinator/employee-reply-triage.test.ts`.

---

## 6. A question wiped the agreed deadline

**Symptom.** Mamdouh asked "did you tell the CEO?". The committed deadline disappeared, and the digest said his reply was unclear.

**Causes.**

- The classifier saw only the latest message, without the conversation, and treated a question to the assistant as a progress update.
- Any `general_update` reset the thread to `replied` with no deadline.
- "اوكاي" was not recognised as an acknowledgement.

**Fixes.**

- The classifier receives the last messages of the chat. It reports `taskNews: false` for a reply that says nothing about the task, such as a question to the assistant or small talk.
  - Such a reply is routed `ignore` with reason `no_task_news`, so the digest summary stays.
  - The thread keeps its deadline, and the assistant answers the question.
- A progress update that names no new time keeps the deadline already agreed.
- "اوكاي", "اوكيه" and "okey" count as acknowledgements.

**Tests.** "A reply with no news about the task" in `employee-reply-triage.test.ts`.

---

## 7. The assistant said it had not told the CEO

**Symptom.** The assistant told Mamdouh "I haven't told the CEO yet, I'll update him". Nothing was then sent to the CEO.

**Cause.** The reply prompt did not know how the CEO would hear about the reply.

**Fix.** The reply composer is told whether the CEO was told just now or will see the reply in the follow-up summary. It never says the CEO was not told, and it never promises a separate message that will not be sent.

**Tests.** The prompt check in "a reply with no news about the task".

---

## 8. The assistant accepted a slipped deadline and kept the request from the CEO

**Symptom.** Mamdouh had committed to three to four days. He then asked for five days and asked the assistant to check with the CEO. The assistant accepted it politely, the deadline moved to the new date on its own, and the request went to the digest.

**Causes.**

- A later time was routed like any new time (`digest`) and replaced the committed one.
- A request for the CEO's decision was not recognised.
- The reply prompt asked only for a warm acknowledgement.

**Fixes.**

- **Deadline slip.** A requested time more than an hour after the committed one is a slip. It is routed `decide` with reason `deadline_extension`, and the CEO is messaged right away with both times and the decision to make. The original deadline stays on the thread until the CEO approves.
- **Questions for the CEO.** The classifier reports `asksCeo` when the employee asks for the CEO's approval, decision or answer. Such a reply is routed `decide` with reason `asks_ceo` and reaches the CEO right away, stating the question.
- **Firmer replies.**
  - The assistant is told to hold people to what they committed to: respectful, but never letting a slip, an excuse or a vague answer pass.
  - On a slip, it reminds the employee they set the first time themselves, asks what changed and what they can deliver by the original time, and says the original deadline stands. It also says the request has gone to the CEO.
  - It never answers for the CEO.
- Times in the CEO's message are written in the CEO's language (`ar-EG` for Arabic locales).

**Tests.** "A team member who moves their own deadline" in `employee-reply-triage.test.ts`.

Mamdouh's real reply was run against Gemini, with nothing sent:

- **To the CEO.** Mamdouh asks to take five days. He was committed to Thursday 17 December and now wants Saturday 19 December. The original deadline stands until the CEO approves, and the CEO is asked to decide.
- **To Mamdouh.** The assistant reminds him that he said three to four days himself. It asks what changed and what he can deliver by Thursday. It says the deadline stands and that the request has gone to the CEO.

---

## Routing reasons added

| Reason | Routing | When |
| --- | --- | --- |
| `no_task_news` | `ignore` | The reply says nothing about the task. |
| `deadline_extension` | `decide` | A later time than the one committed to. |
| `asks_ceo` | `decide` | The employee asks for the CEO's approval, decision or answer. |

## Verification

| Command | Result |
| --- | --- |
| `bun run test` (parallel) | 2519 pass, 0 fail |
| `bun run typecheck` | pass |
| `bun run lint:ts` | pass |

These were checked live on WhatsApp:

- The CEO's voice request reached Mamdouh directly.
- The duplicate chat was merged.
- The assistant introduced itself to Mamdouh.
