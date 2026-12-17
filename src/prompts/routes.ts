/**
 * #459: a read-only window on what a scope currently resolves to. It composes and reports;
 * it cannot create, publish or roll back anything, and it never touches the moderator.
 * Publishing stays an explicit owner action through the store, not a route here.
 */
import type { Context, Hono } from 'hono';
import { resolvePrompt } from './publish';
import type { PromptVersionStore } from './prompt-versions';

export interface OwnerPromptReport {
  /** The store to read; a runtime without it answers 503 rather than an empty prompt. */
  store: Pick<PromptVersionStore, 'pointedVersion'>;
}

export function registerOwnerPromptRoutes(
  app: Hono, report: OwnerPromptReport, isOwner: (context: Context) => boolean
): void {
  app.get('/api/prompts/:scopeId/composed', (context) => {
    context.header('Cache-Control', 'no-store');
    if (!isOwner(context)) return context.json({ error: 'Owner authentication required' }, 403);
    const scopeId = context.req.param('scopeId').trim();
    if (!scopeId || scopeId.length > 128) return context.json({ error: 'Invalid scope' }, 400);
    try {
      return context.json(resolvePrompt(report.store, scopeId));
    } catch {
      return context.json({ error: 'Prompt versions unavailable' }, 503);
    }
  });
}
