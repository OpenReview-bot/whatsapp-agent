# Failure Lesson: FL-057: Baileys Offline Batch Truncation & Silent Inbound Message Stalls

## Context

Baileys v7 (`@whiskeysockets/baileys@^7.0.0-rc14`) WhatsApp socket transport (`src/transport/whatsapp-socket.ts` and `patch-baileys.mjs`) running in `whatsapp-agent` with accumulated offline notifications (`count > 100`, e.g., 435 items).

Additional evidence: #188 `4a789ba1` drained the full `offline_preview` count in `patch-baileys.mjs` (`Math.max(100, count)`) instead of capping at 100, and kept Baileys Pino logging at `warn`, after the capped drain stalled real-time inbound delivery.

## What happened

Encountered failure during active execution turn.

## Observable symptom

Incoming WhatsApp messages did not appear in real time while the socket was connected (only arriving after a server restart + 30-second delay), while outbound sends succeeded and `Buffer timeout reached, auto-flushing` occurred without `CB:ib,,offline`.

## Impact

Engineering toil, broken contracts, or potential silent regression.

## Incorrect assumption

Assumed default framework handling without verifying physical constraints.

## Root cause

**Confirmed**. In `@whiskeysockets/baileys` `Socket/socket.js`, the `CB:ib,,offline_preview` handler hardcodes `offline_batch` `count: '100'`. When more than 100 offline items are queued (e.g., 435 notifications/messages), only 100 are drained; `CB:ib,,offline` never arrives, `makeEventBuffer` stalls for 30s until `Buffer timeout reached, auto-flushing`, and WhatsApp withholds real-time inbound pushes behind the undrained offline queue. Additionally, `pino({ level: 'silent' })` in `src/transport/whatsapp-socket.ts` hid Baileys warnings and buffer timeouts.

## Why the architecture allowed it

System lacked mechanical compile-time or preflight boundary validation.

## Fix

1. Extended `patch-baileys.mjs` to patch `Socket/socket.js` so `CB:ib,,offline_preview` responds with `count: String(Math.max(100, Number(getBinaryNodeChild(node, 'offline_preview')?.attrs?.count || 100)))`, draining the entire offline queue in one shot so `CB:ib,,offline` fires immediately.
2. Updated `src/transport/whatsapp-socket.ts` to default Pino logging to `process.env.BAILEYS_LOG_LEVEL || 'warn'` (instead of `'silent'`) and log skipped `messages.upsert` entries that lack `raw.message` (`stubType`).
3. Baileys 7.2.x (#400) fixed the truncation upstream: `requestOfflineBatch` requests `OFFLINE_BATCH_SIZE` (100) at a time, `noteOfflineStanza` re-arms the next request as offline stanzas arrive, a failed request retries while the catch-up is active, and only the `CB:ib,,offline` end marker stops the loop — so any `offline_preview` count drains in `ceil(count / 100)` requests. The dynamic-count rewrite was retired; `patch-baileys.mjs` now guards the loop's presence (fail-loud) and `verifyOfflineDrain` in `src/doctor.ts` re-checks it at runtime.

## Verification

```bash
bun test tests/patch-baileys.test.ts tests/whatsapp-lifecycle.test.ts
```

## Prevention rule

- **Rule**: "Always drain the full `offline_preview` count: on Baileys ≥7.2 the upstream `requestOfflineBatch` loop does this, and `patch-baileys.mjs` plus `verifyOfflineDrain` must keep failing loudly if that loop disappears (the pre-7.2 dynamic-count patch is the fallback shape); never set Baileys' Pino logger to `'silent'` in production/dev without a `warn` default and stubbed-message logging."
- **Enforcement Level**: Mandated in `AGENTS.md` and enforced via automated test or hook.

## Reusable lesson

Apply single-source invariant validation and physical runtime guards.

## Related code

- `patch-baileys.mjs`
- `src/transport/whatsapp-socket.ts`

## Related tests

- `tests/patch-baileys.test.ts`
- `tests/whatsapp-lifecycle.test.ts`

## Status

Resolved
