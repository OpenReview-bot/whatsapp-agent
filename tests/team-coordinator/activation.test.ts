import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ContactIdentityDirectory } from '../../src/identity/contact-directory';
import { ObjectiveActivationStore } from '../../src/agent/team-coordinator/activation';
import type { ObjectiveDraft } from '../../src/agent/team-coordinator/planner';
import { TeamPolicyStore } from '../../src/agent/team-coordinator/policy-store';
import { TeamCoordinatorRepository } from '../../src/agent/team-coordinator/repository';

const id = () => crypto.randomUUID();
const now = 1_800_000_000_000;
const scope = { workspaceId: id(), projectId: id(), objectiveId: id() };
const authority = { workspaceId: scope.workspaceId, ownerId: id(), coordinatorId: id(), brandId: 'synthetic-brand', transportAccountId: id() };
const owner = { workspaceId: scope.workspaceId, actorId: authority.ownerId, role: 'owner' as const };
const memberId = id();
const consentSource = id();
const draftId = id();
const grantId = id();
const jid = '15550100123@s.whatsapp.net';
const alias = '20260702@lid';

const candidate: ObjectiveDraft = {
  ...scope, state: 'draft', activation: 'approval_required', narrativeAuthority: 'unconfirmed_model_proposal',
  proposedBy: owner.actorId, zone: 'UTC', desiredDueAt: null, objective: 'Unapproved objective copy',
  tasks: ['write', 'review'].map(key => ({
    key, title: 'Unapproved title', assigneeId: null, assigneeReason: 'model_unresolved', suggestedCriteria: ['Unapproved criteria'],
    dueAt: null, deadlineSource: 'unresolved', unresolved: ['assignee', 'due_date', 'criteria'],
  })),
  dependencies: [], questions: [],
  provenance: { modelId: 'synthetic', skillVersion: 1, templateHash: '2'.repeat(64), outputHash: '3'.repeat(64), attempts: 1, elapsedMs: 2 },
};

function fixture(path = ':memory:') {
  const db = new Database(path);
  db.exec('PRAGMA foreign_keys = ON');
  const directory = new ContactIdentityDirectory({ now: () => now - 100, verifyEvidence: () => true });
  const tasks = new TeamCoordinatorRepository(db);
  const policy = new TeamPolicyStore(db, authority, directory);
  let currentPolicyRevision: number | null = 2;
  const store = new ObjectiveActivationStore(db, authority, directory, (requestedScope, connection) => {
    if (connection !== db || !connection.inTransaction || requestedScope.workspaceId !== scope.workspaceId
      || requestedScope.projectId !== scope.projectId) throw new Error('policy read not scoped to activation transaction');
    return currentPolicyRevision;
  });
  const setPolicyRevision = (revision: number | null) => { currentPolicyRevision = revision; };
  return { db, directory, tasks, policy, store, setPolicyRevision, close: () => { db.close(); directory.close(); } };
}

type Fixture = ReturnType<typeof fixture>;

function stage(f: Fixture, draft = candidate) {
  f.tasks.createProject(scope.workspaceId, scope.projectId);
  return f.store.stageDraft(owner, { ...scope, draftId, expectedVersion: 0, candidate: draft });
}

function enrollAndGrant(f: Fixture) {
  f.directory.observeAlias({ brandId: authority.brandId, jid });
  f.directory.observeAlias({ brandId: authority.brandId, jid: alias });
  f.directory.verifyAliasRelationship({ brandId: authority.brandId, primaryJid: jid, relatedJid: alias, source: 'owner_verified', evidenceRef: consentSource });
  f.policy.recordEnrollment(owner, { ...scope, memberId, jid, intent: 'grant', consentSource, expectedRevision: 0 }, now);
  f.policy.issueGrant(owner, { ...scope, grantId, expectedRevision: 0, memberIds: [memberId],
    actions: ['ask'], purpose: 'synthetic-work', mode: 'copilot', maxActions: 2,
    startsAt: now - 10, endsAt: now + 100, policyRevision: 2, approvedInstructionIds: [] });
}

function approved(previewHash: string, expectedVersion = 1) {
  return {
    ...scope, draftId, expectedVersion, previewHash, grantId, expectedGrantRevision: 1, policyRevision: 2,
    idempotencyKey: id(), reviewConfirmed: true, objectiveTitle: 'Owner-approved objective', zone: 'UTC',
    tasks: ['write', 'review'].map(key => ({
      key, title: `Owner-approved ${key}`, assigneeId: memberId, dueAt: null,
      criteria: [{ criterionId: id(), description: 'Owner-approved acceptance', verification: 'reviewer_evidence' }],
    })),
  };
}

function counts(f: Fixture) {
  return f.db.query<{ tasks: number; criteria: number; events: number; outbox: number }, []>(`
    SELECT (SELECT count(*) FROM tc_tasks) AS tasks, (SELECT count(*) FROM tc_criteria) AS criteria,
      (SELECT count(*) FROM tc_events) AS events, (SELECT count(*) FROM tc_outbox) AS outbox
  `).get();
}

describe('objective activation', () => {
  test('activates only exact owner-reviewed content, using existing durable task and event tables', () => {
    const f = fixture();
    try {
      const draft = stage(f);
      enrollAndGrant(f);
      const command = approved(draft.previewHash);
      expect(counts(f)).toEqual({ tasks: 0, criteria: 0, events: 0, outbox: 0 });
      const result = f.store.activate(owner, command, now);
      expect(result.status).toBe('committed');
      expect(result.receipt).toMatchObject({ ...scope, draftId, version: 1, grantId, grantRevision: 1, activatedBy: owner.actorId });
      expect(result.receipt.tasks).toHaveLength(2);
      for (const approvedTask of result.receipt.tasks) {
        const task = f.tasks.getTask(scope, approvedTask.taskId);
        expect(task).toMatchObject({ title: `Owner-approved ${approvedTask.key}`, state: 'assigned', revision: 1 });
        expect(approvedTask.criteria[0]?.description).toBe('Owner-approved acceptance');
        expect(approvedTask.criteria[0] && f.tasks.getCriterion(scope, approvedTask.taskId, approvedTask.criteria[0].criterionId))
          .toMatchObject({ reviewerId: owner.actorId, verification: 'reviewer_evidence' });
      }
      expect(JSON.stringify(result)).not.toContain('Unapproved');
      expect(counts(f)).toEqual({ tasks: 2, criteria: 2, events: 4, outbox: 4 });
    } finally { f.close(); }
  });

  test('rejects non-owner, missing/changed/stale previews, unconfirmed work and unsupported dependencies', () => {
    const f = fixture();
    try {
      expect(() => f.store.activate(owner, approved('a'.repeat(64)), now)).toThrow('draft_not_found');
      const first = stage(f);
      const current = f.store.stageDraft(owner, { ...scope, draftId, expectedVersion: 1, candidate });
      enrollAndGrant(f);
      const command = approved(current.previewHash, 2);
      expect(() => f.store.activate({ ...owner, actorId: id() }, command, now)).toThrow('owner_required');
      expect(() => f.store.activate(owner, { ...command, expectedVersion: 1, previewHash: first.previewHash }, now)).toThrow('stale_draft');
      expect(() => f.store.activate(owner, { ...command, previewHash: 'a'.repeat(64) }, now)).toThrow('stale_draft');
      expect(() => f.store.activate(owner, { ...command, reviewConfirmed: false }, now)).toThrow('invalid_confirmation');
      expect(() => f.store.activate(owner, { ...command, tasks: command.tasks.slice(1) }, now)).toThrow('invalid_confirmation');
      expect(() => f.store.activate(owner, { ...command, tasks: command.tasks.map(task => ({ key: task.key, title: task.title, assigneeId: task.assigneeId, dueAt: task.dueAt, criteria: [] })) }, now))
        .toThrow('invalid_confirmation');
      const withDependency = f.store.stageDraft(owner, { ...scope, draftId, expectedVersion: 2, candidate: {
        ...candidate, dependencies: [{ prerequisite: 'write', dependent: 'review' }],
      } });
      expect(() => f.store.activate(owner, approved(withDependency.previewHash, 3), now)).toThrow('dependencies_pending');
      expect(counts(f)).toEqual({ tasks: 0, criteria: 0, events: 0, outbox: 0 });
    } finally { f.close(); }
  });

  test('rejects members outside the grant, wrong grant revision, and revoked current consent', () => {
    const f = fixture();
    try {
      const draft = stage(f);
      const command = approved(draft.previewHash);
      expect(() => f.store.activate(owner, command, now)).toThrow('grant_not_current');
      enrollAndGrant(f);
      expect(() => f.store.activate(owner, { ...command, expectedGrantRevision: 2 }, now)).toThrow('grant_not_current');
      expect(() => f.store.activate(owner, { ...command, tasks: command.tasks.map(task => ({ ...task, assigneeId: id() })) }, now))
        .toThrow('member_not_granted');
      f.policy.recordEnrollment(owner, { ...scope, memberId, jid, intent: 'revoke', consentSource, expectedRevision: 1 }, now + 1);
      expect(() => f.store.activate(owner, command, now + 2)).toThrow('member_not_granted');
      expect(counts(f)).toEqual({ tasks: 0, criteria: 0, events: 0, outbox: 0 });
    } finally { f.close(); }
  });

  test('rolls back all task/event writes if a later task fails, and retry remains possible', () => {
    const f = fixture();
    try {
      const draft = stage(f);
      enrollAndGrant(f);
      const command = approved(draft.previewHash);
      f.db.exec("CREATE TRIGGER reject_second BEFORE INSERT ON tc_tasks WHEN (SELECT count(*) FROM tc_tasks) > 0 BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END");
      expect(() => f.store.activate(owner, command, now)).toThrow('synthetic failure');
      expect(counts(f)).toEqual({ tasks: 0, criteria: 0, events: 0, outbox: 0 });
      f.db.exec('DROP TRIGGER reject_second');
      expect(f.store.activate(owner, command, now).status).toBe('committed');
      expect(counts(f)?.tasks).toBe(2);
    } finally { f.close(); }
  });

  test('replays the same immutable receipt after restart without creating duplicate effects', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tc-activation-'));
    const path = join(dir, 'test.sqlite');
    try {
      const first = fixture(path);
      const command = approved(stage(first).previewHash);
      enrollAndGrant(first);
      const original = first.store.activate(owner, command, now);
      first.close();
      const second = fixture(path);
      try {
        expect(second.store.activate(owner, command, now + 1000)).toEqual({ status: 'replayed', receipt: original.receipt });
        expect(() => second.store.activate(owner, { ...command, objectiveTitle: 'Changed approval' }, now)).toThrow('idempotency_conflict');
        expect(() => second.store.activate(owner, { ...command, idempotencyKey: id() }, now)).toThrow('already_activated');
        expect(counts(second)).toEqual({ tasks: 2, criteria: 2, events: 4, outbox: 4 });
      } finally { second.close(); }
    } finally { rmSync(dir, { force: true, recursive: true }); }
  });
});

test('rejects an unchanged grant after the independently current policy advances or becomes unavailable', () => {
  const f = fixture();
  try {
    const command = approved(stage(f).previewHash);
    enrollAndGrant(f);
    expect(f.policy.readGrant(scope, grantId)?.policyRevision).toBe(2);
    f.setPolicyRevision(3);
    expect(() => f.store.activate(owner, command, now)).toThrow('policy_not_current');
    expect(counts(f)).toEqual({ tasks: 0, criteria: 0, events: 0, outbox: 0 });
    f.setPolicyRevision(null);
    expect(() => f.store.activate(owner, command, now)).toThrow('policy_not_current');
    expect(counts(f)).toEqual({ tasks: 0, criteria: 0, events: 0, outbox: 0 });
    f.setPolicyRevision(2);
    expect(f.store.activate(owner, command, now).status).toBe('committed');
  } finally { f.close(); }
});
