import { Database } from 'bun:sqlite';
import { describe, expect, it } from 'bun:test';
import { Hono } from 'hono';
import { importIntegrationSpec } from '../src/integrations/manifest';
import { IntegrationDraftStore } from '../src/integrations/manifest-drafts';
import { IntegrationLifecycleStore } from '../src/integrations/integration-lifecycle';
import { registerIntegrationDraftRoutes } from '../src/integrations/routes';
import type { SandboxVerificationReport } from '../src/integrations/sandbox-verify';

/** #223 (AC-28): changed manifest invalidates approval; revoked revision cannot execute; audit preserved. */

const API = 'endpoint:https://api.acme.example/v1';
const spec = (name = 'Acme CRM', extra: Record<string, unknown> = {}) => ({
  manifestVersion: 1, id: 'acme-crm', name, capabilities: ['capability:knowledge'], secrets: [],
  endpoints: [{ ref: API }], tools: [{ name: 'find_contact', effect: 'read', endpoint: API }], ...extra,
});

function setup() {
  const db = new Database(':memory:');
  const drafts = new IntegrationDraftStore(db);
  const lifecycle = new IntegrationLifecycleStore(db, drafts);
  let clock = 1_000;
  const tick = () => (clock += 1_000);
  const importDraft = (value: Record<string, unknown>) => {
    const result = importIntegrationSpec(value);
    if (!result.ok) throw new Error(JSON.stringify(result.errors));
    return drafts.save(result.draft, 'owner', tick()).draft;
  };
  const verify = (draftId: string, verdict: 'passed' | 'failed' = 'passed') => {
    const draft = drafts.get(draftId);
    if (!draft) throw new Error('missing draft');
    const report: SandboxVerificationReport = { manifestDigest: draft.manifestDigest, verdict, checks: [], startedAt: tick(), finishedAt: tick() };
    return drafts.recordVerification(draftId, report, 'owner');
  };
  const ready = (value: Record<string, unknown>) => {
    const draft = importDraft(value);
    verify(draft.id);
    const approved = lifecycle.approve(draft.id, 'owner', tick());
    if (!approved.ok) throw new Error(approved.refusal);
    return draft;
  };
  return { db, drafts, lifecycle, importDraft, verify, ready, tick };
}

describe('integration lifecycle', () => {
  it('activates an approved, verified revision and publishes its tools in the same step', () => {
    const { lifecycle, ready, tick } = setup();
    const draft = ready(spec());
    expect(lifecycle.resolveExecutableTool('acme-crm', 'find_contact')).toEqual({ allowed: false, reason: 'not_published' });
    const active = lifecycle.activate(draft.id, 'owner', tick());
    expect(active).toMatchObject({ ok: true, value: { state: 'active' } });
    expect(lifecycle.resolveExecutableTool('acme-crm', 'find_contact')).toMatchObject({ allowed: true, tool: { draftId: draft.id, effect: 'read' } });
    expect(lifecycle.publishedTools().map(tool => tool.toolName)).toEqual(['find_contact']);
  });

  it('refuses activation without approval, without a passed verification of that digest, or with a blocking review', () => {
    const { lifecycle, importDraft, verify, tick } = setup();
    const unapproved = importDraft(spec());
    expect(lifecycle.activate(unapproved.id, 'owner', tick())).toEqual({ ok: false, refusal: 'not_approved' });
    expect(lifecycle.approve(unapproved.id, 'owner', tick()).ok).toBe(true);
    expect(lifecycle.activate(unapproved.id, 'owner', tick())).toEqual({ ok: false, refusal: 'verification_missing' });
    verify(unapproved.id, 'failed');
    expect(lifecycle.activate(unapproved.id, 'owner', tick())).toEqual({ ok: false, refusal: 'verification_failed' });

    const risky = importDraft(spec('Acme internal', { id: 'acme-internal', endpoints: [{ ref: 'endpoint:https://db.internal/x' }], tools: [] }));
    expect(risky.blocked).toBe(true);
    verify(risky.id);
    expect(lifecycle.approve(risky.id, 'owner', tick()).ok).toBe(true);
    expect(lifecycle.activate(risky.id, 'owner', tick())).toEqual({ ok: false, refusal: 'risk_blocking' });
  });

  it('does not carry an approval to a changed manifest', () => {
    const { lifecycle, ready, importDraft, verify, tick } = setup();
    const first = ready(spec());
    const changed = importDraft(spec('Acme CRM v2'));
    verify(changed.id);
    // The approval belongs to the first digest; the new revision needs its own.
    expect(lifecycle.activate(changed.id, 'owner', tick())).toEqual({ ok: false, refusal: 'not_approved' });
    // The superseded draft can no longer be approved or activated as current.
    expect(lifecycle.approve(first.id, 'owner', tick())).toEqual({ ok: false, refusal: 'draft_superseded' });
    expect(lifecycle.approve(importDraft(spec('Acme CRM v3')).id, 'owner', tick()).ok).toBe(true);
    expect(lifecycle.approve(changed.id, 'owner', tick())).toEqual({ ok: false, refusal: 'draft_superseded' });
  });

  it('stops a revoked revision from executing and never lets it come back', () => {
    const { lifecycle, ready, tick } = setup();
    const draft = ready(spec());
    expect(lifecycle.activate(draft.id, 'owner', tick()).ok).toBe(true);
    expect(lifecycle.revoke(draft.id, 'owner', 'vendor key leaked', tick())).toMatchObject({ ok: true, value: { state: 'revoked', revokeReason: 'vendor key leaked' } });
    expect(lifecycle.resolveExecutableTool('acme-crm', 'find_contact').allowed).toBe(false);
    expect(lifecycle.activate(draft.id, 'owner', tick())).toEqual({ ok: false, refusal: 'revoked' });
    expect(lifecycle.revoke(draft.id, 'owner', 'again', tick())).toEqual({ ok: false, refusal: 'revoked' });
    expect(lifecycle.revoke(draft.id, 'owner', '  ', tick())).toEqual({ ok: false, refusal: 'invalid_input' });
  });

  it('rolls back to the last approved revision that is not revoked, with every check run again', () => {
    const { lifecycle, ready, tick } = setup();
    const v1 = ready(spec());
    expect(lifecycle.activate(v1.id, 'owner', tick()).ok).toBe(true);
    const v2 = ready(spec('Acme CRM v2', { tools: [{ name: 'find_contact', effect: 'read', endpoint: API }, { name: 'list_deals', effect: 'read', endpoint: API }] }));
    expect(lifecycle.activate(v2.id, 'owner', tick()).ok).toBe(true);
    expect(lifecycle.revision(v1.id)?.state).toBe('inactive');
    expect(lifecycle.publishedTools().map(tool => tool.toolName)).toEqual(['find_contact', 'list_deals']);

    const rolled = lifecycle.rollback('acme-crm', 'owner', tick());
    expect(rolled).toMatchObject({ ok: true, value: { draftId: v1.id, state: 'active' } });
    expect(lifecycle.revision(v2.id)?.state).toBe('inactive');
    expect(lifecycle.publishedTools().map(tool => tool.toolName)).toEqual(['find_contact']);
    expect(lifecycle.resolveExecutableTool('acme-crm', 'list_deals')).toEqual({ allowed: false, reason: 'not_published' });

    expect(lifecycle.revoke(v1.id, 'owner', 'rolled back by mistake', tick()).ok).toBe(true);
    expect(lifecycle.rollback('acme-crm', 'owner', tick())).toEqual({ ok: false, refusal: 'not_active' });
  });

  it('keeps an append-only audit of every act', () => {
    const { db, lifecycle, ready, tick } = setup();
    const draft = ready(spec());
    lifecycle.activate(draft.id, 'owner', tick());
    lifecycle.revoke(draft.id, 'owner', 'retired', tick());
    expect(lifecycle.auditTrail('acme-crm').map(entry => entry.action)).toEqual(['approved', 'activated', 'revoked']);
    expect(() => db.run("UPDATE integration_audit SET actor = 'someone'")).toThrow('append-only');
    expect(() => db.run('DELETE FROM integration_audit')).toThrow('append-only');
    expect(lifecycle.auditTrail('acme-crm')).toHaveLength(3);
  });
});

describe('integration lifecycle routes', () => {
  it('lets the owner approve, activate, revoke and read the lifecycle, naming each refusal', async () => {
    const { drafts, lifecycle, importDraft, verify } = setup();
    const hono = new Hono();
    registerIntegrationDraftRoutes(hono, { drafts: () => drafts, lifecycle: () => lifecycle, now: () => 50_000 }, () => true);
    const draft = importDraft(spec());
    const post = (path: string, body?: unknown) => hono.request(path, {
      method: 'POST', ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    });
    const base = `/api/integrations/manifest-drafts/${draft.id}`;
    expect((await post(`${base}/activate`)).status).toBe(409);
    expect((await post(`${base}/approve`)).status).toBe(200);
    const missing = await post(`${base}/activate`);
    expect(missing.status).toBe(409);
    expect(await missing.json()).toEqual({ error: 'VERIFICATION_MISSING' });
    verify(draft.id);
    expect(await (await post(`${base}/activate`)).json()).toMatchObject({ revision: { state: 'active', activatedAt: 50_000 } });
    expect(await (await hono.request('/api/integrations/published-tools')).json()).toMatchObject({ tools: [{ toolName: 'find_contact' }] });
    expect((await post(`${base}/revoke`, {})).status).toBe(400);
    expect(await (await post(`${base}/revoke`, { reason: 'retired' })).json()).toMatchObject({ revision: { state: 'revoked' } });
    const life = await (await hono.request('/api/integrations/acme-crm/lifecycle')).json();
    expect(life).toMatchObject({ integrationId: 'acme-crm', active: null });
    expect(await (await hono.request(base)).json()).toMatchObject({ revision: { state: 'revoked' } });
  });

  it('requires the owner', async () => {
    const { drafts, lifecycle } = setup();
    const hono = new Hono();
    registerIntegrationDraftRoutes(hono, { drafts: () => drafts, lifecycle: () => lifecycle }, () => false);
    expect((await hono.request('/api/integrations/manifest-drafts/30000000-0000-4000-8000-000000000001/approve', { method: 'POST' })).status).toBe(401);
    expect((await hono.request('/api/integrations/acme-crm/rollback', { method: 'POST' })).status).toBe(401);
    expect((await hono.request('/api/integrations/published-tools')).status).toBe(401);
  });
});
