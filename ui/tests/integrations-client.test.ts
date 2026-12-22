import { describe, expect, it } from 'bun:test';
import { ApiError } from '../src/api/client';
import { createIntegrationsClient, SpecRejected } from '../src/api/integrations';

const DRAFT_ID = 'a3153d15-e6b2-450d-aafa-fd24c880635e';
const DIGEST = 'a2694e65cb84ed298af2386d29ca6acfe3ea9dc717a89f233add67838e120073';
const API = 'endpoint:https://api.acme.example/v1';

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
  return { calls, client: createIntegrationsClient(send) };
}

async function rejection(run: () => Promise<unknown>): Promise<unknown> {
  let caught: unknown;
  await run().then(() => undefined, (error: unknown) => { caught = error; });
  return caught;
}

// Shapes copied from the real routes' answers (src/integrations/routes.ts).
const draft = {
  id: DRAFT_ID, integrationId: 'acme-crm', revision: 1, state: 'current',
  manifest: { manifestVersion: 1, id: 'acme-crm', name: 'Acme', capabilities: ['capability:knowledge'], secrets: ['secret:ACME_KEY'],
    endpoints: [{ ref: API }], tools: [{ name: 'find_contact', effect: 'read', endpoint: API, secret: 'secret:ACME_KEY' }] },
  manifestDigest: DIGEST, sourceDigest: DIGEST, risk: [{ code: 'egress', severity: 'info', path: 'endpoints', message: 'Sends requests to api.acme.example' }],
  blocked: false, importedBy: 'owner', createdAt: 5000, supersededAt: null,
};
const verification = {
  id: '6437a842-0304-4a77-982d-13c39b9dcaaf', draftId: DRAFT_ID, manifestDigest: DIGEST, verdict: 'failed',
  checks: [{ kind: 'endpoint', subject: 'https://api.acme.example/v1', passed: false, code: 'timeout' }], startedAt: 1, finishedAt: 2, runBy: 'owner',
};
const revision = {
  draftId: DRAFT_ID, scopeId: 'default', integrationId: 'acme-crm', revision: 1, state: 'approved', manifestDigest: DIGEST,
  riskDigest: 'b'.repeat(64), approvedBy: 'owner', approvedAt: 5000, activatedAt: null, revokedAt: null, revokeReason: null,
};

describe('integrations client (#224)', () => {
  it('imports a structured spec as JSON and returns the stored draft', async () => {
    const { calls, client } = recorder(json({ draft, created: true, supersededId: null }, 201));
    const result = await client.importSpec({ manifestVersion: 1, id: 'acme-crm', name: 'Acme', capabilities: [], secrets: [], endpoints: [], tools: [] });
    expect(result.created).toBe(true);
    expect(result.draft.id).toBe(DRAFT_ID);
    expect(calls[0]?.url).toBe('/api/integrations/manifest-drafts');
    expect(calls[0]?.init.method).toBe('POST');
    expect(calls[0]?.init.redirect).toBe('error');
  });

  it('turns a 422 into located errors without echoing values', async () => {
    const { client } = recorder(json({ error: 'INVALID_SPEC', errors: [{ code: 'missing_field', path: 'id', message: 'Field is required' }] }, 422));
    const error = await rejection(() => client.importSpec('{"manifestVersion":1}'));
    expect(error).toBeInstanceOf(SpecRejected);
    expect(error instanceof SpecRejected ? error.errors : []).toEqual([{ code: 'missing_field', path: 'id', message: 'Field is required' }]);
  });

  it('lists drafts and rejects a malformed list', async () => {
    const item = { id: DRAFT_ID, integrationId: 'acme-crm', name: 'Acme', revision: 1, state: 'current', manifestDigest: DIGEST, blocked: false, riskCounts: { blocking: 0, warning: 0, info: 1 }, createdAt: 5000 };
    const ok = recorder(json({ items: [item], total: 1, nextOffset: null }));
    expect((await ok.client.listDrafts()).items).toHaveLength(1);
    expect(ok.calls[0]?.url).toBe('/api/integrations/manifest-drafts?offset=0');
    const bad = recorder(json({ items: [{ ...item, manifestDigest: 'nope' }], total: 1, nextOffset: null }));
    expect(await rejection(() => bad.client.listDrafts())).toBeInstanceOf(ApiError);
  });

  it('reads a draft with its latest verification and revision', async () => {
    const { client } = recorder(json({ draft, latestVerification: verification, revision }));
    const view = await client.getDraft(DRAFT_ID);
    expect(view.latestVerification?.verdict).toBe('failed');
    expect(view.revision?.state).toBe('approved');
  });

  it('refuses a draft answer for a different id', async () => {
    const { client } = recorder(json({ draft: { ...draft, id: '00000000-0000-4000-8000-000000000000' }, latestVerification: null, revision: null }));
    expect(await rejection(() => client.getDraft(DRAFT_ID))).toBeInstanceOf(ApiError);
  });

  it('keeps the server refusal code so the page can say what is missing', async () => {
    const { client } = recorder(json({ error: 'VERIFICATION_FAILED' }, 409));
    const error = await rejection(() => client.activate(DRAFT_ID));
    expect(error instanceof ApiError ? [error.status, error.code] : []).toEqual([409, 'VERIFICATION_FAILED']);
  });

  it('runs verification, approval and rollback against the right paths', async () => {
    const { calls, client } = recorder(json({ verification }), json({ revision }), json({ revision: { ...revision, state: 'active', activatedAt: 6000 } }));
    expect((await client.verify(DRAFT_ID)).checks).toHaveLength(1);
    expect((await client.approve(DRAFT_ID)).state).toBe('approved');
    expect((await client.rollback('acme-crm')).state).toBe('active');
    expect(calls.map(call => call.url)).toEqual([
      `/api/integrations/manifest-drafts/${DRAFT_ID}/verify`,
      `/api/integrations/manifest-drafts/${DRAFT_ID}/approve`,
      '/api/integrations/acme-crm/rollback',
    ]);
  });

  it('sends a trimmed reason to revoke and refuses an empty one before any request', async () => {
    const { calls, client } = recorder(json({ revision: { ...revision, state: 'revoked', revokedAt: 7000, revokeReason: 'leaked key' } }));
    expect((await client.revoke(DRAFT_ID, '  leaked key  ')).state).toBe('revoked');
    expect(calls[0]?.init.body).toBe('{"reason":"leaked key"}');
    expect(await rejection(() => client.revoke(DRAFT_ID, '   '))).toBeInstanceOf(TypeError);
    expect(calls).toHaveLength(1);
  });

  it('refuses ids that could change the path before any request', async () => {
    const { calls, client } = recorder();
    expect(await rejection(() => client.getDraft('../settings'))).toBeInstanceOf(TypeError);
    expect(await rejection(() => client.lifecycle('Acme/../x'))).toBeInstanceOf(TypeError);
    expect(calls).toHaveLength(0);
  });

  it('reads the lifecycle audit trail', async () => {
    const audit = [{ id: '3cdb0805-11e2-49bd-a426-b3ae0831bcc7', scopeId: 'default', integrationId: 'acme-crm', draftId: DRAFT_ID, action: 'approved', actor: 'owner', manifestDigest: DIGEST, detail: null, at: 5000 }];
    const { client } = recorder(json({ integrationId: 'acme-crm', active: null, audit }));
    const life = await client.lifecycle('acme-crm');
    expect(life.active).toBeNull();
    expect(life.audit[0]?.action).toBe('approved');
  });

  it('treats a non-owner answer as an ApiError with status 401', async () => {
    const { client } = recorder(json({ error: 'OWNER_AUTH_REQUIRED' }, 401));
    const error = await rejection(() => client.listDrafts());
    expect(error instanceof ApiError ? error.status : 0).toBe(401);
  });
});
