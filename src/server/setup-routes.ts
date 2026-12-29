import type { Hono } from 'hono';
import type { SetupProgressStore } from '../domain/setup-progress-store';
import { SETUP_STEPS, deriveSetupState, retiredModelSwap, type SetupProbes, type SetupStepId } from '../domain/setup-state';
import { logEvent } from '../observability/safe-log';
import { isAppLocalOwner, isAppOwnerSession } from './dashboard-auth';

/**
 * #927 part 2: the setup checklist the wizard reads. Every call runs its probes now: the persona,
 * the transport, and, when the owner asks, one short test call to the AI provider. A probe that
 * fails or times out reads as needing attention, never as done. Nothing here reads or returns a key.
 */
export type WhatsAppProbeState = NonNullable<SetupProbes['whatsapp']>['state'];

export interface SetupRoutesDeps {
  brandId: string;
  progress: SetupProgressStore;
  personaSaved: () => boolean;
  whatsappState: () => Promise<WhatsAppProbeState>;
  freshInstall: () => boolean;
  ai: { configured: () => boolean; check: (signal: AbortSignal) => Promise<boolean> };
  model?: () => { configured: string | undefined; supported: readonly string[]; fallback: string };
  /** How long the provider check may take before it counts as no answer. */
  aiTimeoutMs?: number;
}

const BASE = '/api/setup';
const isStep = (value: string): value is SetupStepId => SETUP_STEPS.some((step) => step === value);
/** A provider check costs a call, so one answer is reused for this long. */
const AI_CHECK_REUSE_MS = 30_000;

async function within<T>(ms: number, run: (signal: AbortSignal) => Promise<T>, fallback: T): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<T>((resolve) => { timer = setTimeout(() => { controller.abort(); resolve(fallback); }, ms); });
  try {
    return await Promise.race([run(controller.signal).catch(() => fallback), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export function registerSetupRoutes(app: Hono, deps: SetupRoutesDeps): void {
  for (const path of [BASE, `${BASE}/*`]) {
    app.use(path, async (c, next) => {
      if (!isAppOwnerSession(app, c) && !isAppLocalOwner(app)) return c.json({ error: 'Owner access required' }, 403);
      return next();
    });
  }
  let lastAiCheck: { at: number; answered: boolean } | undefined;

  app.get(`${BASE}/state`, async (c) => {
    const now = Date.now();
    const configured = deps.ai.configured();
    let answered: boolean | undefined;
    if (configured && c.req.query('checkAi') === '1') {
      if (lastAiCheck && now - lastAiCheck.at < AI_CHECK_REUSE_MS) answered = lastAiCheck.answered;
      else {
        answered = await within(deps.aiTimeoutMs ?? 15_000, deps.ai.check, false);
        lastAiCheck = { at: now, answered };
        if (!answered) logEvent('warn', 'setup_ai_check_no_answer', {});
      }
    }
    const probes: SetupProbes = {
      businessProfile: { saved: deps.personaSaved() },
      whatsapp: { state: await within(5_000, () => deps.whatsappState(), 'unknown') },
      aiProvider: answered === undefined ? { configured } : { configured, answered },
      freshInstall: deps.freshInstall(),
    };
    const model = deps.model?.();
    const retiredModel = model ? retiredModelSwap(model.configured, model.supported, model.fallback) : undefined;
    return c.json({ ...deriveSetupState(probes, deps.progress.read(deps.brandId)), ...(retiredModel ? { retiredModel } : {}), checkedAt: now });
  });

  for (const action of ['skip', 'resume'] as const) {
    app.post(`${BASE}/steps/:step/${action}`, (c) => {
      const step = c.req.param('step');
      if (!isStep(step)) return c.json({ error: 'Unknown setup step' }, 404);
      if (action === 'skip') deps.progress.skip(deps.brandId, step);
      else deps.progress.resume(deps.brandId, step);
      return c.json({ step, skipped: action === 'skip' });
    });
  }

  app.post(`${BASE}/dismiss`, async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    const dismissed = typeof body === 'object' && body !== null && 'dismissed' in body ? body.dismissed : undefined;
    if (typeof dismissed !== 'boolean') return c.json({ error: 'dismissed must be true or false' }, 400);
    deps.progress.setDismissed(deps.brandId, dismissed);
    return c.json({ dismissed });
  });
}
