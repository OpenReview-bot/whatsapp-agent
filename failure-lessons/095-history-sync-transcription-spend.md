# FL-095: A History Sync Transcribing Voice Notes Before Any Admission Rule

- **Origin PR:** #1144
- **Merged commit:** `d2940c6`
- **Failure Class:** Cost / Admission Before Spend
- **Truth State:** Confirmed root cause
- **Enforcement Rung:** Check
- **Primary Source:** `src/transport/baileys-inbound-parser.ts`

## Context
#1056 is the admission-before-spend slice: nothing that costs a model call should run before a rule has decided the agent will act on the message. This PR fixes one leak in the inbound path and records what the audit found around it.

## What happened
Every voice note that arrived through a history sync was downloaded and sent for transcription while the message was parsed. A first pairing or a re-sync can deliver hundreds of old voice notes, so the install paid for transcription of messages from months earlier, before any admission rule ran and before anything decided the agent would act on them.

## Observable symptom
A first pairing or a re-sync produced a burst of transcription spend proportional to the history the phone held, not to the conversation the agent was having.

## Impact
The cost of connecting an existing number scaled with the customer's archive. On a metered provider that is a bill the owner did not choose, and on a slow link it is the ingest backlog that delays the live messages behind it.

## Incorrect assumption
That parsing and spending are the same step: if a message needs a transcript to be useful, transcribe it at ingest. For a live message that holds. For history it does not, because history is read by the owner later and by the agent only if a rule picks it up.

## Root cause
Confirmed: the parser had no branch for `historical`. The voice-note path went straight from "is audio" to "download and transcribe", so the only thing standing between a history sync and a transcription call was the file-size cap.

## Why the architecture allowed it
The live path needs the transcript at ingest (the agent answers from it), and the historical path reused that code because the message shape is identical. Nothing in the parser carried the distinction that changes the economics: whether this message is one the agent is about to act on.

## Fix
1. One early branch in `BaileysInboundParser`: a historical voice note keeps its plain label (`🎵 [رسالة صوتية]`) and is neither downloaded nor transcribed. Live voice notes are transcribed exactly as before.
2. The cockpit still fetches the audio on demand when the owner plays it, so nothing becomes unreachable; only the eager spend is gone.
3. `tests/baileys-history-voice-spend.test.ts` counts downloads and transcription calls for a historical and a live voice note, and fails without the branch.

## Verification
- `tests/baileys-history-voice-spend.test.ts` (new) and `tests/whatsapp-socket-inbound.test.ts` pass.
- The audit in the pull request records the neighbouring paths it checked: the group chime-in gate decides before any job is created, and the proactive scheduler, broadcast tracking and approval-reply checks that run before the gate make no model call.

## Prevention rule
A message that arrives from history is read, not answered. Any ingest step that spends money (download, transcription, model call) must ask first whether the message is live, and a test must count the calls rather than assert a branch was taken.

## Reusable lesson
Admission before spend is a property of the ingest path, not of the agent. When the same parser serves live traffic and a bulk backfill, the distinction between them has to be an input to the spending step, or the backfill sets the bill.

## Related code
- `src/transport/baileys-inbound-parser.ts`

## Related tests
- `tests/baileys-history-voice-spend.test.ts`
- `tests/whatsapp-socket-inbound.test.ts`

## Status
Resolved
