# Team Coordinator Operational Runbook

## 1. Emergency Pause & Revocation

- Trigger `POST /api/team-coordinator/v1/emergency-stop` with `{ "mutationId": "<uuid>", "scope": "workspace" }`.
- Pending queued outbox actions are fenced before network start; already-accepted provider sends are reconciled via `SendLedger`.

## 2. Database Unavailable

- Readiness reports `database_unavailable` and refuses new claims.
- Do not fall back to an alternate store; restore SQLite/PostgreSQL connectivity and verify `migrateCoordinatorSchema`.

## 3. Model Auth Failure (401/403)

- Fails closed immediately without switching providers.
- Verify Vertex AI credentials and re-enable proposals once verified.

## 4. Transport Disconnected / Baileys Release Gate

- Keep `copilot`/`autopilot` disabled on Baileys unless compliance sign-off is explicitly recorded.
- On reconnect, the executive follow-up autopilot reschedules from stored state; failed nudges retry under the same logical id, so a reconnect never floods reminders.

## 5. Backup & Restore Drill

- Snapshot SQLite database including `tc_objectives`, `tc_tasks`, `tc_outbox`, `tc_approvals`, and `tc_events`.
- Verify restore preserves consent/approval versions and does not replay expired outreach.
