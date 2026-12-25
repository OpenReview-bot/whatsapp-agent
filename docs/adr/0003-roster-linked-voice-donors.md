# ADR-0003: Roster-linked voice donors

- Status: Accepted (decided on #718, 2026-12-25)
- Issue: #718 (carried over from #258 slice 14, #692)
- Evidence baseline: `main` after #895 (2026-12-25)

**Decision:** a donor voice clone may name a member of the consented team roster. The clone is
created only while that member's roster consent verifies, and the voice stops speaking as soon as
it no longer verifies. Roster consent proves who the donor is and that the relationship is still
active. It does not replace the donor's own consent to have their voice cloned, which stays a
separate attestation plus the provider-verified consent recording.

## Context

Since #258 slice 13, `POST /api/persona/voice-clone` accepts `sampleOwnership: 'consented_donor'`
with `donorConsentAttested: true`. That attestation is the owner's word. Nothing ties the donor to
a verified person, and nothing changes when the donor leaves the business or withdraws.

The consented team roster (#258 slices 11 and 12, `src/agent/team-coordinator/consented-roster.ts`)
already verifies people at check time:

- `ConsentedRosterSource.verifyAssignees` reads recorded consent evidence on every call, never a
  cached assertion, and returns `consented`, a refusal `reason`, and the member's
  `consentGeneration`.
- Every verdict lands in `tc_consent_check_audit`, partitioned by owner, holding member ids only.
- Checks are scoped to one owner of one project; a cross-owner check refuses without reading the
  other owner's evidence.

The roster exists only on the production Team Coordinator host. Installs without it keep the
current attestation-only donor path.

## Decision details

### 1. Purpose separation

Roster consent covers team coordination: being assigned work and messaged about it. Using it as
consent to clone a voice would widen what the person agreed to. So a roster link is an extra
requirement on top of the existing donor consent, never a substitute:

- `donorConsentAttested: true` and the provider-verified consent recording stay required.
- Retaining samples still needs `donorRetentionConsentAttested: true`.
- The roster link adds verified identity and an automatic stop.

### 2. Clone request

`POST /api/persona/voice-clone` and the MCP clone tool accept an optional
`donorRoster: { workspaceId, projectId, memberId }`, allowed only with
`sampleOwnership: 'consented_donor'`.

- The check runs before any billable provider call, with the new audit context
  `voice_donor_clone`.
- A refused verdict returns `422 DONOR_NOT_CONSENTED` with the roster's refusal reason.
- A host without a roster returns `503 donor_roster_unavailable`; it never falls back to the
  attestation-only path once the owner asked for a roster link.

### 3. Stored provenance

The clone block of the designed-voice record gains
`donorRoster: { workspaceId, projectId, memberId, consentGeneration, verifiedAt }`. The validator
accepts it only on `consented_donor` records with a positive integer `consentGeneration`. Records
without it are unchanged and keep working.

### 4. Use-time check

Synthesis and re-clone of a roster-linked voice verify the member again, with the audit context
`voice_donor_use`:

- A refused verdict, or a `consentGeneration` different from the stored one, refuses typed
  `donor_consent_lapsed`. A changed generation means the consent evidence was replaced, for
  example after an identity change, so the old link no longer proves the same consent.
- A host without a roster refuses the same way. A roster-linked voice never speaks unchecked.
- The refusal does not delete anything. The owner revokes, deletes, or erases the voice through
  the existing lifecycle, which destroys retained samples immediately.

### 5. Audit migration

`tc_consent_check_audit.context` has a SQLite `CHECK` list. Migration v4 of
`team_coordinator.host.participants` rebuilds the table with `voice_donor_clone` and
`voice_donor_use` added, copying rows and recreating both indexes inside the migration
transaction. The table lives only in the host SQLite database, so there is no Postgres seam.

## Phases

- **Phase 1:** sections 2 to 5, with tests for a consented clone, each refusal reason, a lapsed
  generation, a host without a roster, and the audit rows.
- **Phase 2 (later, only if donors use it):** destroy retained samples automatically when the
  roster reports a terminal refusal (`consent_revoked` or `identity_changed`), and show the link
  state in the dashboard clone form.

## Consequences

- Owners who clone a team member's voice get a voice that stops when that member's consent stops,
  without anyone remembering to revoke it.
- Each synthesis with a roster-linked voice adds one audit row. Voice notes are low volume, so the
  row count stays small.
- Donor clones without a roster link keep the weaker attestation-only guarantee, and the docs say
  so.

## Not in scope

- A donor-facing consent flow where the donor approves voice cloning from their own WhatsApp
  number. That needs its own consent purpose and challenge, and would supersede the owner
  attestation for linked donors.
- Live provider verification, provider-side rename and WhatsApp disclosure metadata, which stay
  blocked outside the repo (#718).
