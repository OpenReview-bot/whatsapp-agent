import { Database } from 'bun:sqlite';
import { afterEach, expect, test } from 'bun:test';
import { rejects } from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TeamDraftRequestConflict, TeamDraftRequestReceipts, TeamDraftRequestUnavailable } from '../../src/agent/team-coordinator/draft-request-receipts';
import { TeamDraftWorkflow } from '../../src/agent/team-coordinator/draft-workflow';
import { ObjectiveDraftPlanner, type ObjectiveDraftModel } from '../../src/agent/team-coordinator/planner';
import { TeamCoordinatorRepository } from '../../src/agent/team-coordinator/repository';

const id = () => crypto.randomUUID();
const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0).toReversed()) close(); });
const modelId = 'synthetic-model-private';
const modelText = JSON.stringify({
  objective: 'Synthetic review', tasks: [{ key: 'quote', title: 'Review quote', assigneeId: null, criteria: [], deadline: 'none' }],
  dependencies: [], questions: ['Private synthetic question']
});
const validResponse = { actualModelId: modelId, text: modelText };
const noopRelease = () => undefined;

function fixture(generate: ObjectiveDraftModel['generateOnce'] = () => Promise.resolve(validResponse), reportingModel = modelId) {
  const folder = mkdtempSync(join(tmpdir(), 'tc-draft-workflow-'));
  cleanup.push(() => rmSync(folder, { recursive: true, force: true }));
  const owner = { actorId: id(), workspaceId: id() };
  const project = { id: id(), workspaceId: owner.workspaceId, zone: 'UTC' };
  const trusted = { principal: { role: 'owner', id: owner.actorId, workspaceId: owner.workspaceId },
    project, allowedPeople: [{ id: id(), displayName: 'Private directory name' }] };
  const request = { projectId: project.id, brief: 'Private synthetic brief', desiredDueAt: null, deadlineNotRequired: true };
  const requestId = id();
  let calls = 0;
  let currentZone = project.zone;
  let allowed = true;
  function open() {
    const db = new Database(join(folder, 'workflow.db'));
    db.exec('PRAGMA foreign_keys = ON');
    cleanup.push(() => db.close());
    return db;
  }
  const db = open();
  new TeamCoordinatorRepository(db).createProject(owner.workspaceId, project.id);
  const planner = new ObjectiveDraftPlanner({
    modelId: reportingModel,
    model: { generateOnce(input) { calls++; return generate(input); } }
  });
  function workflow(handle = db) {
    return new TeamDraftWorkflow(handle, planner, (scope, reviewContext, transaction) => {
      expect(transaction).toBe(handle);
      expect(transaction.inTransaction).toBe(true);
      expect(Object.isFrozen(reviewContext)).toBe(true);
      expect(Object.isFrozen(reviewContext.allowedPersonIds)).toBe(true);
      return allowed && scope.projectId === project.id && scope.actorId === owner.actorId
        && scope.workspaceId === owner.workspaceId && reviewContext.project.zone === currentZone;
    });
  }
  return { db, open, owner, project, trusted, request, requestId, planner, workflow, calls: () => calls,
    revoke: () => { allowed = false; }, allow: () => { allowed = true; }, changeZone: () => { currentZone = 'Africa/Cairo'; } };
}

test('runs one frozen prepared proposal, replays exact stored review, and never runs a conflicting input', async () => {
  const f = fixture();
  const outcome = await f.workflow().propose(f.trusted, f.requestId, f.request);
  expect(outcome.status).toBe('completed');
  if (outcome.status !== 'completed') throw new Error('Expected fixture completion');
  expect(outcome.artifact.review.narrativeAuthority).toBe('unconfirmed_model_proposal');
  expect(JSON.stringify(outcome)).not.toMatch(/Private (synthetic|directory)|synthetic-model-private|fence|requestDigest/);
  const restarted = f.workflow(f.open());
  expect(await restarted.propose(f.trusted, f.requestId, { ...f.request, brief: ' ' + f.request.brief + ' ' })).toEqual(outcome);
  await rejects(restarted.propose(f.trusted, f.requestId, { ...f.request, brief: 'Different request' }), TeamDraftRequestConflict);
  expect(f.calls()).toBe(1);
  f.revoke();
  await rejects(restarted.propose(f.trusted, f.requestId, f.request), TeamDraftRequestUnavailable);
  expect(f.calls()).toBe(1);
});

test('pending duplicate and pre-existing reservation never launch another proposal', async () => {
  let release: (response: typeof validResponse) => void = noopRelease;
  const deferred = new Promise<typeof validResponse>((resolve) => { release = resolve; });
  const f = fixture(() => deferred);
  const first = f.workflow().propose(f.trusted, f.requestId, f.request);
  const other = f.workflow(f.open());
  expect(await other.propose(f.trusted, f.requestId, f.request)).toEqual({ status: 'pending' });
  const lost = id();
  const prepared = f.planner.prepareObjective(f.trusted, f.request);
  const seed = new TeamDraftRequestReceipts(f.db, f.owner, () => true);
  expect(seed.reserve({ requestId: lost, projectId: f.project.id, requestDigest: prepared.requestDigest }).took).toBe(true);
  expect(await other.propose(f.trusted, lost, f.request)).toEqual({ status: 'pending' });
  expect(f.calls()).toBe(1);
  release(validResponse);
  expect((await first).status).toBe('completed');
});

test('permission or facts changing during the model wait prevents release and leaves pending', async () => {
  for (const change of [(f: ReturnType<typeof fixture>) => f.revoke(), (f: ReturnType<typeof fixture>) => f.changeZone()]) {
    let release: (response: typeof validResponse) => void = noopRelease;
    const f = fixture(() => new Promise(resolve => { release = resolve; }));
    const first = f.workflow().propose(f.trusted, f.requestId, f.request);
    change(f);
    release(validResponse);
    await rejects(first, TeamDraftRequestUnavailable);
    expect(f.db.query('SELECT status FROM tc_draft_request_receipts').get()).toEqual({ status: 'pending' });
    expect(f.db.query('SELECT count(*) AS count FROM tc_draft_review_artifacts').get()).toEqual({ count: 0 });
    expect(f.calls()).toBe(1);
  }
});

test('returns only sanitized committed terminal failure classes and never retries either', async () => {
  const cases = [
    { f: fixture(() => Promise.reject(new Error('Private adapter reason'))), status: 'uncertain', calls: 1 },
    { f: fixture(undefined, ''), status: 'failed', calls: 0 },
  ] as const;
  for (const { f, status, calls } of cases) {
    const expected = { status };
    expect(await f.workflow().propose(f.trusted, f.requestId, f.request)).toEqual(expected);
    expect(await f.workflow(f.open()).propose(f.trusted, f.requestId, f.request)).toEqual(expected);
    expect(f.calls()).toBe(calls);
  }
});

test('does not let a different principal borrow the configured owner or run within an outer transaction', async () => {
  const f = fixture();
  const other = { ...f.trusted, principal: { ...f.trusted.principal, id: id() } };
  await rejects(f.workflow().propose(other, f.requestId, f.request), TeamDraftRequestUnavailable);
  f.db.exec('BEGIN IMMEDIATE');
  await rejects(f.workflow().propose(f.trusted, f.requestId, f.request), TeamDraftRequestUnavailable);
  f.db.exec('ROLLBACK');
  expect(f.calls()).toBe(0);
  expect((await f.workflow().propose(f.trusted, f.requestId, f.request)).status).toBe('completed');
});
