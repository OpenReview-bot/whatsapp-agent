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

export interface IntegrationDraftRoutesDeps {
  drafts: () => IntegrationDraftStore;
  /** #222: sandbox verification; absent means verification is unavailable here. */
  verifier?: SandboxVerifier;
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
      return draft ? c.json({ draft, latestVerification: drafts.latestVerification(id) ?? null }) : c.json({ error: 'DRAFT_NOT_FOUND' }, 404);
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
}
