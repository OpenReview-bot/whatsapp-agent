# FL-078: WhatsApp Session Ownership Without a Cross-Process Guard

## Context
The Baileys transport lifecycle: `src/transport/whatsapp-socket.ts` and the credential directory it writes. Mined from PR #231 (goal G02, issue #197, acceptance criterion R01/AC-02, landed `2d8d5ac`).

## What happened
Nothing prevented two processes from opening the same WhatsApp session against the same credential directory. A second `bun run start`, a leftover dev server, or a container restart overlapping a manual run could each start a socket with the same `creds.json`. During startup and during credential writes the socket is mid-handshake, so a competing process and any destructive cleanup (logout purge, re-pairing) could race the owner.

The guard that now exists shows what the old code lacked, and how narrow the assumptions had to be to be safe:

```ts
const GUARD_DIR = '.wa-session-owner';
// Explicit local Linux filesystem types. Unknown and network filesystem
// types fail closed; Docker's local overlay and test tmpfs are supported.
const LOCAL_LINUX_FILESYSTEMS = new Set([0xef53, 0x58465342, 0x9123683e, 0x01021994, 0x794c7630, 0x2fc12fc1]);

function assertLocalFilesystem(directory: string): void {
  if (process.platform === 'linux') {
    if (!LOCAL_LINUX_FILESYSTEMS.has(statfsSync(directory).type >>> 0)) {
      throw new Error('Session ownership requires a supported local filesystem');
    }
```

## Observable symptom
Repeated session conflicts, the session dropping and re-pairing itself, and in the worst case credentials deleted while another process was writing them. The failure looked like a Baileys bug because the two processes never appear in the same stack trace.

## Impact
Loss of the paired session, which means the QR pairing flow again, plus inbound messages arriving on a socket another process has already displaced. Recovery is manual and the outage lasts until someone notices.

## Incorrect assumption
That starting the runtime twice is an operator error worth ignoring, and that a PID file is enough to detect the other owner. Stale PIDs, containers, symlinked checkouts and worktrees make PID guessing unreliable, and a lock on a network filesystem is not a lock.

## Root cause
Confirmed: ownership of the credential directory was never modelled. Nothing held an exclusive claim on it, so "one socket per session" was a convention rather than an invariant, and destructive cleanup ran without checking whether anyone else held the directory.

## Why the architecture allowed it
The transport was written for a single process, and the credential directory is a plain path inside `DATA_DIR`, so every process that starts sees the same path and no owner. There was no shared store to record a claim, and SQLite was not used for it, which is why the fix had to reach for an OS-backed lock and then justify which filesystems can hold one.

## Fix
1. `src/transport/session-ownership.ts` implements a canonical local guard backed by SQLite exclusive locking under `.wa-session-owner`, shared across processes, with no new dependency and no PID guessing.
2. The filesystem is checked first and fails closed on anything that is not a known local type, so a lock that cannot be trusted is refused rather than taken.
3. Competing startup is rejected before socket construction, including through a symlink, and destructive credential cleanup is refused while another owner holds the claim.
4. Ownership is preserved through asynchronous startup, credential writes, reconnect and teardown; an ambiguous teardown or a batched write keeps ownership rather than releasing it.
5. The guard inode survives credential deletion, including the alternate casing on case-insensitive filesystems, and the OS-backed lock is released when an owner is killed without cleanup.

## Verification
- `bun test --parallel tests/session-ownership.test.ts tests/whatsapp-lifecycle.test.ts tests/whatsapp-session-refresh.test.ts`
- The suite names each invariant it protects: `G02 exclusive canonical session ownership > rejects a competing process before socket construction, even through a symlink, while distinct sessions work`, `> preserves the guard inode when clearing credentials, including alternate casing on case-insensitive filesystems`, `> refuses to purge a nested session while preserving the child guard and credentials`, and `> releases the OS-backed lock after an owner is killed without cleanup`.
- Fail-first shape: remove the guard and the competing process starts a socket and the cleanup deletes credentials under it.

## Prevention rule
A resource that can only have one live owner must be claimed exclusively before use and released only on a proven release path; a credential directory is such a resource, and the claim must be visible across processes rather than inferred from a PID.

## Reusable lesson
Two processes and one session is a distributed-system problem even on one machine. Model the ownership in a store that already exists, prove the storage can hold a lock before taking it, and make the destructive paths (purge, re-pair) check the claim first, because that is where the damage is irreversible.

## Related code
- `src/transport/session-ownership.ts` (`GUARD_DIR`, `assertLocalFilesystem`)
- `src/transport/whatsapp-socket.ts`
- `src/index.ts`

## Related tests
- `tests/session-ownership.test.ts`
- `tests/whatsapp-lifecycle.test.ts`
- `tests/whatsapp-session-refresh.test.ts`

## Status
Resolved
