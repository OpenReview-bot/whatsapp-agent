import type { DraftHoldExplanation, DraftHoldGuard } from '../api/types';

type Translate = (arabic: string, english: string) => string;


/**
 * #946: one line naming the guard that stopped a pending draft, for the drafts the hold
 * object does not already explain. The guard id comes from the server so the wording here
 * stays the only place a sentence is written.
 */
const LABELS: Record<DraftHoldGuard, [string, string]> = {
  autopilot_reply_cap: ['محتجزة: وصلت لحد ردود الأوتوبايلوت في المحادثة', 'Held: the autopilot reply cap was reached'],
  automation_standdown: ['محتجزة: الأتمتة ردّت بالفعل على الرسالة دي', 'Held: the automation already answered this turn'],
  prompt_injection: ['محتجزة: الرسالة الواردة فيها محاولة توجيه للمساعد', 'Held: the incoming message tried to redirect the assistant'],
  tool_approval: ['محتجزة: تنفيذ أداة محتاج موافقتك', 'Held: a tool action needs your approval'],
  planner_preview: ['محتجزة: معاينة الخطة محتاجة موافقتك قبل التنفيذ', 'Held: the plan preview needs your approval'],
  claim_gate: ['محتجزة: فيه كلام في الرد مش مدعوم بمصدر', 'Held: a claim in the reply is not backed by a source'],
  rule_checks: ['محتجزة: فحص من فحوصات الرد وقف الإرسال', 'Held: a check on the reply stopped the send'],
  low_confidence: ['محتجزة: الثقة أقل من الحد المطلوب', 'Held: confidence is below the gate threshold'],
  rule_denied: ['محتجزة: قاعدة من قواعدك منعت الرد', 'Held: one of your rules denied the reply'],
  human_mode: ['محتجزة: الوضع اليدوي شغال على المحادثة دي', 'Held: human mode is on for this conversation'],
  approval_required: ['محتجزة: قاعدة من قواعدك بتطلب موافقتك', 'Held: one of your rules requires your approval'],
  no_matching_rule: ['محتجزة: مفيش قاعدة بتغطي الحالة دي', 'Held: no rule covers this intent'],
  model_requested_hold: ['محتجزة: المساعد فضّل يسيبها لك', 'Held: the assistant chose to leave this one to you'],
  proactive_draft: ['محتجزة: مسودة مبادرة من المساعد', 'Held: a draft the assistant started on its own'],
  predictive_score: ['محتجزة: تقييم استباقي للمحادثة', 'Held: a predictive reading of the conversation'],
  acknowledgement_rule: ['محتجزة: قاعدة إقرار', 'Held: an acknowledgement rule'],
  sales_held: ['محتجزة: مراجعة البيع وقفت الرد', 'Held: the sales check held the reply'],
  operator_claim_gate: ['محتجزة: فحص الادعاءات عند المشغّل وقف الرد', 'Held: the operator claim gate held the reply'],
  unknown: ['محتجزة للمراجعة', 'Held for review'],
};

export function draftHoldLabel(guard: DraftHoldGuard, tr: Translate): string {
  const [arabic, english] = LABELS[guard] ?? LABELS.unknown;
  return tr(arabic, english);
}

/** The few numbers behind the label; empty when the guard has nothing to add. */
export function draftHoldDetail(explanation: DraftHoldExplanation, tr: Translate): string {
  const { guard, facts } = explanation;
  if (guard === 'claim_gate' && facts.unverifiedCount) {
    return tr(`${facts.unverifiedCount} ادعاء بدون مصدر`, `${facts.unverifiedCount} claim(s) with no source`);
  }
  if (guard === 'low_confidence' && facts.confidence !== undefined) {
    const confidence = Math.round(facts.confidence * 100);
    return facts.minConfidence === undefined
      ? tr(`الثقة ${confidence}%`, `confidence ${confidence}%`)
      : tr(`الثقة ${confidence}% والحد ${Math.round(facts.minConfidence * 100)}%`, `confidence ${confidence}%, threshold ${Math.round(facts.minConfidence * 100)}%`);
  }
  if (guard === 'tool_approval' && facts.tool) return facts.tool;
  if (guard === 'rule_checks' && facts.matchedRuleId) return facts.matchedRuleId;
  if (guard === 'approval_required' && facts.matchedRuleId) return facts.matchedRuleId;
  if (guard === 'rule_denied' && facts.matchedRuleId) return facts.matchedRuleId;
  return '';
}
