# FL-081: State Advanced on an Attempt Instead of a Confirmed Delivery

## Context
The executive follow-up loop and its escalation logic: `src/agent/team-coordinator/executive/followup-autopilot.ts`, `ceo-settings.ts`, `ceo-command-handler.ts`, and the send ledger it reads in `src/domain/send-ledger.ts`. Mined from PR #326 (closes #243, landed `b0640f6`), PR #371 (landed `e6a9c79`), PR #367 (landed `856d812`) and PR #368 (landed `ec68ca6`).

## What happened
Four variants of one defect.

In direct mode `FollowUpAutopilot` caught a send error, logged it, and then ran the same state update as a successful send: `nudgeCount + 1` and the next nudge time. The fix separates the two paths and names the constant that makes retry safe:

```diff
+/** A nudge that could not be delivered is retried after this delay without counting as a nudge. */
+export const NUDGE_RETRY_BACKOFF_MINUTES = 15;
-              await this.deps.sendDirectMessage(thread.chatId, nudgeText).catch((err) => {
-                console.warn('[FollowUpAutopilot] Nudge send failed:', err);
-              });
+              try {
+                await this.deps.sendDirectMessage(thread.chatId, nudgeText);
+              } catch (err: unknown) {
+                // WA-AUDIT-03: an undelivered nudge keeps the thread due and never counts toward escalation.
+                const failures = thread.deliveryFailureCount + 1;
```

Draft tracking had the same shape at a different layer: tracking started whenever the draft was marked sent, including a message WhatsApp later reported as failed. `SendLedger.draftOutcome` now reads the retry chain:

```ts
+    // A send in the draft's retry chain that went out decides, wherever it ran.
+    // Otherwise the newest retry decides, because an older send it replaced is no longer offered.
+    const states = this.db.prepare(`
+      SELECT state FROM chain ORDER BY depth DESC
+    `).all(draftId).map((row) => readText(readRow(row), 'state'));
+    const [newest] = states;
+    if (newest === undefined) return status === 'sent' ? 'sent' : 'waiting';
+    if (states.some((state) => isSendState(state) && SENT_STATES.has(state))) return 'sent';
+    return newest === 'failed' ? 'dropped' : 'waiting';
```

In approval mode the draft was approved and sent but no follow-up thread ever started, so the employee's reply went to the customer lanes and no nudges were scheduled. And when the nudge counter ran out the CEO received "<name> did not reply after N attempts", including when the employee had replied and agreed a time that then passed.

## Observable symptom
Escalations about messages nobody received. A follow-up that silently never starts. A CEO briefing that contradicts the conversation the employee actually had.

## Impact
The escalation path is how a business chases commitments, so a false escalation spends the owner's authority on an employee who did nothing wrong, and a missing one loses a real commitment. Both damage the human relationship the feature exists to protect.

## Incorrect assumption
That recording an attempt is the same as recording a delivery, and that a draft's status field describes what happened on the transport.

## Root cause
Confirmed: the state machine advanced on intent rather than evidence. The send error path shared the success path's update, draft tracking read a status flag instead of the retry chain, and escalation facts were derived from a counter rather than from the follow-up record.

## Why the architecture allowed it
The autopilot owned both the send and the bookkeeping in one function, so the catch block was the natural place to keep the counter moving. The send ledger recorded every attempt with its own row, but nothing in the executive layer read the chain, so the cheapest available signal was the draft status.

## Fix
1. In direct mode, a nudge counts only when it was delivered; a failed send keeps the count, records `deliveryFailureCount` and `lastDeliveryError`, retries after `NUDGE_RETRY_BACKOFF_MINUTES`, and the CEO follow-up list shows a "Follow-up not delivered xN" badge on that thread. (Exception: in approval mode, `deliverToEmployee` saves a draft and returns `true` before any send, so the caller increments `nudgeCount` on draft creation.)
2. `SendLedger.draftOutcome` reads the whole retry chain, newest first: any send that went out decides, otherwise the newest retry decides (in flight means wait, failed means hand the chat back to the customer lanes). Historical drafts with no send record keep using their status.
3. Tracking starts when the draft's message actually goes out, whichever route sent it (dashboard approval, MCP approval, or a late owner retry), and the thread counts from the time of the command.
4. Escalation reads the follow-up record: a missed agreed time gets one private check-in, the CEO hears of it only if no answer arrives within an hour of a time the employee could answer, and repeated slips stop after two private check-ins.

## Verification
- `bun test --parallel tests/team-coordinator/followup-autopilot-nudge-delivery.test.ts tests/team-coordinator/approval-mode-tracking.test.ts tests/team-coordinator/escalation-facts.test.ts`
- Fail-first: with the transport failing, the baseline escalates after N attempts; the fixed tree keeps the count and surfaces the undelivered badge.
- The approval-mode test walks a draft whose first send is reported failed after being marked sent, and asserts that no tracking starts.

## Prevention rule
Advance state only on evidence of the effect: a counter that drives escalation must be incremented by a confirmed delivery read from the send ledger's retry chain, never by the attempt and never by a status flag a later event can contradict.

## Reusable lesson
Attempts and deliveries are different facts and must be stored as such. When one counter drives both retries and escalation, the retry path will eventually lie to the escalation path, and the lie is addressed to a person.

## Related code
- `src/agent/team-coordinator/executive/followup-autopilot.ts` (`NUDGE_RETRY_BACKOFF_MINUTES`)
- `src/agent/team-coordinator/executive/ceo-settings.ts`
- `src/agent/team-coordinator/executive/ceo-command-handler.ts`
- `src/domain/send-ledger.ts` (`draftOutcome`)

## Related tests
- `tests/team-coordinator/followup-autopilot-nudge-delivery.test.ts`
- `tests/team-coordinator/approval-mode-tracking.test.ts`
- `tests/team-coordinator/escalation-facts.test.ts`

## Status
Resolved
