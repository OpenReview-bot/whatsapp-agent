# FL-093: Media Bytes Without a Descriptor Lifecycle

## Context
Inbound WhatsApp media on both transports: Baileys (`src/transport/whatsapp-socket.ts`) downloaded voice notes eagerly for transcription and dropped everything else to a caption or label; Meta (`src/transport/meta-inbound-media.ts`) did the same by media id. Mined from issue #579 (Day 4 inspiration: `lharries/whatsapp-mcp` durable media descriptors).

## What happened
A customer sent a photo of a damaged item. The stored message said `📷 [صورة]` and nothing else survived: no mimetype, no size, no retrieval material, no affordance in `whatsapp_get_messages`. An external agent reading the history could see that a photo existed and had no way to fetch it. The voice-note path had the mirror problem: when the eager download failed or the bytes were pruned, no re-download path existed, because the descriptor needed to fetch again was discarded at ingest. The archive made it permanent — `sanitizeBaileysRawMessage` strips `mediaKey` before anything reaches disk, so even a replay could not recover retrieval.

## Observable symptom
Media is a dead end: agents answer about photos they cannot see, and a failed eager download is indistinguishable from media that never existed.

## Impact
Every media-bearing workflow (damage photos, payment screenshots, documents) degrades to asking the customer to describe what they already sent, and the S3 offload work (#506) has no descriptor layer to plug into.

## Incorrect assumption
That media handling ends at ingest: download what the pipeline needs now (audio for transcription), label the rest, and let the bytes go. Retrieval was treated as a transport detail instead of a durable contract between the stored message and every later consumer.

## Root cause
Confirmed: no descriptor was persisted. The transports extracted text and discarded the retrieval material (Baileys `mediaKey`/`directPath`/hashes, Meta media id) in the same step, so no surface — MCP, REST, dashboard — could offer retrieval by message reference, and no lifecycle (store → fetch → expire → re-fetch → erase) existed to be honest about.

## Why the architecture allowed it
The caption-or-label normalization made media messages indistinguishable from text downstream, so nothing downstream ever asked for the bytes. The one eager consumer (transcription) worked, which hid the missing contract from every other surface.

## Fix
1. Durable descriptors persist at ingest for both transports (`media_descriptors`, SQLite `memory.core` v8 / PostgreSQL v9): kind, mimetype, size, dimensions/duration, SHA-256, thumbnail reference, download state, and the retrieval material — without downloading bytes. Eager audio downloads seed the content-hash cache; a failed eager download leaves an `available` descriptor.
2. One retrieval service (`downloadMessageMedia`) serves MCP (`whatsapp_download_media`), REST and the dashboard viewer: cache-hit dedupe, in-flight dedupe, per-kind streaming caps, SHA-256 integrity before serving, typed failures (`not_media`, `expired`, `too_large`, `transport_unavailable`, `revoked`, `view_once`, `integrity_failed`).
3. Bytes move only through scoped, expiring, HMAC-signed references bound to one (chatId, messageId) — never host paths, never media keys or CDN URLs in results, logs or catalog events. Retrieval material is redacted from privacy exports like session keys.
4. The descriptor outlives its bytes: cache pruning flips state back to `available` for re-download while the provider serves the media (Baileys requests a re-upload first), then an honest `expired`. Deleted messages revoke their descriptors (#495 hook); view-once media refuses re-download.

## Verification
- `bun test --parallel tests/media-lazy-retrieval.test.ts tests/media-lazy-surfaces.test.ts`
- Fail-first: on the baseline no descriptor, tool or endpoint exists; after the fix, descriptor persistence, lazy fetch + cache hit, expired honesty, size bounds, reference scoping and transport parity all assert green.
- `cd ui && bun test:ui` covers the viewer affordance and expired honesty.

## Prevention rule
Media is a lifecycle, not an ingest side effect: persist the descriptor (metadata + retrieval material) separately from the bytes, fetch bytes lazily through one bounded, integrity-checked service, hand out scoped expiring references instead of paths, and keep retrieval material out of every log, export and agent-facing surface.

## Reusable lesson
When a pipeline consumes only part of an inbound payload, the discarded remainder is usually another surface's missing feature. Persist the reference that makes the payload re-obtainable, and let consumers pull bytes on demand with honest expiry — eager download is a cache seed, not the contract.

## Related code
- `src/domain/media-descriptor.ts`, `src/domain/media-descriptor-store.ts`, `src/domain/media-cache.ts`
- `src/agent/media-retrieval.ts` (`MediaRetrievalService`)
- `src/transport/whatsapp-socket.ts` (`extractBaileysMediaDescriptor`, `downloadMediaStream`)
- `src/transport/meta-inbound-media.ts`, `src/mcp/tools/media.ts`, `src/server/api.ts` (media routes)

## Related tests
- `tests/media-lazy-retrieval.test.ts`
- `tests/media-lazy-surfaces.test.ts`
- `ui/tests/media-viewer-ui.test.mjs`

## Status
Resolved
