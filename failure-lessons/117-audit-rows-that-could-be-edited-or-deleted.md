# FL-117: Audit Rows Anyone Could Edit, With No Way to Notice

- **Origin PR:** #996
- **Merged commit:** `07333c3`
- **Failure Class:** Audit Integrity / Tamper Evidence
- **Truth State:** Confirmed root cause
- **Enforcement Rung:** Structure
- **Primary Source:** `src/security/audit-chain.ts`

## Context
The agent records entity changes and sensitive reads so the owner can answer who did what.

## What happened
Audit rows lived in ordinary tables, so a past row could be edited or deleted and nothing would show it. There was no way to check that the history was whole, which means the record was evidence only for as long as nobody had a reason to change it.

## Observable symptom
An audit trail that reads plausibly and cannot be shown to be intact.

## Impact
An audit record that can be rewritten silently is worse than none: it is relied on in exactly the situations where someone would want it changed, and it cannot distinguish a gap from a quiet deletion.

## Incorrect assumption
That an append-only convention in code makes a table append-only. Any path with a connection can run an update, and a missing row leaves no trace of having existed.

## Root cause
Confirmed: audit rows had no integrity structure, and no command could verify the history.

## Why the architecture allowed it
The audit tables were designed like the rest of the database, with writes going through ordinary stores and no invariant tying a row to the one before it.

## Fix
1. A new append-only audit chain in `audit-chain.sqlite`, with its own `security.audit_chain` migration stream. Each row carries the hash of the row before it.
2. Triggers refuse `UPDATE` and `DELETE` through the app's connection.
3. `verify()` walks the chain and names the first row that was edited (`hash_mismatch`), relinked (`link_mismatch`) or removed (`gap`), and `src/security/audit-chain-command.ts` exposes it as a command.
4. A change keeps only the fields that changed, redacted by field name (phone, text, message, name, address, key, token, secret).

## Verification
`tests/audit-chain.test.ts` (new, 106 lines) covers the three failure kinds and the redaction, and `tests/audit-chain-command.test.ts` (30 lines) covers the command.

## Prevention rule
An audit trail is append-only by structure, not by convention: each row links to the one before it, the connection refuses mutation, and a verify command names the first row that no longer fits.

## Reusable lesson
Tamper evidence is a property of the record's shape. If a row can be removed without anything pointing at the hole, the trail answers only the questions nobody needed to ask.

## Related code
- `src/security/audit-chain.ts`
- `src/security/audit-chain-command.ts`
- `src/persistence/sqlite/data-files.ts`

## Related tests
- `tests/audit-chain.test.ts`
- `tests/audit-chain-command.test.ts`

## Status
Resolved
