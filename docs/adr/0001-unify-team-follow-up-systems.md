# ADR-0001: Unify the two team follow-up systems

- Status: Accepted (Option 1 and the slice order ratified on #260, 2026-12-22)
- Issue: #260
- Evidence baseline: `main` `08d154c`; full inventory in
  `docs/architecture/team-follow-up-verifier-wiring-inventory.md`

## Context

The repository carries two systems for "an assistant that follows up with a team on behalf of a
manager", with different transport rules, stores, and dashboard surfaces:

1. **CEO executive mode** (`src/agent/team-coordinator/executive/*`, ~7,600 lines). Wired in
   `src/index.ts`; sends through `SendIntentService` on either transport. Its sender
   (`executive-sender.ts`) queues intents with `sourceKind: 'autopilot'`, so the team-delivery
   fence never applies to it. It carries the December product work: delegation contracts,
   verified completion, reply triage, and the goal-ranked digest. Its state lives in
   `executive-ceo.sqlite` (plus `team-consensus.sqlite`).
2. **Team Coordinator project mode** (`src/agent/team-coordinator/*`, ~6,700 lines including
   `learning/` and `playbooks/`). Projects, tasks, approvals, grants, and enrollment in
   `tc_*` tables in the main database. Its outbound path is fail-closed by design and was never
   completed in the host: `SendIntentService`'s `verifyTeamDelivery` option is supplied by no
   production code, nothing queues a `sourceKind: 'team'` intent in production
   (`queueTeamText` has no production caller), the approval routes run unconfigured (503)
   because the production host supplies read scopes only, and `evaluateReleaseReadiness` (with
   the `baileys_compliance_unapproved` gate) is referenced only by tests.

Verified consequences today:

- Only one code path can send team follow-ups (the executive one), and it bypasses the
  consent/approval policy project mode was built around. The acceptance criterion "only one
  code path can send team follow-ups; it works on both transports subject to the outbound
  gate" is therefore half true: one path sends, but not under a unified delivery policy, and
  the gated path cannot send at all.
- 21 project-mode modules are unreachable from every production entry (`src/index.ts`,
  `src/server/api.ts`, `src/mcp/server.ts`, `src/cli.ts`, `src/doctor.ts`) and 7 executive
  modules are test-only. This slice marks the 21 explicitly `@experimental` and guards the
  list with `tests/team-coordinator/module-inventory.test.ts`.
- The two UIs (`CeoCommandPanel` vs `TeamCoordinatorPage`, 2,640 lines of team-coordinator
  components) present overlapping concepts (people, tasks, follow-ups, digests) twice.

Dependencies: #250 (multi-task follow-up threads) is closed, so its decision no longer blocks
this one. #257 (account-level outbound budget and eligibility gate for Baileys) is open; no
`OutboundGate` exists in `src` yet, so Baileys eligibility for team sends cannot be settled
here. #261 (classify experimental modules) overlaps the dead-module part of this issue; the
inventory in this slice covers the team-coordinator modules and can feed #261.

## Options

### Option 1 — Extend the executive model with project/task structure; retire project-mode outbound

Grow the executive domain (people, roles, delegation contracts, follow-up threads, digests)
with project/objective/task structure adapted from project mode, keep project mode's
fail-closed policies (enrollment consent, grants, exact-text approvals, delivery fence) as the
delivery policy of the unified path, and retire project-mode outbound code once the unified
path sends under those policies.

- Migration surface: executive store gains project/task tables (or reads the existing `tc_*`
  tables through the repository); executive sends move from `sourceKind: 'autopilot'` to the
  fenced team path for team follow-ups, which is the single behavioral change buyers see.
- UI: `CeoCommandPanel` absorbs project/task views from `TeamCoordinatorPage`; the page is
  retired after parity.
- Store convergence: one team domain store; `tc_*` tables either migrate into the executive
  store or stay in main behind one repository — a data decision for slice 3.
- Deleted: project-mode outbound (`delivery.ts` queueing callers that never existed in
  production, shadow ingress), the 21 experimental modules after a keep/drop review per
  module, and the duplicate UI surface.
- Cost driver: re-expressing project/task structure inside the executive model without losing
  the approval/grant semantics that already have tests.

### Option 2 — Promote project mode to the single system; port executive behaviors onto it

Make projects/tasks/approvals/grants the domain, port contracts, verified completion, triage,
and digest from executive mode onto it, and wire the verifier (this slice already implements
the production verifier composition, `live-delivery.ts`).

- Migration surface: largest. Executive state (`executive-ceo.sqlite`) migrates into `tc_*`
  tables; every executive behavior is re-implemented against project-mode stores.
- UI: `TeamCoordinatorPage` becomes the surface; `CeoCommandPanel` features are rebuilt there.
- Deleted: executive mode as a separate system (~7,600 lines, including the December product
  work) after porting.
- Cost driver: porting live, buyer-facing behavior onto a system whose outbound path has never
  run in production.

### Option 3 — Keep both, formally scoped

Executive mode = CEO delegation; project mode = multi-project delivery. Wire the verifier,
unify transport rules under #257's gate, and document the boundary.

- Migration surface: smallest code change; the verifier wiring (already implemented here) plus
  the runtime-facts sources in the inventory.
- UI: both panels stay; the overlap is documented, not removed.
- Deleted: nothing structural. Two stores, two UIs, and two mental models remain the product
  surface, which is the confusion #260 was filed against.
- Cost driver: permanent double maintenance; every future team feature is built twice or
  arbitrarily assigned to one system.

## Decision

**Adopt Option 1**, subject to maintainer ratification: extend the executive model with
project/task structure from project mode, carry project mode's fail-closed delivery policies
into the unified path, and retire project-mode outbound code and the duplicate UI after parity.

Rationale: the executive system is the one with production behavior, recent product investment,
and the flagship positioning; project mode's durable value is its policy machinery (consent,
grants, exact-text approvals, the network-start fence), which Option 1 keeps and Option 2
would have to re-prove under a new domain. Option 3 preserves the exact duplication the issue
identifies as the problem.

This slice does not presume the ratification: it lands the ADR, the wiring inventory, the
experimental marking, and the production verifier composition (`live-delivery.ts`) that every
option needs — Option 1 reuses it as the unified path's fence, Option 3 wires it as-is, and
Option 2 needs it unchanged. No production behavior changes in this slice: the composition
root does not pass `verifyTeamDelivery` yet, because the host runtime-facts sources named in
the inventory do not exist yet and inventing them (release approval, opt-in, risk class,
project mode) would be a maintainer design decision, not an implementation detail.

## Sequencing

1. **Slice 1 (this change):** ADR + verifier-wiring inventory + experimental marking +
   production verifier composition with end-to-end tests (approved Meta reply dispatches;
   pending approval, revoked grant/approval, Baileys transport, stale task revision, and
   missing host facts all deny at the fence).
2. **Slice 2 (after ratification):** composition-root activation — implement the
   `TeamRuntimeFactsPort` sources per the inventory, construct `TeamAuthority` in the
   production host, pass `verifyTeamDelivery` in `src/index.ts`, and evaluate release
   readiness on the live path. Baileys team eligibility lands with #257's outbound gate, not
   before it.
3. **Slice 3:** project/task structure in the executive model; executive team sends move onto
   the fenced path; store convergence decision executed.
   First step landed: owner routes for the slice-2 runtime controls and recipient opt-ins
   (`/api/team-coordinator/v1/projects/:projectId/runtime-controls`), so the fence's facts
   can be turned on per project without editing the database.
   Second step: an executive follow-up can be linked to the Team Coordinator task it serves
   (`PUT /api/team-coordinator/v1/executive/followups/:id/team-task`), checked against the
   task's assignee enrollment. **Store convergence decision:** the stores stay separate.
   Executive state stays in `executive-ceo.sqlite`, project state stays in the main
   database's `tc_*` tables, and the executive follow-up records the project, objective and
   task ids only. Nothing is copied or migrated, so there is one owner for each fact and no
   sync to keep correct; slice 4 can revisit this if the UI consolidation needs joins.
   Third step: `ExecutiveTeamBridge` (`executive/team-bridge.ts`) turns one executive message
   for a linked follow-up into an exact-text team proposal built from stored state only (task,
   active enrollment on the follow-up's chat, a live grant covering `ask`, host runtime facts),
   holds it until the owner approves that exact text, then queues it with `queueTeamText` and
   dispatches it through the fence. Proposals are keyed by the executive logical message id
   (`tc_executive_team_proposals`).
   Fourth step: on a Meta Cloud host the executive sender routes every message for a chat with
   a linked follow-up through the bridge and never falls back to the old path; a message
   waiting for approval fails the attempt with `team_approval_pending` and the autopilot's retry
   reuses the proposal. The production approval route is mounted, `GET
   /api/team-coordinator/v1/executive/team-proposals` lists what waits, and an approval releases
   the send. Unlinked follow-ups, and every follow-up on Baileys, keep the existing path.
   Fifth step: the Meta Cloud host runs the same participant authority as Baileys (account
   binding, `TC-ID` identity probes, `TC-CONSENT` / `TC-REVOKE` consent messages, enrollment,
   project policy revision and grants). Consent commands come from the signed webhook and never
   enter the reply path; the receiving number is read from the phone health lookup. Team
   bindings use the send service's brand so they revalidate at the fence, and the fence, bridge
   and approval route take their authority from the participant authority once the number is
   bound (a restart after the first bind picks it up). Slice 3 is complete; slice 4 remains.
4. **Slice 4:** UI consolidation to one panel; retire project-mode outbound code and the
   experimental modules the keep/drop review rejects; end-to-end scenario test (CEO command →
   three employees contacted → replies reconciled → conflict surfaced → digest sent).

## Decision points reserved to the maintainer

- Ratify Option 1 (or choose 2/3) and the slice order above.
- Runtime-facts sources for slice 2, per fact: project mode, risk class, used-actions
  counting, pause state, release approval, recipient opt-in, and human-escalation evidence
  (candidates and gaps in the inventory).
- Baileys team-send eligibility: gated on #257; until then the verifier keeps the documented
  Meta-only eligible-reply rule.
- Store convergence target (`tc_*` in main vs the executive store) and the per-module
  keep/drop review of the 21 experimental modules.

## Consequences

- Until slice 2, production behavior is unchanged: team-provenance intents remain denied and
  executive sends remain on the autopilot path. The verifier composition is tested but inert.
- The experimental marking makes the dead surface explicit and test-guarded, satisfying the
  "removed or explicitly marked experimental" criterion for project mode ahead of the
  keep/drop review.
- Adjacent work composes without overlap: #620 (sales follow-up configuration warning) is the
  sales-pipeline follow-up domain, not team follow-ups; #605 (randomized reply delay) acts on
  reply timing inside the same `SendLedger` and composes with the fence unchanged.
