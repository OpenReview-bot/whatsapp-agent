import { BASE_URL, handleResponse } from './http';
import { type ContractOutput, array, boolean, fields, number, oneOf, optionalNumber, string } from './response-contract-primitives';

/** #931: a client's deliverables and approval rounds, as the owner routes return them. */
export const DELIVERABLE_STATUSES = ['draft', 'awaiting_client', 'changes_requested', 'approved', 'cancelled'] as const;

const change = fields({ changeRound: number, note: string, at: number });
const deliverable = fields({
  id: string, chatId: string, title: string, includedRounds: number, status: oneOf(...DELIVERABLE_STATUSES),
  round: number, changeRounds: number, awaitingSince: optionalNumber, clientWaitMs: number, satisfaction: optionalNumber,
  updatedAt: number, changes: array(change),
});
const list = fields({ deliverables: array(deliverable) });
const one = fields({ deliverable });
const drafted = fields({ drafted: boolean });

export type DeliverableView = ContractOutput<typeof deliverable>;

/** Deliverables live under the runtime brand; the cockpit uses the default workspace. */
const path = (suffix = '', brandId = 'default') => `${BASE_URL}/brands/${encodeURIComponent(brandId)}/deliverables${suffix}`;
const post = (body?: unknown): RequestInit => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

export const deliverablesApi = {
  async list(chatId: string, signal?: AbortSignal): Promise<DeliverableView[]> {
    const res = await fetch(path(`?chatId=${encodeURIComponent(chatId)}`), { cache: 'no-store', signal });
    return (await handleResponse(res, 'Failed to load deliverables', list)).deliverables;
  },
  async create(chatId: string, title: string, includedRounds: number): Promise<DeliverableView> {
    return (await handleResponse(await fetch(path(), post({ chatId, title, includedRounds })), 'Failed to save the deliverable', one)).deliverable;
  },
  /** Opens a round; the request waits in the chat as a draft for the owner to send. */
  async requestApproval(id: string): Promise<DeliverableView> {
    return (await handleResponse(await fetch(path(`/${encodeURIComponent(id)}/request`), post()), 'Failed to draft the approval request', one)).deliverable;
  },
  async requestSatisfaction(id: string): Promise<boolean> {
    return (await handleResponse(await fetch(path(`/${encodeURIComponent(id)}/satisfaction-request`), post()), 'Failed to draft the question', drafted)).drafted;
  },
  async cancel(id: string): Promise<DeliverableView> {
    return (await handleResponse(await fetch(path(`/${encodeURIComponent(id)}/cancel`), post()), 'Failed to cancel the deliverable', one)).deliverable;
  },
};
