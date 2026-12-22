/**
 * #221 slice 2: owner routes for importing integration specs as drafts.
 *
 * The import parses the spec with `importIntegrationSpec` (no network, no model) and stores the
 * result as the integration's next draft revision. Errors are returned located and never echo a
 * value from the spec. Nothing here approves or activates an integration.
 */
import type { Context, Hono } from 'hono';
import { MediaTooLargeError, readRequestBodyTextWithCap } from '../agent/media-bounds';
import { importIntegrationSpec, MAX_INTEGRATION_SPEC_BYTES } from './manifest';
import type { IntegrationDraftStore } from './manifest-drafts';
import type { SandboxVerifier } from './sandbox-verify';
import type { IntegrationLifecycleStore, LifecycleRefusal, LifecycleResult } from './integration-lifecycle';

export interface IntegrationDraftRoutesDeps {
  drafts: () => IntegrationDraftStore;
  /** #222: sandbox verification; absent means verification is unavailable here. */
  verifier?: SandboxVerifier;
  /** #223: approval, activation, revocation and rollback. */
  lifecycle?: () => IntegrationLifecycleStore;
  now?: () => number;
}

const BASE = '/api/integrations/manifest-drafts';
const INTEGRATION_ID = /^[a-z][a-z0-9-]{1,62}[a-z0-9]$/;
const DRAFT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const OFFSET = /^(?:0|[1-9][0-9]{0,5})$/;

export function registerIntegrationDraftRoutes(app: Hono, deps: IntegrationDraftRoutesDeps, isOwner: (c: Context) => boolean): void {
  const denied = (c: Context): Response | undefined => {
    c.header('Cache-Control', 'no-store');
    return isOwner(c) ? undefined : c.json({ error: 'OWNER_AUTH_REQUIRED' }, 401);
  };

  app.post(BASE, async (c) => {
    const refused = denied(c);
    if (refused) return refused;
    if (!/^application\/json(?:\s*;|\s*$)/i.test(c.req.header('content-type') ?? '')) {
      return c.json({ error: 'JSON_REQUIRED' }, 415);
    }
    let text: string;
    try {
      text = await readRequestBodyTextWithCap(c.req.raw, MAX_INTEGRATION_SPEC_BYTES);
    } catch (error) {
      if (error instanceof MediaTooLargeError) return c.json({ error: 'SPEC_TOO_LARGE', limitBytes: MAX_INTEGRATION_SPEC_BYTES }, 413);
      return c.json({ error: 'INVALID_REQUEST' }, 400);
    }
    const result = importIntegrationSpec(text);
    if (!result.ok) return c.json({ error: 'INVALID_SPEC', errors: result.errors }, 422);
    try {
      const saved = deps.drafts().save(result.draft, 'owner', deps.now?.() ?? Date.now());
      return c.json(saved, saved.created ? 201 : 200);
    } catch {
      return c.json({ error: 'INTEGRATION_DRAFTS_UNAVAILABLE' }, 503);
    }
  });

  app.get(BASE, (c) => {
    const refused = denied(c);
    if (refused) return refused;
    const query = new URL(c.req.url).searchParams;
    const keys = [...query.keys()];
    if (new Set(keys).size !== keys.length || keys.some(key => !['offset', 'includeSuperseded', 'integrationId'].includes(key))) {
      return c.json({ error: 'INVALID_REQUEST' }, 400);
    }
    const offset = query.get('offset');
    const superseded = query.get('includeSuperseded');
    const integrationId = query.get('integrationId');
    if ((offset !== null && !OFFSET.test(offset)) || (superseded !== null && superseded !== 'true' && superseded !== 'false')
      || (integrationId !== null && !INTEGRATION_ID.test(integrationId))) {
      return c.json({ error: 'INVALID_REQUEST' }, 400);
    }
    try {
      if (integrationId !== null) return c.json({ integrationId, items: deps.drafts().history(integrationId) });
      return c.json(deps.drafts().list({ offset: offset === null ? 0 : Number(offset), includeSuperseded: superseded === 'true' }));
    } catch {
      return c.json({ error: 'INTEGRATION_DRAFTS_UNAVAILABLE' }, 503);
    }
  });

  app.get(`${BASE}/:id`, (c) => {
    const refused = denied(c);
    if (refused) return refused;
    const id = c.req.param('id');
    if (!DRAFT_ID.test(id)) return c.json({ error: 'INVALID_REQUEST' }, 400);
    try {
      const drafts = deps.drafts();
      const draft = drafts.get(id);
      return draft
        ? c.json({ draft, latestVerification: drafts.latestVerification(id) ?? null, revision: deps.lifecycle?.().revision(id) ?? null })
        : c.json({ error: 'DRAFT_NOT_FOUND' }, 404);
    } catch {
      return c.json({ error: 'INTEGRATION_DRAFTS_UNAVAILABLE' }, 503);
    }
  });

  // #222: run the sandbox verification against this draft's exact manifest. The owner starts it;
  // it reaches only the manifest's declared endpoints through the SSRF guard, sends no credentials
  // and no writes, and records the run. A failed run blocks activation only.
  const running = new Set<string>();
  app.post(`${BASE}/:id/verify`, async (c) => {
    const refused = denied(c);
    if (refused) return refused;
    const id = c.req.param('id');
    if (!DRAFT_ID.test(id)) return c.json({ error: 'INVALID_REQUEST' }, 400);
    if (!deps.verifier) return c.json({ error: 'VERIFICATION_UNAVAILABLE' }, 503);
    if (running.has(id)) return c.json({ error: 'VERIFICATION_RUNNING' }, 409);
    let drafts: IntegrationDraftStore;
    try {
      drafts = deps.drafts();
    } catch {
      return c.json({ error: 'INTEGRATION_DRAFTS_UNAVAILABLE' }, 503);
    }
    const draft = drafts.get(id);
    if (!draft) return c.json({ error: 'DRAFT_NOT_FOUND' }, 404);
    if (draft.state !== 'current') return c.json({ error: 'DRAFT_SUPERSEDED' }, 409);
    running.add(id);
    try {
      const report = await deps.verifier.verify(draft.manifest, draft.manifestDigest);
      const verification = drafts.recordVerification(id, report, 'owner');
      return c.json({ verification });
    } catch {
      return c.json({ error: 'VERIFICATION_FAILED_TO_RUN' }, 503);
    } finally {
      running.delete(id);
    }
  });

  registerLifecycleRoutes(app, deps, denied);
}

const REFUSAL_STATUS: Record<LifecycleRefusal, 400 | 404 | 409> = {
  invalid_input: 400, draft_not_found: 404, draft_superseded: 409, already_approved: 409, not_approved: 409,
  digest_changed: 409, risk_changed: 409, risk_blocking: 409, verification_missing: 409, verification_failed: 409,
  revoked: 409, already_active: 409, not_active: 409, no_rollback_target: 409,
};

/**
 * #223: owner acts on exact revisions. Each refusal is returned by name, so the dashboard can say
 * what is missing (approval, a passed verification, a non-blocking review).
 */
function registerLifecycleRoutes(app: Hono, deps: IntegrationDraftRoutesDeps, denied: (c: Context) => Response | undefined): void {
  const answer = <T>(c: Context, run: (store: IntegrationLifecycleStore) => LifecycleResult<T>, key: string) => {
    if (!deps.lifecycle) return c.json({ error: 'INTEGRATION_LIFECYCLE_UNAVAILABLE' }, 503);
    try {
      const result = run(deps.lifecycle());
      return result.ok ? c.json({ [key]: result.value }) : c.json({ error: result.refusal.toUpperCase() }, REFUSAL_STATUS[result.refusal]);
    } catch {
      return c.json({ error: 'INTEGRATION_LIFECYCLE_UNAVAILABLE' }, 503);
    }
  };
  const now = () => deps.now?.() ?? Date.now();

  for (const act of ['approve', 'activate'] as const) {
    app.post(`${BASE}/:id/${act}`, (c) => {
      const refused = denied(c);
      if (refused) return refused;
      const id = c.req.param('id');
      if (!DRAFT_ID.test(id)) return c.json({ error: 'INVALID_REQUEST' }, 400);
      return answer(c, store => (act === 'approve' ? store.approve(id, 'owner', now()) : store.activate(id, 'owner', now())), 'revision');
    });
  }

  app.post(`${BASE}/:id/revoke`, async (c) => {
    const refused = denied(c);
    if (refused) return refused;
    const id = c.req.param('id');
    if (!DRAFT_ID.test(id)) return c.json({ error: 'INVALID_REQUEST' }, 400);
    let reason: unknown;
    try {
      const text = await readRequestBodyTextWithCap(c.req.raw, 2048);
      const body: unknown = JSON.parse(text);
      reason = typeof body === 'object' && body !== null && 'reason' in body ? body.reason : undefined;
    } catch {
      return c.json({ error: 'INVALID_REQUEST' }, 400);
    }
    if (typeof reason !== 'string') return c.json({ error: 'REASON_REQUIRED' }, 400);
    return answer(c, store => store.revoke(id, 'owner', reason, now()), 'revision');
  });

  app.post('/api/integrations/:integrationId/rollback', (c) => {
    const refused = denied(c);
    if (refused) return refused;
    const integrationId = c.req.param('integrationId');
    if (!INTEGRATION_ID.test(integrationId)) return c.json({ error: 'INVALID_REQUEST' }, 400);
    return answer(c, store => store.rollback(integrationId, 'owner', now()), 'revision');
  });

  app.get('/api/integrations/:integrationId/lifecycle', (c) => {
    const refused = denied(c);
    if (refused) return refused;
    const integrationId = c.req.param('integrationId');
    if (!INTEGRATION_ID.test(integrationId)) return c.json({ error: 'INVALID_REQUEST' }, 400);
    if (!deps.lifecycle) return c.json({ error: 'INTEGRATION_LIFECYCLE_UNAVAILABLE' }, 503);
    try {
      const store = deps.lifecycle();
      return c.json({ integrationId, active: store.activeRevision(integrationId) ?? null, audit: store.auditTrail(integrationId) });
    } catch {
      return c.json({ error: 'INTEGRATION_LIFECYCLE_UNAVAILABLE' }, 503);
    }
  });

  app.get('/api/integrations/published-tools', (c) => {
    const refused = denied(c);
    if (refused) return refused;
    if (!deps.lifecycle) return c.json({ error: 'INTEGRATION_LIFECYCLE_UNAVAILABLE' }, 503);
    try {
      return c.json({ tools: deps.lifecycle().publishedTools() });
    } catch {
      return c.json({ error: 'INTEGRATION_LIFECYCLE_UNAVAILABLE' }, 503);
    }
  });
}
