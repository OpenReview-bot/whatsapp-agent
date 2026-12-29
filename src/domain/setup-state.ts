/**
 * #927 part 1: where a new install stands on its first-run setup. Each step's state comes from a
 * live probe the caller ran just now; a probe that wasn't run or didn't answer never counts as done.
 * The owner may skip a step and come back to it. Only a fresh install opens the wizard by itself.
 * Inspired by matheusmongarde/zapflow (MIT).
 */
export const SETUP_STEPS = ['business_profile', 'whatsapp', 'ai_provider'] as const;
export type SetupStepId = typeof SETUP_STEPS[number];

export type SetupStepStatus = 'done' | 'skipped' | 'todo' | 'attention';

export interface SetupProbes {
  /** Whether a persona with a business name and tone is saved. */
  readonly businessProfile?: { readonly saved: boolean };
  /** The transport's state as it reports it now. */
  readonly whatsapp?: { readonly state: 'connected' | 'connecting' | 'disconnected' | 'disabled' | 'unknown' };
  /** Whether a model key is set, and whether a test call to the provider just answered. */
  readonly aiProvider?: { readonly configured: boolean; readonly answered?: boolean };
  /** No chats and no saved persona yet. */
  readonly freshInstall: boolean;
}

export interface SetupProgress {
  readonly skipped: ReadonlySet<SetupStepId>;
  /** The owner closed the wizard; it stays reachable from Settings. */
  readonly dismissed: boolean;
}

export interface SetupStepView { readonly id: SetupStepId; readonly status: SetupStepStatus; readonly reason: string }
export interface SetupState { readonly steps: readonly SetupStepView[]; readonly complete: boolean; readonly showWizard: boolean }

function probeStep(id: SetupStepId, probes: SetupProbes): { status: 'done' | 'todo' | 'attention'; reason: string } {
  if (id === 'business_profile') {
    if (!probes.businessProfile) return { status: 'attention', reason: 'not_checked' };
    return probes.businessProfile.saved ? { status: 'done', reason: 'saved' } : { status: 'todo', reason: 'not_saved' };
  }
  if (id === 'whatsapp') {
    const state = probes.whatsapp?.state;
    if (state === undefined || state === 'unknown') return { status: 'attention', reason: 'not_checked' };
    if (state === 'connected') return { status: 'done', reason: 'connected' };
    if (state === 'connecting') return { status: 'attention', reason: 'connecting' };
    return { status: 'todo', reason: state };
  }
  const ai = probes.aiProvider;
  if (!ai) return { status: 'attention', reason: 'not_checked' };
  if (!ai.configured) return { status: 'todo', reason: 'no_key' };
  if (ai.answered === true) return { status: 'done', reason: 'answered' };
  return { status: 'attention', reason: ai.answered === false ? 'no_answer' : 'not_checked' };
}

/** The checklist from this moment's probes and the owner's skips. */
export function deriveSetupState(probes: SetupProbes, progress: SetupProgress): SetupState {
  const steps = SETUP_STEPS.map((id): SetupStepView => {
    const probed = probeStep(id, probes);
    // A step proven done stays done even if it was skipped before; a skip only hides what isn't.
    if (probed.status !== 'done' && progress.skipped.has(id)) return { id, status: 'skipped', reason: probed.reason };
    return { id, status: probed.status, reason: probed.reason };
  });
  const complete = steps.every((step) => step.status === 'done');
  return { steps, complete, showWizard: probes.freshInstall && !progress.dismissed && !complete };
}

/** A model the config names that this build no longer offers, and the current default to use instead. */
export function retiredModelSwap(configured: string | undefined, supported: readonly string[], fallback: string): { from: string; to: string } | undefined {
  const model = configured?.trim();
  if (!model || supported.length === 0 || supported.includes(model)) return undefined;
  return { from: model, to: fallback };
}

/** The Settings model to answer with: a retired one falls back to the provider's own choice. */
export function liveSettingsModel(configured: string | undefined, supported: readonly string[]): string | undefined {
  const model = configured?.trim();
  if (!model) return undefined;
  return supported.length === 0 || supported.includes(model) ? model : undefined;
}
