# FL-135: Location Pins, Contact Cards and Stickers Never Stored

- **Origin PR:** #827
- **Merged commit:** `17a4896`
- **Failure Class:** Closed Enum / Silent Rejection
- **Truth State:** Confirmed root cause
- **Enforcement Rung:** Test
- **Primary Source:** `src/domain/inbound-job-ledger.ts`

## Context
`saveInboundMessageWithJob` writes an inbound message and its reply job in one transaction. The job ledger then reads the job back through `decodePayload`.

## What happened
`decodePayload` accepted only `text`, `audio`, `image`, `video`, `document` and `other`. When a customer sent a location pin, a contact card, a sticker or started a live location, reading the job back failed on the payload type, so the message was never stored.

## Observable symptom
A customer sends a location pin or a sticker and the agent behaves as if nothing arrived.

## Impact
Whole message types silently vanish. The customer's most concrete messages, a pin and a contact card, are exactly the ones with no fallback text to reconstruct them from.

## Incorrect assumption
That the set of message types is closed and known. WhatsApp adds types, and the product's own parser produces more than the ledger accepted.

## Root cause
Confirmed: the decoder's accepted-type list was narrower than the types the inbound path can produce.

## Why the architecture allowed it
The type list was written once, next to the decoder, and the inbound parser grew types without a shared definition the decoder could check against.

## Fix
1. `decodePayload` accepts every message type an inbound job payload can carry, including `location`, `contact`, `sticker` and `live-location`.
2. `tests/inbound-job-message-types.test.ts` (new, 50 lines) covers each type through the write and read-back.

## Verification
`tests/inbound-job-message-types.test.ts` exercises every type through the ledger.

## Prevention rule
A decoder and the producer that feeds it share one definition of the type set, and a type the producer can emit is never rejected on read-back.

## Reusable lesson
A closed enum on a read path turns a new input type into a silent data loss. When the producer can emit more than the consumer accepts, the consumer is the bug.

## Related code
- `src/domain/inbound-job-ledger.ts`

## Related tests
- `tests/inbound-job-message-types.test.ts`

## Status
Resolved
