# Feature traceability ledger (initial, not exhaustive)

Feature | UI | API | Authorization | Service | Persistence | Runtime effect | Evidence/status
--- | --- | --- | --- | --- | --- | --- | ---
Owner setup | CoordinatorHostPanel | host/status, host/setup | verified browser cookie; same-origin mutation | ProductionTeamCoordinatorHost | tc_host_installation | restart required, then scoped context | production-host.test.ts + Chrome / Integration Verified
Create project | CoordinatorHostPanel, CoordinatorProjectPicker | host/projects POST, projects GET | exact owner ACL | ProductionTeamCoordinatorHost, TeamCoordinatorRepository | tc_projects, tc_host_projects, tc_host_project_authority | transactional create and catalog reload | host tests + Chrome / Integration Verified
Context | CoordinatorBrowserContext | context GET | verified cookie, boot identity fence | registerTeamCoordinatorContextRoutes | tc_host_installation | scoped reads enabled | host tests / Integration Verified
Task/report reads | TaskTable, TaskDetail, DigestView | tasks, digest | exact project ACL | task-read, reporting | existing coordinator tables | read only | digest allowed/denied tested; other reads in baseline suites / Partially Verified
Enrollment and grants | EnrollmentRequests, ProjectAuthorityPanel | enrollment-requests, members/enroll, members/:id/revoke | explicit project authorization and consent required | executive/enrollment, policy-store | existing policy tables | no production grant issuance certified | existing tests, not mounted in production composition / Blocked
Objective lifecycle | CoordinatorDraftComposer | objectives/propose, objectives/:id/{action} | owner approval and grant validation | draft-workflow, activation, vertex-draft (draft slot) | existing draft/activation stores | no live generation or activation certified | isolated baseline only / Blocked
Approval decisions | DecisionQueue | approvals, approvals/:id/decide | exact project decision authorization | approval-store | existing approval tables | no production decisions certified | isolated baseline only / Blocked
Executive libraries | ExecutiveRoomPanel, MemoryLibraryPanel, PlaybookLibraryPanel | libraries/* | owner proof and project policy required | executive/room-binding, learning/repository, playbooks/repository | existing repositories | no production room binding or publication certified | baseline only / Blocked
Scheduling | TeamSettings, CoordinatorOverview | executive/followups and related | grant checked before effect required | executive/followup-autopilot (project-mode scheduler removed in #260 slice 4) | existing stores | no production scheduler effects certified | baseline only / Partially Verified
WhatsApp | dashboard transport | runtime ingress/egress | consent and grant before send | routing, delivery, Baileys | existing outbox | no live send | disconnected test runtime / Blocked
MCP | external client | registered MCP tools | tool-level authorization required | src/mcp/server.ts, tools | existing stores | no live tool execution certified | server test suite only / Partially Verified

Remaining: audit all nested controls, cross-feature effects, role lifecycle and actual provider integrations. Owner membership here is not enrollment, participant consent, or execution eligibility.

## Phase 2 update (2026-12-07)

Phase 2: pending enrollment create/list/cancel, evidence-gated domain membership, configured grant APIs and capability status UI. Full grant editor and production provider adapter not delivered.

## Phase 2.5 update

Production host/provider binding, durable identity/consent ingestion, eligible participants, shadow policy and grant editor/inspection now Integration Verified with synthetic provider in actual runtime. See 20–28. No live effects, no objective activation, no deployment.
