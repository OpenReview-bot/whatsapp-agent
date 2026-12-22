import { Database } from 'bun:sqlite';
import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { createDraftProvider, createUnavailableDraft } from '../../src/ai/providers/draft';
import { createFakeLlmProvider } from '../../src/ai/providers/fake-provider';
import type { LlmGenerateOptions } from '../../src/ai/providers/llm-provider';
import { ObjectiveDraftPlanner } from '../../src/agent/team-coordinator/planner';
import { ProductionTeamCoordinatorHost } from '../../src/agent/team-coordinator/production-host';
import { createProductionDraftMount, resolveDraftZone } from '../../src/agent/team-coordinator/production-draft';
import { registerDashboardAuth } from '../../src/server/dashboard-auth';
import { registerTeamCoordinatorDraftProposeRoutes } from '../../src/server/team-coordinator-draft-propose-routes';

const path = '/api/team-coordinator/v1/objectives/propose';
const token = 'synthetic-sufficiently-long-fixture';
const proposalText = JSON.stringify({
  objective: 'Synthetic objective',
  tasks: [{ key: 'collect', title: 'Collect feedback', assigneeId: null, criteria: [], deadline: 'none' }],
  dependencies: [],
  questions: [],
});

const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0).toReversed()) close(); });

function provisionedHost() {
  const folder = mkdtempSync(join(tmpdir(), 'tc-production-draft-'));
  cleanup.push(() => rmSync(folder, { recursive: true, force: true }));
  const dbPath = join(folder, 'host.db');
  // The host database file must exist before ProductionTeamCoordinatorHost opens it.
  new Database(dbPath).close();
  const first = new ProductionTeamCoordinatorHost(dbPath);
  expect(first.provision()).toBe(true);
  first.close();
  const host = new ProductionTeamCoordinatorHost(dbPath);
  cleanup.push(() => host.close());
  const owner = host.dashboardOwner;
  if (!owner) throw new Error('Expected provisioned dashboard owner');
  const created = host.createProject('Synthetic project', crypto.randomUUID());
  if (!created) throw new Error('Expected project creation');
  return { host, owner, project: created.project, dbPath };
}

async function mountedApp(host: ProductionTeamCoordinatorHost, draft: ReturnType<typeof createDraftProvider>, zone: () => string) {
  const mount = createProductionDraftMount({ host, draft, resolveZone: zone });
  if (!mount) throw new Error('Expected production draft mount');
  const owner = host.dashboardOwner;
  if (!owner) throw new Error('Expected dashboard owner');
  const app = new Hono();
  const auth = registerDashboardAuth(app, token);
  registerTeamCoordinatorDraftProposeRoutes(app, auth, {
    dashboardOwner: owner,
    workflow: mount.workflow,
    resolveCurrentProject: mount.resolveCurrentProject,
  });
  const session = await app.request('/api/auth/session', { method: 'POST', body: JSON.stringify({ token }) });
  const cookie = session.headers.get('set-cookie')?.split(';')[0] ?? '';
  const post = (payload: unknown, headers: Record<string, string> = { cookie }) =>
    app.request(path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(payload) });
  return { app, mount, post };
}

function availableSlot(handler?: (options: LlmGenerateOptions) => Promise<{ text: string; toolCalls: never[]; modelId?: string }>) {
  let calls = 0;
  const seen: LlmGenerateOptions[] = [];
  const provider = createFakeLlmProvider(async (_messages, options) => {
    calls++;
    seen.push(options);
    return handler ? handler(options) : { text: proposalText, toolCalls: [], modelId: options.model };
  });
  return { slot: createDraftProvider({ provider }), calls: () => calls, seen };
}

test('production mount drafts through the pinned slot once and replays the stored review', async () => {
  const { host, project } = provisionedHost();
  const fake = availableSlot();
  expect(fake.slot.available).toBe(true);
  const pinnedModel = fake.slot.modelId;
  if (!pinnedModel) throw new Error('Expected pinned draft model');
  const { post } = await mountedApp(host, fake.slot, () => 'Africa/Cairo');
  const body = { projectId: project.id, requestId: crypto.randomUUID(), brief: 'Prepare the launch checklist' };
  const response = await post(body);
  expect(response.status).toBe(200);
  const completed = await response.json();
  expect(completed.status).toBe('completed');
  expect(completed.artifact.review.zone).toBe('Africa/Cairo');
  expect(completed.artifact.review.narrativeAuthority).toBe('unconfirmed_model_proposal');
  expect(completed.artifact.review.tasks[0].assigneeId).toBeNull();
  expect(fake.calls()).toBe(1);
  expect(fake.seen[0]?.exactModel).toBe(true);
  expect(fake.seen[0]?.model).toBe(pinnedModel);
  expect(fake.seen[0]?.temperature).toBe(0);
  const replay = await post(body);
  expect(replay.status).toBe(200);
  expect(await replay.json()).toEqual(completed);
  expect(fake.calls()).toBe(1);
});

test('unavailable slot refuses with a typed reason, burns no receipt, and the same request succeeds after remount', async () => {
  const { host, project } = provisionedHost();
  const incapable = createFakeLlmProvider(async () => ({ text: proposalText, toolCalls: [] }), {
    capabilities: {
      toolCalling: true, jsonSchema: true, multimodal: true, groundedSearch: true,
      thinking: true, audioTranscription: true, draftGeneration: false,
    },
  });
  const unavailable = createDraftProvider({ provider: incapable });
  expect(unavailable.available).toBe(false);
  const body = { projectId: project.id, requestId: crypto.randomUUID(), brief: 'Prepare the launch checklist' };
  const refused = await mountedApp(host, unavailable, () => 'UTC');
  const refusal = await refused.post(body);
  expect(refusal.status).toBe(503);
  const refusalBody = await refusal.json();
  expect(refusalBody.error).toBe('TEAM_DRAFT_SLOT_UNAVAILABLE');
  expect(refusalBody.reason).toContain('draftGeneration');
  expect(host.database.query('SELECT count(*) AS count FROM tc_draft_request_receipts').get()).toEqual({ count: 0 });
  const fake = availableSlot();
  const remounted = await mountedApp(host, fake.slot, () => 'UTC');
  const completed = await remounted.post(body);
  expect(completed.status).toBe(200);
  expect((await completed.json()).status).toBe('completed');
  expect(fake.calls()).toBe(1);
});

test('a draft answered by another model is uncertain, stores no artifact, and never retries', async () => {
  const { host, project } = provisionedHost();
  const fake = availableSlot(async () => ({ text: proposalText, toolCalls: [], modelId: 'some-other-model' }));
  const { post } = await mountedApp(host, fake.slot, () => 'UTC');
  const body = { projectId: project.id, requestId: crypto.randomUUID(), brief: 'Prepare the launch checklist' };
  expect(await (await post(body)).json()).toEqual({ status: 'uncertain' });
  expect(await (await post(body)).json()).toEqual({ status: 'uncertain' });
  expect(fake.calls()).toBe(1);
  expect(host.database.query('SELECT count(*) AS count FROM tc_draft_review_artifacts').get()).toEqual({ count: 0 });
});

test('revoked project authority and unassignable people fail before any model call', async () => {
  const { host, project } = provisionedHost();
  const fake = availableSlot();
  const { post } = await mountedApp(host, fake.slot, () => 'UTC');
  const people = await post({
    projectId: project.id, requestId: crypto.randomUUID(), brief: 'Assign this',
    requestedPersonIds: [crypto.randomUUID()],
  });
  expect(people.status).toBe(400);
  host.database.query('UPDATE tc_host_project_authority SET revoked_at=? WHERE project_id=?').run(Date.now(), project.id);
  const revoked = await post({ projectId: project.id, requestId: crypto.randomUUID(), brief: 'Prepare the launch checklist' });
  expect(revoked.status).toBe(404);
  expect(fake.calls()).toBe(0);
});

test('a workspace zone change during the model wait holds the draft instead of releasing it', async () => {
  const { host, project } = provisionedHost();
  let zone = 'UTC';
  const gate = Promise.withResolvers<void>();
  const fake = availableSlot(async (options) => {
    await gate.promise;
    return { text: proposalText, toolCalls: [], modelId: options.model };
  });
  const { post } = await mountedApp(host, fake.slot, () => zone);
  const body = { projectId: project.id, requestId: crypto.randomUUID(), brief: 'Prepare the launch checklist' };
  const inFlight = post(body);
  while (fake.calls() === 0) await Bun.sleep(5);
  zone = 'Africa/Cairo';
  gate.resolve();
  const response = await inFlight;
  expect(response.status).toBe(503);
  expect((await response.json()).error).toBe('TEAM_DRAFT_UNAVAILABLE');
  expect(host.database.query('SELECT status FROM tc_draft_request_receipts').get()).toEqual({ status: 'pending' });
  expect(host.database.query('SELECT count(*) AS count FROM tc_draft_review_artifacts').get()).toEqual({ count: 0 });
});

test('an unprovisioned host mounts no draft surface', () => {
  const folder = mkdtempSync(join(tmpdir(), 'tc-production-draft-unprovisioned-'));
  cleanup.push(() => rmSync(folder, { recursive: true, force: true }));
  const dbPath = join(folder, 'host.db');
  new Database(dbPath).close();
  const host = new ProductionTeamCoordinatorHost(dbPath);
  cleanup.push(() => host.close());
  expect(host.dashboardOwner).toBeUndefined();
  expect(createProductionDraftMount({ host, draft: createUnavailableDraft('no slot'), resolveZone: () => 'UTC' })).toBeUndefined();
});

test('the planner distinguishes an unavailable slot from a model failure', async () => {
  const planner = new ObjectiveDraftPlanner({ modelId: 'pinned-model', model: createUnavailableDraft('no drafting provider') });
  const workspaceId = crypto.randomUUID();
  const projectId = crypto.randomUUID();
  const result = await planner.proposeObjective(
    { principal: { role: 'owner', id: crypto.randomUUID(), workspaceId }, project: { id: projectId, workspaceId, zone: 'UTC' }, allowedPeople: [] },
    { projectId, brief: 'Prepare the launch checklist', desiredDueAt: null, deadlineNotRequired: true },
  );
  expect(result).toEqual({ status: 'deferred', reason: 'draft_unavailable', attempts: 0 });
});

test('draft zone resolution prefers a valid configured zone and always yields a planner-valid zone', () => {
  expect(resolveDraftZone('Africa/Cairo')).toBe('Africa/Cairo');
  for (const configured of [null, undefined, '', 'Not/AZone', 'UTC+3']) {
    const zone = resolveDraftZone(configured);
    expect(/^[A-Za-z][A-Za-z0-9_+/-]*$/.test(zone)).toBe(true);
    expect(Intl.DateTimeFormat('en', { timeZone: zone }).resolvedOptions().timeZone).toBeTruthy();
  }
});
