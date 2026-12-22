import { describe, expect, it } from 'bun:test';
import { ApiError } from '../src/api/client';
import { createTeamRuntimeClient } from '../src/api/team-runtime';

const PROJECT_ID = '30000000-0000-4000-8000-000000000001';
const OBJECTIVE_ID = '30000000-0000-4000-8000-000000000002';
const TASK_ID = '30000000-0000-4000-8000-000000000003';
const MEMBER_ID = '30000000-0000-4000-8000-000000000004';
const APPROVAL_ID = '30000000-0000-4000-8000-000000000005';
const ACTOR_ID = '30000000-0000-4000-8000-000000000006';

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });

function recorder(...responses: Response[]) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const send = (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const next = responses.shift();
    if (!next) throw new Error('unexpected request');
    return Promise.resolve(next);
  };
  return { calls, client: createTeamRuntimeClient(send) };
}

function bodyOf(init: RequestInit | undefined): string {
  if (typeof init?.body !== 'string') throw new Error('expected a JSON string body');
  return init.body;
}

const closedControls = {
  projectId: PROJECT_ID, stored: false, projectMode: 'shadow', paused: false, risk: 'sensitive',
  releaseApprovedAt: null, humanEscalationReady: false, updatedBy: null, updatedAt: null, optedInMemberIds: [],
};

describe('team runtime controls client (#260 slice 4)', () => {
  it('reads the closed defaults for a project', async () => {
    const { calls, client } = recorder(json(closedControls));
    const view = await client.getControls(PROJECT_ID);
    expect(view.projectMode).toBe('shadow');
    expect(view.risk).toBe('sensitive');
    expect(calls[0]?.url).toBe(`/api/team-coordinator/v1/projects/${PROJECT_ID}/runtime-controls`);
    expect(calls[0]?.init.method).toBe('GET');
    expect(calls[0]?.init.credentials).toBe('same-origin');
  });

  it('rejects a response for another project or with an unknown mode', async () => {
    const other = recorder(json({ ...closedControls, projectId: MEMBER_ID }));
    await expect(other.client.getControls(PROJECT_ID)).rejects.toBeInstanceOf(ApiError);
    const mode = recorder(json({ ...closedControls, projectMode: 'live' }));
    await expect(mode.client.getControls(PROJECT_ID)).rejects.toBeInstanceOf(ApiError);
  });

  it('sends only the changed fields and checks the returned view', async () => {
    const updated = { ...closedControls, stored: true, projectMode: 'copilot', updatedBy: ACTOR_ID, updatedAt: 1_000 };
    const { calls, client } = recorder(json(updated));
    const view = await client.updateControls(PROJECT_ID, { projectMode: 'copilot' });
    expect(view.projectMode).toBe('copilot');
    expect(calls[0]?.init.method).toBe('PATCH');
    expect(JSON.parse(bodyOf(calls[0]?.init))).toEqual({ projectMode: 'copilot' });
  });

  it('refuses an empty patch without a request', async () => {
    const { calls, client } = recorder();
    await expect(client.updateControls(PROJECT_ID, {})).rejects.toThrow('empty_patch');
    expect(calls).toHaveLength(0);
  });

  it('records and clears a member opt-in with the matching receipt', async () => {
    const { calls, client } = recorder(
      json({ ok: true, projectId: PROJECT_ID, memberId: MEMBER_ID, optedIn: true }),
      json({ ok: true, projectId: PROJECT_ID, memberId: MEMBER_ID, optedIn: false }),
    );
    await client.setOptIn(PROJECT_ID, MEMBER_ID, true);
    await client.setOptIn(PROJECT_ID, MEMBER_ID, false);
    expect(calls.map(call => call.init.method)).toEqual(['PUT', 'DELETE']);
    expect(calls[0]?.url).toBe(`/api/team-coordinator/v1/projects/${PROJECT_ID}/runtime-controls/opt-ins/${MEMBER_ID}`);
    expect(calls[0]?.init.body).toBe('{}');
  });

  it('fails when the opt-in receipt does not match the request', async () => {
    const { client } = recorder(json({ ok: true, projectId: PROJECT_ID, memberId: MEMBER_ID, optedIn: false }));
    await expect(client.setOptIn(PROJECT_ID, MEMBER_ID, true)).rejects.toBeInstanceOf(ApiError);
  });
});

describe('follow-up to task link client (#260 slice 4)', () => {
  const thread = { id: 'thread-1', chatId: '201000000001@s.whatsapp.net', employeeName: 'Ali', taskSummary: 'Send the report', status: 'active', teamTask: null, nudgeCount: 0 };

  it('lists active follow-ups and keeps only the fields it needs', async () => {
    const linked = { ...thread, id: 'thread-2', teamTask: { projectId: PROJECT_ID, objectiveId: OBJECTIVE_ID, taskId: TASK_ID, linkedAt: 5 } };
    const { calls, client } = recorder(json({ items: [thread, linked, { broken: true }], total: 3, nextOffset: null }));
    const page = await client.listFollowUps(0);
    expect(calls[0]?.url).toBe('/api/team-coordinator/v1/executive/followups?status=active&offset=0');
    expect(page.items.map(item => item.id)).toEqual(['thread-1', 'thread-2']);
    expect(page.items[1]?.teamTask?.taskId).toBe(TASK_ID);
    expect(Object.keys(page.items[0] ?? {})).not.toContain('nudgeCount');
  });

  it('links a follow-up with exactly the three ids and checks the stored link', async () => {
    const linked = { ...thread, teamTask: { projectId: PROJECT_ID, objectiveId: OBJECTIVE_ID, taskId: TASK_ID, linkedAt: 9 } };
    const { calls, client } = recorder(json({ thread: linked }));
    const result = await client.linkFollowUp('thread-1', { projectId: PROJECT_ID, objectiveId: OBJECTIVE_ID, taskId: TASK_ID });
    expect(result.teamTask?.linkedAt).toBe(9);
    expect(calls[0]?.init.method).toBe('PUT');
    expect(calls[0]?.url).toBe('/api/team-coordinator/v1/executive/followups/thread-1/team-task');
    expect(JSON.parse(bodyOf(calls[0]?.init))).toEqual({ projectId: PROJECT_ID, objectiveId: OBJECTIVE_ID, taskId: TASK_ID });
  });

  it('surfaces the server error code so the page can explain it', async () => {
    const { client } = recorder(json({ error: 'ASSIGNEE_MISMATCH' }, 409));
    const error = await client.linkFollowUp('thread-1', { projectId: PROJECT_ID, objectiveId: OBJECTIVE_ID, taskId: TASK_ID }).catch((e: unknown) => e);
    if (!(error instanceof ApiError)) throw new Error('expected an ApiError');
    expect(error.status).toBe(409);
    expect(error.code).toBe('ASSIGNEE_MISMATCH');
  });

  it('unlinks and requires the link to be gone in the receipt', async () => {
    const ok = recorder(json({ thread }));
    expect((await ok.client.unlinkFollowUp('thread-1')).teamTask).toBeNull();
    const stale = recorder(json({ thread: { ...thread, teamTask: { projectId: PROJECT_ID, objectiveId: OBJECTIVE_ID, taskId: TASK_ID, linkedAt: 1 } } }));
    await expect(stale.client.unlinkFollowUp('thread-1')).rejects.toBeInstanceOf(ApiError);
  });
});

describe('team proposals client (#260 slice 4)', () => {
  const proposal = {
    approvalId: APPROVAL_ID, digest: 'a'.repeat(64), projectId: PROJECT_ID, threadId: 'thread-1',
    chatId: '201000000001@s.whatsapp.net', text: 'متابعة: التقرير جاهز؟', expiresAt: 10_000, createdAt: 1_000,
  };

  it('lists pending proposals', async () => {
    const { calls, client } = recorder(json({ items: [proposal] }));
    const items = await client.listTeamProposals();
    expect(items).toHaveLength(1);
    expect(calls[0]?.url).toBe('/api/team-coordinator/v1/executive/team-proposals');
  });

  it('rejects a proposal with a malformed digest', async () => {
    const { client } = recorder(json({ items: [{ ...proposal, digest: 'not-a-digest' }] }));
    await expect(client.listTeamProposals()).rejects.toBeInstanceOf(ApiError);
  });

  it('rejects a non-JSON success response', async () => {
    const { client } = recorder(new Response('ok', { status: 200, headers: { 'Content-Type': 'text/plain' } }));
    await expect(client.listTeamProposals()).rejects.toBeInstanceOf(ApiError);
  });
});
