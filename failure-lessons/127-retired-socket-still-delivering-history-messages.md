# FL-127: A Retired Socket Still Delivering History Messages

- **Origin PR:** #889
- **Merged commit:** `8f5b2a5`
- **Failure Class:** Concurrency / Stale Generation
- **Truth State:** Confirmed root cause
- **Enforcement Rung:** Check
- **Primary Source:** `src/transport/whatsapp-socket-events.ts`

## Context
WhatsApp sockets come and go: a reconnect, a recycle or a disconnect retires one generation and starts another. History arrives as `messaging-history.set`, and each message is parsed asynchronously.

## What happened
The handler checked the socket generation once, at the top, and then awaited each message's parse. If the socket retired during that await, the handler still delivered the parsed message to `onMessageCallback` and counted it toward a history fetch that a newer socket may have made.

## Observable symptom
Messages from a dead socket delivered into the live pipeline, and history counts inflated by a socket that no longer exists.

## Impact
Duplicate or stale messages reach the agent, and a fetch that should be counted once is counted twice, which corrupts whatever the count gates.

## Incorrect assumption
That a generation checked before an await is still the generation after it. Every await is a point where the world can change, and the check has to be repeated on the other side.

## Root cause
Confirmed: one generation check before the loop, none after each parse.

## Why the architecture allowed it
The live `messages.upsert` handler already re-checked after its parse, so the correct pattern existed in the same file and the history path had simply not adopted it.

## Fix
1. After each parse, the handler stops when its socket generation is no longer current, so a retired socket delivers nothing more.
2. The two handlers now behave the same.

## Verification
`tests/history-backfill.test.ts` gains 12 lines covering a socket that retires during the parse.

## Prevention rule
A generation or ownership check is repeated after every await in a handler that can outlive its socket, and paths that share a concern share the check.

## Reusable lesson
Checking a condition before an await says nothing about after it. When two handlers do the same job and one guards against a stale generation, the other is a bug that has not been reported yet.

## Related code
- `src/transport/whatsapp-socket-events.ts`

## Related tests
- `tests/history-backfill.test.ts`

## Status
Resolved
