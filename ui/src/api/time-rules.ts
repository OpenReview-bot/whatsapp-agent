import { BASE_URL, handleResponse } from './http';
import { type ContractOutput, array, boolean, fields, number, oneOf, optionalNumber, optionalString, string } from './response-contract-primitives';

/** #926: the owner's time rules, as /api/crm/time-rules returns them. */
export const SALES_STAGES = ['discovery', 'value_framing', 'objection_handling', 'closing', 'post_sale', 'lost'] as const;
export const CONTACT_STAGES = ['lead', 'qualified', 'negotiation', 'customer', 'vip', 'archived'] as const;
export const CONDITION_TYPES = ['deal_stage_age', 'no_customer_message', 'no_purchase'] as const;
export const ACTION_TYPES = ['notify_owner', 'add_tag', 'set_stage'] as const;

const condition = fields({ type: oneOf(...CONDITION_TYPES), stage: optionalString, hours: optionalNumber, days: optionalNumber });
const action = fields({ type: oneOf(...ACTION_TYPES), title: optionalString, tagName: optionalString, stage: optionalString });
const rule = fields({ id: string, name: string, enabled: boolean, condition, actions: array(action) });
const ruleList = fields({ rules: array(rule), maxRules: number });
const oneRule = fields({ rule });
const deleted = fields({ deleted: boolean });

export type TimeRuleView = ContractOutput<typeof rule>;
export type TimeConditionInput =
  | { type: 'deal_stage_age'; stage: typeof SALES_STAGES[number]; hours: number }
  | { type: 'no_customer_message' | 'no_purchase'; days: number };
export type TimeActionInput =
  | { type: 'notify_owner'; title: string }
  | { type: 'add_tag'; tagName: string }
  | { type: 'set_stage'; stage: typeof CONTACT_STAGES[number] };
export interface TimeRuleInput { name: string; enabled: boolean; condition: TimeConditionInput; actions: TimeActionInput[] }

const path = (suffix = '') => `${BASE_URL}/crm/time-rules${suffix}`;
const json = (method: string, body: unknown): RequestInit => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

/** Puts a rule back in the shape the routes accept, so a toggle sends what was saved. */
export function ruleInput(view: TimeRuleView, enabled: boolean): unknown {
  return { name: view.name, enabled, condition: view.condition, actions: view.actions };
}

export const timeRulesApi = {
  async list(signal?: AbortSignal): Promise<{ rules: TimeRuleView[]; maxRules: number }> {
    return handleResponse(await fetch(path(), { cache: 'no-store', signal }), 'Failed to load time rules', ruleList);
  },
  async create(input: TimeRuleInput): Promise<TimeRuleView> {
    return (await handleResponse(await fetch(path(), json('POST', input)), 'Failed to save the time rule', oneRule)).rule;
  },
  async setEnabled(view: TimeRuleView, enabled: boolean): Promise<TimeRuleView> {
    const res = await fetch(path(`/${encodeURIComponent(view.id)}`), json('PUT', ruleInput(view, enabled)));
    return (await handleResponse(res, 'Failed to update the time rule', oneRule)).rule;
  },
  async remove(id: string): Promise<boolean> {
    const res = await fetch(path(`/${encodeURIComponent(id)}`), { method: 'DELETE' });
    return (await handleResponse(res, 'Failed to delete the time rule', deleted)).deleted;
  },
};
