# Team follow-up verifier-wiring inventory (#260, slices 1-2)

Companion to `docs/adr/0001-unify-team-follow-up-systems.md`. Baseline: `main` `08d154c`.
Everything below was verified by reading the code at that baseline; file references are to
that tree.

## How team delivery is fenced today

- `SendIntentService` (`src/domain/send-intent-service.ts`) accepts an optional
  `verifyTeamDelivery`. At network start, `fenceNetworkStart` wraps it and
  `SendLedger.tryMarkNetworkStarted` (`src/domain/send-ledger.ts`) consults it only for
  `sourceKind: 'team'` intents; a missing or false verifier fails the attempt with
  `team_policy_denied` before any network marker.
- `createTeamDeliveryVerifier` (`src/agent/team-coordinator/delivery.ts`) is the fence policy:
  exact team provenance, recipient binding, and approval-digest equality against live state,
  plus an eligible non-initiating Meta reply (24h service window, release approved, opted in,
  human escalation). Template and Baileys delivery are explicitly unsupported there.
- Executive sends never meet this fence: `executive-sender.ts` queues
  `sourceKind: 'autopilot'`. Project-mode sends never reach it either: `queueTeamText` has no
  production caller, and the three `SendIntentService` constructions (`src/index.ts`,
  `src/server/api.ts`, `src/mcp/server.ts`) pass no `verifyTeamDelivery`.
- `evaluateReleaseReadiness` (`observability.ts`, `baileys_compliance_unapproved` gate) is
  referenced only by `tests/team-coordinator/ops-readiness.test.ts`.

## What this slice implements

`src/agent/team-coordinator/live-delivery.ts`:

- `createLiveTeamDeliveryReader({ authority, directory, facts, database })` — the production
  live reader for `createTeamDeliveryVerifier`. At network start it reads, from current stored
  state: approved evidence (`TeamApprovalStore.readApprovedEvidence`, added here: owner-approved,
  unrevoked, latest source revision, unexpired), enrollment and grant
  (`TeamPolicyStore.readEnrollment` / `readGrant`), the task
  (`TeamCoordinatorRepository.getTask`), and a fresh `TeamPolicy.evaluate` verdict. It returns
  live state only when the verdict is `eligible` or `approval_required`, the approval expiry
  sits inside the grant window and task deadline, and consent generation matches; the fence
  then re-checks provenance, binding, digest, and reply eligibility exactly. Any missing,
  stale, or revoked evidence reads as no delivery.
- `createProductionTeamDeliveryVerifier(deps)` — reader composed with the delivery fence; the
  value a composition root passes as `verifyTeamDelivery`.
- `TeamRuntimeFactsPort` — the host-owned facts seam (below). The reader denies when the port
  returns nothing.

Two implementation constraints worth recording:

- Stores migrate schemas on construction, so the factory constructs them once. Constructing
  them inside the ledger fence transaction collides with its write lock on the same file
  (`database is locked`, reproduced in tests).
- Team Coordinator stores require a foreign-keys-on connection
  (`requireCoordinatorForeignKeys`); the ledger's fenced handle runs with foreign keys off
  (orphan-repair invariant). The reader therefore reads through the host connection
  (`ProductionTeamCoordinatorHost.database`, same main file, foreign keys on). The fence
  transaction's write lock keeps Team Coordinator state stable across the read; the remaining
  post-fence window is the same one any verifier has.

End-to-end coverage: `tests/team-coordinator/live-delivery.test.ts` drives a real
`SendIntentService` dispatch — approved intent on an eligible Meta reply is accepted; pending
approval, revoked grant, revoked approval, Baileys transport, stale task revision, and
unavailable host facts are all denied with no network marker.

## Wiring points for slice 2 (composition-root activation)

| Wiring point | Location | State |
| --- | --- | --- |
| Pass `verifyTeamDelivery` | `src/index.ts` `SendIntentService` construction | Passed in slice 2 (lazy: set once the production host with an owner, Meta Cloud and the identity directory exist; denies otherwise) |
| Team authority | `TeamAuthority` (`policy-store.ts`): workspace, owner, coordinator, brand, transport account | Host has workspace/owner/coordinator (`ProductionTeamCoordinatorHost.dashboardOwner`, `coordinatorId`); brand and transport account are composition-root values (Meta phone number id, or the verified Baileys account) |
| Host database | `ProductionTeamCoordinatorHost.database` | Exists; pass as `database` |
| Identity directory | `recipientDirectory` in `src/index.ts` | Exists when Meta identity is configured |
| Approval routes config | `teamCoordinatorApproval` (`src/server/api.ts`) | Unconfigured in production (read scopes only) → routes answer 503; slice 2 supplies `resolveApproval`/`canDecideProject` from the same stores |
| Team intent queueing | `queueTeamText` callers | None in production; slice 3 queues from the unified executive path |
| Release readiness on live path | `evaluateReleaseReadiness` | Test-only; evaluate in the facts port / host status in slice 2 |

## Runtime-facts sources (`TeamRuntimeFactsPort`)

Facts the policy and fence need at network start, and where each can honestly come from.
"Missing" means no production source exists today; slice 2 must build it or the maintainer
must rule it out of the policy. Nothing here may be defaulted to a permissive value.

| Fact | Candidate source | State |
| --- | --- | --- |
| `delivery.transport`, `transportAccountId` | Composition root (`metaConfig.phoneNumberId` / Baileys verified account) | Derivable |
| `delivery.lastInboundAt`, `initiating` | `InboundJobLedger` provenance (same pattern the interactive-transport wiring in `src/index.ts` uses to prove a Meta inbound) | Implemented (slice 2) |
| `chatMode` | The enrolled member chat's `agentMode` (`memoryStore.getChat`) | Implemented (slice 2); an unknown chat denies |
| `policyRevision` | Grant's stored `policyRevision` (reader already takes it from the grant) | Implemented |
| `projectMode` | `tc_runtime_controls.project_mode` | Implemented (slice 2); defaults to `shadow` |
| `risk` | `tc_runtime_controls.risk` | Implemented (slice 2); defaults to `sensitive` |
| `usedActions` | `countTeamActions`: team send intents of the project that reached a used state | Implemented (slice 2) |
| `paused` | `tc_runtime_controls.paused` | Implemented (slice 2) |
| `delivery.releaseApproved` | `tc_runtime_controls.release_approved_at`, set by the owner | Implemented (slice 2); absent means no |
| `delivery.recipientOptIn` | `tc_recipient_opt_ins`, per project and contact | Implemented (slice 2); absent means no |
| `delivery.humanEscalation` | `tc_runtime_controls.human_escalation_ready` | Implemented (slice 2); defaults to no |
| `delivery.approvedTemplate` | Template eligibility machinery exists for proactive sends (`verifyTemplateEligibility`) | Reported `false`; team template sends stay out of the fence's scope |

Baileys eligibility: the fence and `TeamPolicy.transportEligible` are Meta-only. Extending
either to Baileys belongs with #257's account-level outbound gate (budget, warm-up, auto-pause);
until then `baileys_compliance_unapproved` remains the correct default for team sends.

## What slice 2 implements

Decision: ADR-0001 Option 1, fail-closed fact sources. `src/agent/team-coordinator/runtime-facts.ts`:

- `TeamRuntimeControlsStore` keeps per-project owner controls (`tc_runtime_controls`) and
  recipient opt-ins (`tc_recipient_opt_ins`). Every value starts closed: shadow mode,
  sensitive risk, not paused, no release approval, no escalation, no opt-in.
- `createTeamRuntimeFactsPort` reads those controls, the enrollment binding, the chat mode and
  the newest proven Meta inbound at network start. Any thrown read returns no facts, which
  denies the send.
- `src/index.ts` passes the verifier only when the production host has an owner and a
  coordinator, transport is Meta Cloud, and the identity directory exists. No production
  caller queues team intents yet (slice 3), so this activation is inert until then.

Coverage: `tests/team-coordinator/runtime-facts.test.ts` drives real dispatches through the
real port: denied by default, delivered once every control is on, and denied again by a pause,
a revoked opt-in, a missing release approval, an employment risk, or a closed 24h window.

## Dead / test-only module inventory

Method: static import reachability from production entries (`src/index.ts`, `src/server/api.ts`,
`src/mcp/server.ts`, `src/cli.ts`, `src/doctor.ts`), following `from '...'` and dynamic
`import('...')` relative specifiers. Guarded by
`tests/team-coordinator/module-inventory.test.ts`, which fails if the unreachable set drifts.

Project-mode modules unreachable from production (15 after the slice-4 review), marked
`@experimental`:

- Activation cluster: `activation.ts`, `activation-contracts.ts`, `activation-schema.ts`
- Dependency cluster: `dependency.ts`, `dependency-contracts.ts`, `dependency-schema.ts`
- Learning: `learning/evaluator.ts`, `learning/memory-policy.ts`, `learning/reflection.ts`,
  `learning/retrieval.ts`
- Playbooks: `playbooks/amendments.ts`, `playbooks/distiller.ts`, `playbooks/runner.ts`,
  `playbooks/triggers.ts`
- `observability.ts`

### Slice 4 keep/drop review (#260)

| Module | Decision | Reason |
| --- | --- | --- |
| `dialogue.ts`, `dialogue-interpretation.ts` | Dropped | Project-mode member dialogue; the live executive path already parses CEO commands (`command-parser`) and triages employee replies (`reply-triage`, `reply-classifier`). |
| `scheduler.ts`, `scheduler-calendar.ts` | Dropped | Project-mode checkpoint scheduler; follow-up timing runs in `executive/followup-autopilot.ts`, which now sends linked follow-ups through the fence. |
| `eval-runner.ts` | Dropped | Evaluated a rule classifier that nothing in production uses; executive reply classification has its own tests. |
| Activation and dependency clusters | Kept | Objective activation and task dependencies are the project/task structure ADR-0001 Option 1 adds; linked follow-ups (#756) point at the same `tc_*` tasks. |
| `observability.ts` | Kept | `evaluateReleaseReadiness` holds the `baileys_compliance_unapproved` gate that Baileys team eligibility needs with #257. |
| Learning and playbook modules | Kept | Adjacent to the production executive library (`learning/curator`, `learning/repository`, `playbooks/repository`); their wiring is library work, not follow-up delivery. |

The dropped modules' tables (checkpoints) were never created in production, because the modules
were unreachable from every entry.

`vertex-draft-adapter.ts` left this inventory in #258 slice 4: the draft implementation moved
to `src/ai/providers/vertex-draft.ts` and is production-reachable through the draft slot mount.

Reachable project-mode modules (31) include the delivery fence, policy and approval stores,
repository, production host, draft workflow, and reporting — the policy machinery ADR-0001
keeps. Slice 2 made `live-delivery.ts` and `runtime-facts.ts` reachable by wiring them into
`src/index.ts`.

Executive modules unreachable from production (7), test-only today — listed for the keep/drop
review, not marked in this slice because executive is the surviving system under ADR-0001 and
several are adjacent to active executive work: `command-parser.ts`, `command-service.ts`,
`decision-room.ts`, `ingress.ts`, `owner-challenge.ts`, `room-envelope.ts`,
`room-membership.ts`.

## Acceptance-criteria mapping (#260)

- "ADR merged" — `docs/adr/0001-unify-team-follow-up-systems.md` (this slice, Proposed).
- "Only one code path can send team follow-ups; it works on both transports subject to the
  outbound gate" — not yet: executive sends bypass the fence and project mode cannot send.
  Slice 2 activates the fence; slice 3 moves executive team sends onto it; Baileys waits on
  #257.
- "Dead/test-only modules removed or explicitly marked experimental" — done for project mode
  in this slice (21 marked + test-guarded); removal follows the ADR keep/drop review.
