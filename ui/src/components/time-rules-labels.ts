import { CONTACT_STAGES, SALES_STAGES, type TimeRuleView } from '../api/time-rules';

export type Tr = (ar: string, en: string) => string;

export const SALES_STAGE_LABELS: Record<typeof SALES_STAGES[number], [string, string]> = {
  discovery: ['استكشاف', 'Discovery'], value_framing: ['عرض القيمة', 'Value framing'], objection_handling: ['الاعتراضات', 'Objections'],
  closing: ['الإغلاق', 'Closing'], post_sale: ['بعد البيع', 'After the sale'], lost: ['ضاعت', 'Lost'],
};
export const CONTACT_STAGE_LABELS: Record<typeof CONTACT_STAGES[number], [string, string]> = {
  lead: ['عميل محتمل', 'Lead'], qualified: ['مؤهل', 'Qualified'], negotiation: ['تفاوض', 'Negotiation'],
  customer: ['عميل', 'Customer'], vip: ['VIP', 'VIP'], archived: ['مؤرشف', 'Archived'],
};
export const isSalesStage = (value: string): value is typeof SALES_STAGES[number] => SALES_STAGES.some((stage) => stage === value);
export const isContactStage = (value: string): value is typeof CONTACT_STAGES[number] => CONTACT_STAGES.some((stage) => stage === value);
export const pair = (labels: Record<string, [string, string]>, key: string | undefined, tr: Tr): string => {
  const label = key === undefined ? undefined : labels[key];
  return label ? tr(label[0], label[1]) : key ?? '';
};

/** One plain line for what a rule waits for. */
export function describeCondition(condition: TimeRuleView['condition'], tr: Tr): string {
  if (condition.type === 'deal_stage_age') {
    return tr(`صفقة في مرحلة "${pair(SALES_STAGE_LABELS, condition.stage, tr)}" لأكتر من ${condition.hours ?? 0} ساعة`,
      `A deal in "${pair(SALES_STAGE_LABELS, condition.stage, tr)}" for more than ${condition.hours ?? 0} hours`);
  }
  if (condition.type === 'no_customer_message') return tr(`العميل ما بعتش رسالة من ${condition.days ?? 0} يوم`, `No message from the customer in ${condition.days ?? 0} days`);
  return tr(`ما فيش شراء من ${condition.days ?? 0} يوم`, `No purchase in ${condition.days ?? 0} days`);
}

/** One plain line for what a rule does. */
export function describeAction(action: TimeRuleView['actions'][number], tr: Tr): string {
  if (action.type === 'notify_owner') return tr(`نبّهني: ${action.title ?? ''}`, `Tell me: ${action.title ?? ''}`);
  if (action.type === 'add_tag') return tr(`أضف وسم "${action.tagName ?? ''}"`, `Add the tag "${action.tagName ?? ''}"`);
  return tr(`غيّر مرحلة العميل إلى "${pair(CONTACT_STAGE_LABELS, action.stage, tr)}"`, `Move the contact to "${pair(CONTACT_STAGE_LABELS, action.stage, tr)}"`);
}

