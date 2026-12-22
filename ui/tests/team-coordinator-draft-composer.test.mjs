import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

const root = fileURLToPath(new URL('..', import.meta.url));
const vite = await createServer({ root, configFile: false, server: { middlewareMode: true, hmr: false }, appType: 'custom' });
after(async () => { await vite.close(); });
const { LocaleProvider } = await vite.ssrLoadModule('/src/i18n.tsx');
const { createTeamCoordinatorDraftClient } = await vite.ssrLoadModule('/src/api/team-coordinator.ts');
const { CoordinatorDraftComposer, CoordinatorDraftPreview } =
  await vite.ssrLoadModule('/src/components/team-coordinator/CoordinatorDraftComposer.tsx');

const id = n => '20000000-0000-4000-8000-00000000000' + n;
const workspaceId = id(2);
const payload = { projectId: id(1), requestId: id(3), brief: 'A draft only' };
const wire = { status: 'completed', artifact: { artifactDigest: 'd'.repeat(64), review: {
  state: 'draft', activation: 'approval_required', narrativeAuthority: 'unconfirmed_model_proposal',
  workspaceId, projectId: payload.projectId, proposedBy: id(4), zone: 'UTC', desiredDueAt: null,
  objective: 'Synthetic objective', tasks: [{ key: 'collect', title: 'Collect feedback',
    assigneeId: null, assigneeReason: 'model_unresolved', suggestedCriteria: ['One written summary'], dueAt: null,
    deadlineSource: 'unresolved', unresolved: ['assignee', 'due_date', 'criteria'] }],
  dependencies: [], provenance: { skillVersion: 1, templateHash: 'a'.repeat(64), outputHash: 'b'.repeat(64) },
} } };

function render(Component, props, language = 'en') {
  return renderToStaticMarkup(createElement(LocaleProvider, { initial: language }, createElement(Component, props)));
}

await test('uses exact draft-only POST input, same-origin cookies, no-store and caller signal', async () => {
  const signal = new AbortController().signal;
  const api = createTeamCoordinatorDraftClient(async (url, request) => {
    assert.equal(url, '/api/team-coordinator/v1/objectives/propose');
    assert.equal(request.signal, signal);
    assert.equal(request.method, 'POST');
    assert.equal(request.cache, 'no-store');
    assert.equal(request.credentials, 'same-origin');
    assert.equal(request.redirect, 'error');
    assert.equal(new Headers(request.headers).get('authorization'), null);
    assert.deepEqual(JSON.parse(request.body), payload);
    return Response.json(wire);
  });
  assert.deepEqual(await api.propose(payload, { signal, expectedWorkspaceId: workspaceId }), wire);
});

await test('accepts only exact durable states and refuses stale scope or malformed preview', async () => {
  for (const status of ['pending', 'failed', 'uncertain']) {
    const api = createTeamCoordinatorDraftClient(async () => Response.json({ status }, { status: 202 }));
    assert.deepEqual(await api.propose(payload, { expectedWorkspaceId: workspaceId }), { status });
  }
  const api = createTeamCoordinatorDraftClient(async () => Response.json(wire));
  await assert.rejects(api.propose(payload, { expectedWorkspaceId: id(5) }), { name: 'ApiError', status: 200 });
  const bad = createTeamCoordinatorDraftClient(async () => Response.json({ status: 'completed', artifact: { active: true } }));
  await assert.rejects(bad.propose(payload, { expectedWorkspaceId: workspaceId }), { name: 'ApiError', status: 200 });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(api.propose(payload, { signal: controller.signal, expectedWorkspaceId: workspaceId }), { name: 'AbortError' });
});

await test('surfaces the typed slot-unavailable refusal code for an honest composer notice', async () => {
  const api = createTeamCoordinatorDraftClient(async () =>
    Response.json({ error: 'TEAM_DRAFT_SLOT_UNAVAILABLE', reason: 'provider lacks draftGeneration' }, { status: 503 }));
  await assert.rejects(api.propose(payload, { expectedWorkspaceId: workspaceId }),
    { name: 'ApiError', status: 503, code: 'TEAM_DRAFT_SLOT_UNAVAILABLE' });
  const generic = createTeamCoordinatorDraftClient(async () => Response.json({ error: 'TEAM_DRAFT_UNAVAILABLE' }, { status: 503 }));
  await assert.rejects(generic.propose(payload, { expectedWorkspaceId: workspaceId }),
    { name: 'ApiError', status: 503, code: 'TEAM_DRAFT_UNAVAILABLE' });
});

await test('form is localized; preview renders returned narrative without activation or sending buttons', () => {
  const en = render(CoordinatorDraftComposer, { projectId: payload.projectId, workspaceId });
  const ar = render(CoordinatorDraftComposer, { projectId: payload.projectId, workspaceId }, 'ar');
  assert.match(en, /lang="en" dir="ltr"/);
  assert.match(ar, /lang="ar" dir="rtl"/);
  assert.match(en, /Project brief/);
  assert.match(ar, /وصف المشروع/);
  assert.match(en, /<textarea/);
  const preview = render(CoordinatorDraftPreview, { artifact: wire.artifact });
  assert.match(preview, /Unconfirmed draft/);
  for (const label of ['Synthetic objective', 'Collect feedback', 'One written summary']) assert.match(preview, new RegExp(label));
  assert.match(preview, /Assignee unresolved/);
  assert.match(preview, /The draft named no assignee/);
  assert.doesNotMatch(preview, /<button|<form|approval_required|unconfirmed_model_proposal/);
});

await test('preview offers only consented members in the assignment picker and names revoked consent honestly', () => {
  const memberId = id(7);
  const assignments = {
    artifactDigest: 'd'.repeat(64),
    review: { ...wire.artifact.review, tasks: [{ ...wire.artifact.review.tasks[0], assigneeReason: 'consent_revoked' }] },
    assignments: [{ taskKey: 'collect', assigneeId: null, source: 'owner', reason: 'consent_revoked' }],
  };
  const roster = [
    { ownerId: id(9), memberId, enrollmentId: null, displayName: 'Consented Member', consentState: 'consented', assignable: true, reason: null, consentGeneration: 1, revision: 1 },
    { ownerId: id(9), memberId: null, enrollmentId: id(8), displayName: 'Pending Person', consentState: 'pending_consent', assignable: false, reason: 'pending_consent', consentGeneration: null, revision: null },
  ];
  const preview = render(CoordinatorDraftPreview, { artifact: wire.artifact, assignments, roster, onAssign: () => {} });
  assert.match(preview, /The assignee withdrew consent/);
  assert.match(preview, /Consented Member/);
  assert.doesNotMatch(preview, /Pending Person/);
  assert.match(preview, /Confirm assignment/);
});
