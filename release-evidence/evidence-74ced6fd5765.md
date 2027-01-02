# Release evidence at 74ced6fd5765

Commit `74ced6fd5765fb5e9668b3f1c06d59f7aecef797`, generated 2027-01-02T07:04:08.844Z by `bun run release:evidence`.

**Valid evidence, but release-blocking items are open.**

## Problems

None.

## Required checks on this commit

| Check | Result |
| --- | --- |
| Run Unit, Integration &amp; UI Quality Gates | success |
| Typecheck and Lint (blocking) | success |
| TruffleHog Secret Scanning | success |
| Qlty Code Quality Gate | success |
| TypeScript, Oxlint &amp; UI Gate | success |
| Repository Dependency Security Audit | success |
| Analyze javascript-typescript | success |
| Analyze python | success |
| Verify Documentation Integrity | success |

## Open issues and pull requests

| Item | Kind | Bucket | Reason |
| --- | --- | --- | --- |
| #194 Operate WhatsApp Agent through a single authorized runtime with durable, scoped capabilities and safe extension workflows | issue | release-blocking | The parent outcome closes only on the owner's sign-off of a release-evidence bundle. |
| #1168 chore(release): G34 exact-commit release evidence for v1.13.1 | pr | deferred | The evidence pull request itself; merging it records the owner sign-off for G34. |
| #1184 Account hygiene tools: WhatsApp privacy settings and blocklist (owner-only) | issue | deferred | Inspiration backlog item (privacy settings and blocklist tools) opened after 1.13.0 was cut; planned for a later release. |
| #1185 Chat-state management via chatModify: archive, mute, pin, star, mark-unread, per-chat disappearing | issue | deferred | Inspiration backlog item (chat-state management) opened after 1.13.0 was cut; planned for a later release. |
| #1186 Send contact cards (vCard) and event cards through SendLedger | issue | deferred | Inspiration backlog item (contact and event cards) opened after 1.13.0 was cut; planned for a later release. |
| #1187 Name-resolution provenance: return name plus its source, never render a fake +&lt;lid&gt; | issue | deferred | Inspiration backlog item (name-resolution provenance) opened after 1.13.0 was cut; planned for a later release. |
| #1188 Group-metadata cache: audit send path, then one shared RAM-only TTL cache | issue | deferred | Inspiration backlog item (group-metadata cache) opened after 1.13.0 was cut; planned for a later release. |

## Status facts

Fresh: docs/IMPLEMENTATION_STATUS.md matches the facts collected at this commit

## Rollback

- `src/persistence/backup.ts`: present
- `src/persistence/install-drills.ts`: present
- `src/persistence/second-owner-drill.ts`: present
- `src/accounts/account-migration.ts`: present
- `tests/backup-restore.test.ts`: present
- `docs/runbooks/install-upgrade-rollback-drills.md`: present
- `docs/runbooks/account-migration-cutover.md`: present

## Pilot scope and live claims

Pilot: Synthetic evidence only. A live pilot is a follow-up gate: it starts only after bun run cli pilot-check passes and the owner signs off, and live claims wait for its evidence. Approved: no.

No live claims: this bundle is synthetic evidence only.

## Sign-off

Pending: the owner signs off by approving and merging the pull request that carries this bundle. This generator never signs off and never releases.
