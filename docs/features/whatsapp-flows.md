# WhatsApp Flows (#900)

Slice 1 enables syncing Meta-authored WhatsApp Flows, validating their structure on import and before every send, sending published flows through `SendLedger`, and deterministically ingesting `nfm_reply` submissions into dossier, booking, or lead records without model parsing.

## Configuration

Set the default-off feature flag and kill switch in `.env`:

- `META_FLOWS_ENABLED`: defaults to off (`0`). Set to `1` to enable flow sync, sending, and `nfm_reply` ingestion on Meta Cloud API deployments. Setting it back to `0` stops sync, sending, and ingestion immediately without deleting stored flows or submission receipts.

## Capability Gate

- Meta Cloud API (`WHATSAPP_TRANSPORT=meta-cloud`) supports `flows`.
- Baileys deployments report `flows` as unavailable honestly on `GET /api/flows`, `POST /api/flows/sync`, `POST /api/chats/:chatId/flow`, `GET /api/runtime/capabilities`, and in the cockpit composer.

## Privacy & Bounds

- `nfm_reply` `response_json` payloads are capped at 16 KB, max 25 fields, key length <= 64 chars, and string value length <= 500 chars.
- Submissions route strictly using owner-configured flow mappings (`dossier`, `booking`, or `lead`), never untrusted fields inside `response_json`.
- Raw form values and `flow_token` values are never logged or stored in `meta_flow_submissions` (only field keys, counts, status, and token SHA-256 hash).
