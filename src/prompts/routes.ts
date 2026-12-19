/**
 * #459: the operator surface for prompt versions. Owner-only: list versions,
 * create drafts, diff, run the version test, publish through the gate, and roll
 * back. The platform layer is code-owned, so drafts against it are refused here;
 * every other layer publishes only through the gate.
 */
import type { Context, Hono } from 'hono';
import { MediaTooLargeError, readRequestBodyTextWithCap } from '../agent/media-bounds';
import { publishVersion, resolvePrompt, type PublishGateContext } from './publish';
import {
  PROMPT_LAYERS,
  PromptVersionError,
  type PromptLayer,
  type PromptVersion,
  type PromptVersionStore,
} from './prompt-versions';
import { runVersionTest, type VersionTestVerdict } from './version-test';
import { diffVersionContents } from './wiring';

export interface OwnerPromptReport {
  /** The store to read and write; a runtime without it answers 503 rather than an empty prompt. */
  store: Pick<PromptVersionStore, 'pointedVersion' | 'listVersions' | 'createDraft' | 'getVersion' | 'movePointer' | 'rollbackPointer'>;
  /** Code-owned platform text, for resolving; drafts against the platform layer are refused. */
  platformText?: string;
  /** Live publish-gate facts (provider configured, channel connected). */
  gateContext?: () => { providerConfigured?: boolean; channelConnected?: boolean };
  /** Version-test override (tests); defaults to the evaluation-lab replay. */
  versionTest?: (version: PromptVersion) => Promise<VersionTestVerdict>;
  /** Called after a publish or rollback moves a pointer, so live agents re-read their text. */
  onPointerMoved?: (scopeId: string, layer: PromptLayer) => void;
}

const MAX_BODY_BYTES = 64 * 1024;

function isLayer(value: unknown): value is PromptLayer {
  return typeof value === 'string' && (PROMPT_LAYERS as readonly string[]).includes(value);
}

function versionSummary(version: PromptVersion, pointedId: string | undefined): Record<string, unknown> {
  return {
    id: version.id,
    layer: version.layer,
    version: version.version,
    contentHash: version.contentHash,
    createdAt: version.createdAt,
    ...(version.publishedAt !== undefined ? { publishedAt: version.publishedAt } : {}),
    ...(version.baseVersionId ? { baseVersionId: version.baseVersionId } : {}),
    pointed: version.id === pointedId,
  };
}

async function readJsonBody(context: Context): Promise<Record<string, unknown> | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readRequestBodyTextWithCap(context.req.raw, MAX_BODY_BYTES));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    return Object.fromEntries(Object.entries(parsed));
  } catch (error) {
    if (error instanceof MediaTooLargeError) throw error;
    return undefined;
  }
}

export function registerOwnerPromptRoutes(
  app: Hono, report: OwnerPromptReport, isOwner: (context: Context) => boolean
): void {
  const guard = (context: Context): { scopeId: string } | Response => {
    context.header('Cache-Control', 'no-store');
    if (!isOwner(context)) return context.json({ error: 'Owner authentication required' }, 403);
    const scopeId = (context.req.param('scopeId') ?? '').trim();
    if (!scopeId || scopeId.length > 128) return context.json({ error: 'Invalid scope' }, 400);
    return { scopeId };
  };

  app.get('/api/prompts/:scopeId/composed', (context) => {
    const checked = guard(context);
    if (checked instanceof Response) return checked;
    try {
      return context.json(resolvePrompt(report.store, checked.scopeId));
    } catch {
      return context.json({ error: 'Prompt versions unavailable' }, 503);
    }
  });

  app.get('/api/prompts/:scopeId/versions', (context) => {
    const checked = guard(context);
    if (checked instanceof Response) return checked;
    const layer = context.req.query('layer') ?? 'tenant';
    if (!isLayer(layer)) return context.json({ error: 'Invalid layer' }, 400);
    try {
      const pointed = report.store.pointedVersion(checked.scopeId, layer);
      const versions = report.store.listVersions(checked.scopeId, layer)
        .map((version) => versionSummary(version, pointed?.id));
      return context.json({ scopeId: checked.scopeId, layer, pointedVersionId: pointed?.id ?? null, versions });
    } catch {
      return context.json({ error: 'Prompt versions unavailable' }, 503);
    }
  });

  app.get('/api/prompts/:scopeId/versions/:versionId', (context) => {
    const checked = guard(context);
    if (checked instanceof Response) return checked;
    const version = report.store.getVersion(context.req.param('versionId'));
    if (!version || version.scopeId !== checked.scopeId) return context.json({ error: 'Version not found' }, 404);
    const pointed = report.store.pointedVersion(checked.scopeId, version.layer);
    return context.json({ version: { ...versionSummary(version, pointed?.id), content: version.content } });
  });

  app.post('/api/prompts/:scopeId/versions', async (context) => {
    const checked = guard(context);
    if (checked instanceof Response) return checked;
    let body: Record<string, unknown> | undefined;
    try {
      body = await readJsonBody(context);
    } catch {
      return context.json({ error: 'Request body too large' }, 413);
    }
    if (!body || !isLayer(body.layer) || typeof body.content !== 'string') {
      return context.json({ error: 'A layer and content are required' }, 400);
    }
    if (body.layer === 'platform') {
      return context.json({ error: 'The platform layer is code-owned and cannot be drafted' }, 403);
    }
    try {
      const draft = report.store.createDraft({
        scopeId: checked.scopeId,
        layer: body.layer,
        content: body.content,
        ...(typeof body.baseVersionId === 'string' ? { baseVersionId: body.baseVersionId } : {}),
      });
      return context.json({ version: { ...versionSummary(draft, undefined), content: draft.content } }, 201);
    } catch (error) {
      if (error instanceof PromptVersionError && error.code === 'stale_base') {
        return context.json({ error: error.message, code: error.code }, 409);
      }
      if (error instanceof PromptVersionError) return context.json({ error: error.message, code: error.code }, 422);
      return context.json({ error: 'Prompt versions unavailable' }, 503);
    }
  });

  app.get('/api/prompts/:scopeId/diff', (context) => {
    const checked = guard(context);
    if (checked instanceof Response) return checked;
    const from = report.store.getVersion(context.req.query('from') ?? '');
    const to = report.store.getVersion(context.req.query('to') ?? '');
    if (!from || !to || from.scopeId !== checked.scopeId || to.scopeId !== checked.scopeId || from.layer !== to.layer) {
      return context.json({ error: 'Both versions must exist in this scope and layer' }, 404);
    }
    return context.json({ from: from.id, to: to.id, layer: from.layer, ...diffVersionContents(from.content, to.content) });
  });

  app.post('/api/prompts/:scopeId/test', async (context) => {
    const checked = guard(context);
    if (checked instanceof Response) return checked;
    let body: Record<string, unknown> | undefined;
    try {
      body = await readJsonBody(context);
    } catch {
      return context.json({ error: 'Request body too large' }, 413);
    }
    const version = typeof body?.versionId === 'string' ? report.store.getVersion(body.versionId) : undefined;
    if (!version || version.scopeId !== checked.scopeId) return context.json({ error: 'Version not found' }, 404);
    const verdict = report.versionTest
      ? await report.versionTest(version)
      : await runVersionTest(report.store, { versionId: version.id });
    return context.json({ versionId: version.id, ...verdict });
  });

  app.post('/api/prompts/:scopeId/publish', async (context) => {
    const checked = guard(context);
    if (checked instanceof Response) return checked;
    let body: Record<string, unknown> | undefined;
    try {
      body = await readJsonBody(context);
    } catch {
      return context.json({ error: 'Request body too large' }, 413);
    }
    const version = typeof body?.versionId === 'string' ? report.store.getVersion(body.versionId) : undefined;
    if (!version || version.scopeId !== checked.scopeId) return context.json({ error: 'Version not found' }, 404);
    const gate: PublishGateContext = {
      versionTest: report.versionTest ?? ((candidate) => runVersionTest(report.store, { versionId: candidate.id })),
      ...report.gateContext?.(),
      ...(typeof body?.expectedContentHash === 'string' ? { expectedContentHash: body.expectedContentHash } : {}),
    };
    const result = await publishVersion(report.store, { versionId: version.id, gate });
    if (!result.published) {
      return context.json({
        published: false,
        error: result.detail ?? result.reason ?? 'Publish refused',
        reason: result.reason,
        detail: result.detail,
        ...(result.failingCaseIds ? { failingCaseIds: result.failingCaseIds } : {}),
      }, 422);
    }
    report.onPointerMoved?.(checked.scopeId, version.layer);
    return context.json({ published: true, version: result.version ? versionSummary(result.version, result.version.id) : null });
  });

  app.post('/api/prompts/:scopeId/rollback', async (context) => {
    const checked = guard(context);
    if (checked instanceof Response) return checked;
    let body: Record<string, unknown> | undefined;
    try {
      body = await readJsonBody(context);
    } catch {
      return context.json({ error: 'Request body too large' }, 413);
    }
    if (!isLayer(body?.layer)) return context.json({ error: 'A layer is required' }, 400);
    try {
      const rolled = report.store.rollbackPointer(checked.scopeId, body.layer);
      report.onPointerMoved?.(checked.scopeId, body.layer);
      return context.json({ rolledBack: true, version: versionSummary(rolled, rolled.id) });
    } catch (error) {
      if (error instanceof PromptVersionError) return context.json({ error: error.message, code: error.code }, 422);
      return context.json({ error: 'Prompt versions unavailable' }, 503);
    }
  });
}
