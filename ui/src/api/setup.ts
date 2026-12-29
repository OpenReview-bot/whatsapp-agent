import { BASE_URL, handleResponse } from './http';
import { type ContractOutput, array, boolean, fields, number, oneOf, optional, string } from './response-contract-primitives';

/** #927: the first-run setup checklist, from probes the server runs on each read. */
export const SETUP_STEPS = ['business_profile', 'whatsapp', 'ai_provider'] as const;
export type SetupStepId = typeof SETUP_STEPS[number];

const step = fields({ id: oneOf(...SETUP_STEPS), status: oneOf('done', 'skipped', 'todo', 'attention'), reason: string });
const state = fields({
  steps: array(step), complete: boolean, showWizard: boolean, checkedAt: number,
  retiredModel: optional(fields({ from: string, to: string })),
});
const stepChange = fields({ step: oneOf(...SETUP_STEPS), skipped: boolean });
const dismissed = fields({ dismissed: boolean });

export type SetupStateView = ContractOutput<typeof state>;
export type SetupStepView = ContractOutput<typeof step>;

const post = (body?: unknown): RequestInit => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

export const setupApi = {
  /** With checkAi, the server makes one short test call to the AI provider. */
  async state(options: { checkAi?: boolean; signal?: AbortSignal } = {}): Promise<SetupStateView> {
    const res = await fetch(`${BASE_URL}/setup/state${options.checkAi ? '?checkAi=1' : ''}`, { cache: 'no-store', signal: options.signal });
    return handleResponse(res, 'Failed to load the setup checklist', state);
  },
  async setSkipped(id: SetupStepId, skipped: boolean): Promise<boolean> {
    const res = await fetch(`${BASE_URL}/setup/steps/${id}/${skipped ? 'skip' : 'resume'}`, post());
    return (await handleResponse(res, 'Failed to update the step', stepChange)).skipped;
  },
  async setDismissed(value: boolean): Promise<boolean> {
    return (await handleResponse(await fetch(`${BASE_URL}/setup/dismiss`, post({ dismissed: value })), 'Failed to update the wizard', dismissed)).dismissed;
  },
};
