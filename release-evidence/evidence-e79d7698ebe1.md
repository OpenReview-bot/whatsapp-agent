# Release evidence at e79d7698ebe1

Commit `e79d7698ebe1adb6c713d323c055a318d94e81f0`, generated 2027-01-01T08:07:48.165Z by `bun run release:evidence`.

**Invalid evidence: 9 problem(s) below.**

## Problems

- #1168 (pr) is open and unclassified
- #1178 (pr) is open and unclassified
- #1179 (pr) is open and unclassified
- #1180 (pr) is open and unclassified
- #1181 (pr) is open and unclassified
- required check "Run Unit, Integration & UI Quality Gates" is pending on e79d7698ebe1adb6c713d323c055a318d94e81f0
- required check "TypeScript, Oxlint & UI Gate" is pending on e79d7698ebe1adb6c713d323c055a318d94e81f0
- required check "Analyze javascript-typescript" is pending on e79d7698ebe1adb6c713d323c055a318d94e81f0
- required check "Verify Documentation Integrity" is missing on e79d7698ebe1adb6c713d323c055a318d94e81f0

## Required checks on this commit

| Check | Result |
| --- | --- |
| Run Unit, Integration & UI Quality Gates | pending |
| Typecheck and Lint (blocking) | success |
| TruffleHog Secret Scanning | success |
| Qlty Code Quality Gate | success |
| TypeScript, Oxlint & UI Gate | pending |
| Repository Dependency Security Audit | success |
| Analyze javascript-typescript | pending |
| Analyze python | success |
| Verify Documentation Integrity | missing |

## Open issues and pull requests

| Item | Kind | Bucket | Reason |
| --- | --- | --- | --- |
| #194 Operate WhatsApp Agent through a single authorized runtime with durable, scoped capabilities and safe extension workflows | issue | release-blocking | The parent outcome closes only on the owner's sign-off of a release-evidence bundle. |
| #592 chore(main): release 1.13.0 | pr | deferred | The 1.13.0 release pull request is on hold by the owner's word. |
| #1168 chore(release): add G34 exact-commit release evidence bundle (Draft) | pr | unclassified |  |
| #1178 feat(mcp): add direct Salla Partners MCP preset (Streamable HTTP + OAuth 2.1 PKCE) | pr | unclassified |  |
| #1179 feat(persistence): Salla SaaS control plane, config and token vault (Salla 1/4) | pr | unclassified |  |
| #1180 feat(server): Salla Easy Mode OAuth, token refresh and durable webhooks (Salla 2/4) | pr | unclassified |  |
| #1181 feat(server): Salla catalog sync, abandoned carts and COD confirmation (Salla 3/4) | pr | unclassified |  |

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

## Classification entries for closed items

Items: #718, #898, #899, #900, #901, #902, #903, #904, #905, #906, #907, #908, #909
