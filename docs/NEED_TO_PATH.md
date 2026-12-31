# Need-to-path table (#227)

Each row names a need, where to go for it, and what proves it works. A
claim here links its evidence on the same line, or says "not measured".
The product is installed and run for each customer by us, so every path
starts from a source checkout or the container image (see
[supported artifacts](SUPPORTED_ARTIFACTS.md)).

## Install, upgrade and recover

| Need | Path | Evidence |
| --- | --- | --- |
| Install and check a new setup | [Onboarding, install and check](ONBOARDING.md#2-install-and-check), then `bun run cli doctor` | [clean-install drill](runbooks/install-upgrade-rollback-drills.md#what-each-drill-proves) |
| Run it in a container | [Deployment](../DEPLOYMENT.md#run) | [Supported artifacts](SUPPORTED_ARTIFACTS.md): data path only, image boot not checked in CI |
| Upgrade without losing data, or roll back | [Operator rollback procedure](runbooks/install-upgrade-rollback-drills.md#operator-rollback-procedure-real-upgrades) | [upgrade and rollback drills](runbooks/install-upgrade-rollback-drills.md#what-each-drill-proves) |
| Recover after a crash | [Crash recovery](runbooks/install-upgrade-rollback-drills.md#crash-recovery-real-crashes) | [crash drill](../src/persistence/crash-drill.ts) |
| Stop a second copy from taking over | Nothing to set up: the session lock refuses it | [second-owner drill](../src/persistence/second-owner-drill.ts) |
| Back up and restore | `bun run cli backup`, `bun run cli restore` ([backup and restore](persistence-ownership.md#backup-and-restore)) | [backup and restore tests](../tests/backup-restore.test.ts) |
| Move an install into its own account | [Account migration and cutover](runbooks/account-migration-cutover.md) | [migration tests](../tests/account-migration.test.ts) |
| Decide whether a pilot can start | `bun run cli pilot-check --out <folder> --signoff "<name>"` ([pilot gate](runbooks/account-migration-cutover.md#pilot-gate)) | [pilot gate tests](../tests/pilot-gate.test.ts) |

## Connect and operate

| Need | Path | Evidence |
| --- | --- | --- |
| Link WhatsApp through Baileys | [Onboarding, Baileys](ONBOARDING.md#baileys-default) | Live pairing is not measured here ([what is not proven](ONBOARDING.md#9-what-is-not-proven-here)) |
| Use Meta's Cloud API | [Onboarding, Meta Cloud API](ONBOARDING.md#meta-cloud-api) and [the adapter](meta-cloud-api-adapter.md) | Live Graph API traffic is not measured here ([what is not proven](ONBOARDING.md#9-what-is-not-proven-here)) |
| Let the owner connect a Meta number from the cockpit | [Onboarding, Embedded Signup](ONBOARDING.md#connecting-the-number-from-the-cockpit-instead-embedded-signup-901) | [resolver tests](../tests/meta-cloud-config.test.ts) and [route tests](../tests/meta-embedded-signup-routes.test.ts) with placeholder values; a real Meta app is not measured |
| Approve a new device pairing for an account | `POST /api/accounts/<id>/pairing-grant` ([cutover runbook](runbooks/account-migration-cutover.md#3-cut-over)) | [pairing grant tests](../tests/account-lifecycle-aliases.test.ts) |
| Connect an AI assistant over MCP | [Onboarding, connect an AI assistant](ONBOARDING.md#7-connect-an-ai-assistant-optional) and [the MCP catalog](MCP_SYSTEM.md#tool-catalog-by-functional-domain) | [MCP contract inventory](architecture/mcp-contract-inventory.md) |
| Export or erase one contact's data | `bun run cli contact export`, `contact delete` ([one contact's data](persistence-ownership.md#one-contacts-data)) | [data-subject tests](../tests/data-subject.test.ts) |
| See what is built and what is not | [Implementation status](IMPLEMENTATION_STATUS.md) | Regenerated and checked by `bun run docs:verify` |

## Measured comparisons

Only measured numbers appear here. Each line links the measurement.

- MCP `tools/list` payload in full mode is 248 tools and 155,149 bytes ([discovery benchmark](architecture/discovery-baseline-207.md#toolslist-payload-per-permitstool-scope-state)).
- In read-only mode the same list is 115 tools and 59,761 bytes ([discovery benchmark](architecture/discovery-baseline-207.md#toolslist-payload-per-permitstool-scope-state)).
- With the reader allowlist it is 8 tools and 10,275 bytes ([discovery benchmark](architecture/discovery-baseline-207.md#toolslist-payload-per-permitstool-scope-state)).
- Byte counts are exact; token figures in that report are chars/4 estimates, and provider-reported tokens are not measured.
- Paging the tool list stays off: live-model task success under paging is not measured, so the no-regression bar is not met ([verdict](architecture/discovery-baseline-207.md#verdict)).

## Not claimed

Hosting cost, memory use, setup time and token savings are not measured,
so this documentation makes no claim about them.
