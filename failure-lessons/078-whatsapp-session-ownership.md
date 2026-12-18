# FL-078: WhatsApp Session Ownership Without a Cross-Process Guard

## Context
The Baileys transport lifecycle: `src/transport/whatsapp-socket.ts` and the credential directory it writes. Mined from closed PR #231 (goal G02, issue #197, acceptance criterion R01/AC-02).

## What happened
Nothing prevented two processes from opening the same WhatsApp session against the same credential directory. A second `bun run start`, a leftover dev server, or a container restart overlapping a manual run could each start a socket with the same `creds.json`. During startup and during credential writes the socket is mid-handshake, so the competing process and any destructive credential cleanup (logout purge, re-pairing) could race the owner.

## Observable symptom
Repeated 440-style session conflicts, the session dropping and re-pairing itself, and, in the worst case, credentials deleted while another process was writing them. The failure looked like a Baileys bug because the two processes never appear in the same stack trace.

## Impact
Loss of the paired session, which means the QR pairing flow again, plus inbound messages arriving on a socket that another process has already displaced. Recovery is manual and the outage lasts until someone notices.

## Incorrect assumption
That starting the runtime twice is an operator error worth ignoring, and that a PID file is enough to detect the other owner. Stale PIDs, containers and worktrees make PID guessing unreliable.

## Root cause
Confirmed: ownership of the credential directory was never modelled. Nothing held an exclusive claim on it, so "one socket per session" was a convention rather than an invariant, and destructive cleanup ran without checking whether anyone else held the directory.

## Why the architecture allowed it
The transport was written for a single process and the credential directory is a plain path in `DATA_DIR`, so every process that starts sees the same path and no owner. There was no shared store to record a claim, and the existing SQLite store was not used for it.

## Fix
1. `src/transport/session-ownership.ts` implements a canonical local guard backed by SQLite exclusive locking, shared across processes, with no new dependency and no PID guessing.
2. Competing startup is rejected before socket creation, and destructive credential cleanup is refused while another owner holds the claim.
3. Ownership is preserved through asynchronous startup, credential writes, reconnect and teardown; an ambiguous teardown or a batched write retains ownership fail-closed rather than releasing it.
4. The guard inode survives credential deletion, including the case-insensitive APFS alias, and pending writes are drained before automatic reconnect and logout purge.
5. Ownership is released only after an unambiguous pre-socket startup failure.

## Verification
- `bun test --parallel tests/session-ownership.test.ts tests/whatsapp-lifecycle.test.ts tests/whatsapp-session-refresh.test.ts`
- The regression starts a second owner against the same credential directory and asserts the refusal happens before the socket is created, and that a release path cannot run while another owner holds the claim.
- Fail-first shape: remove the guard and the competing process starts a socket and the cleanup deletes credentials under it.

## Prevention rule
A resource that can only have one live owner must be claimed exclusively before use and released only on a proven release path; a credential directory is such a resource, and the claim must be visible across processes rather than inferred from a PID.

## Reusable lesson
Two processes and one session is a distributed-system problem even on one machine. Model the ownership explicitly in the store that already exists, and make the destructive paths (purge, re-pair) check the claim first, because that is where the damage is irreversible.

## Related code
- `src/transport/session-ownership.ts`
- `src/transport/whatsapp-socket.ts`
- `src/index.ts`

## Related tests
- `tests/session-ownership.test.ts`
- `tests/whatsapp-lifecycle.test.ts`
- `tests/whatsapp-session-refresh.test.ts`

## Status
Resolved
