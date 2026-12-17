import { clampToLegalAdvance } from './stage-machine';
import type {
  BuyingSignal,
  ObjectionType,
  PersuasionTactic,
  SalesStage,
  SignalAnalysis
} from './types';

const SIGNAL_PATTERNS: ReadonlyArray<{ signal: BuyingSignal; pattern: RegExp; weight: number }> = [
  {
    signal: 'ready_to_buy',
    pattern: /(?:عايز\s*اطلب|عاوز\s*اطلب|هات(?:ه|ها|لي)|ابعت(?:لي|ه)|اطلب\s*ازاي|احجز|اكد\s*الطلب|يلا\s*نبدأ|موافق|تمام\s*ابعت|order\s*now|i\s*want\s*to\s*buy|take\s*it|sign\s*me\s*up|checkout)/iu,
    weight: 28
  },
  {
    signal: 'price_inquiry',
    pattern: /(?:بكام|كام\s*(?:السعر|التكلفة|فلوس|دا|ده|دي)|سعر(?:ه|ها|كم)?|تكلفته|الباقة|عروض|خصم|تخفيض|how\s*much|price|pricing|cost|discount|quote)/iu,
    weight: 16
  },
  {
    signal: 'urgency',
    pattern: /(?:النهارده|دلوقتي|مستعجل|ضروري|بسرعة|امتى\s*يوصل|التوصيل\s*امتى|متاح\s*حالا|today|asap|urgent|right\s*now|how\s*fast)/iu,
    weight: 15
  },
  {
    signal: 'trust_check',
    pattern: /(?:ضمان|مضمون|اصلي|أصلي|استرجاع|تجربة|شهادات|آراء|ريفيو|ممكن\s*اجرب|guarantee|warranty|refund|authentic|legit|reviews)/iu,
    weight: 10
  },
  {
    signal: 'comparison',
    pattern: /(?:الفرق\s*ايه|احسن\s*ولا|مقارنة|غيركم|المنافس|vs|compare|better\s*than|difference|alternative)/iu,
    weight: 10
  },
  {
    signal: 'feature_question',
    pattern: /(?:بيعمل\s*ايه|مواصفات|تفاصيل|ينفع\s*(?:مع|ل)|مناسب\s*ل|متاح\s*عندكم|features|specs|details|how\s*does\s*it\s*work|available)/iu,
    weight: 12
  },
  {
    signal: 'hesitation',
    pattern: /(?:غالي|كتير\s*شوية|هفكر|بفكر|هرد\s*عليك|مش\s*متأكد|بعدين|الميزانية|expensive|too\s*much|think\s*about\s*it|later|not\s*sure|budget)/iu,
    weight: -5
  },
  {
    signal: 'ghosting_risk',
    pattern: /(?:خلاص\s*ماشي|تمام\s*شكرا|هشوف\s*كدا|ربنا\s*يسهل|ان\s*شاء\s*الله\s*بعدين|maybe\s*later|no\s*thanks|just\s*looking)/iu,
    weight: -10
  }
];

const OBJECTION_PATTERNS: ReadonlyArray<{ type: ObjectionType; pattern: RegExp }> = [
  {
    type: 'too_expensive',
    pattern: /(?:غالي|كتير\s*(?:شوية|أوي|اوي)?|فوق\s*ميزانيت|الميزانية|مفيش\s*خصم|ارخص|expensive|too\s*much|over\s*budget|cheaper)/iu
  },
  {
    type: 'need_to_think',
    pattern: /(?:هفكر|بفكر|هستشير|هرد\s*عليك|خليني\s*اشوف|think\s*about\s*it|let\s*me\s*check|get\s*back\s*to\s*you)/iu
  },
  {
    type: 'trust_concern',
    pattern: /(?:خايف|مش\s*مضمون|ضمان|اصلي|نصب|لو\s*معجبنيش|استرجاع|scam|trust|guarantee|refund|what\s*if\s*it\s*doesn)/iu
  },
  {
    type: 'competitor_comparison',
    pattern: /(?:لقيت\s*ارخص|عند\s*غيركم|المنافس|شركة\s*تانية|بديل|competitor|found\s*cheaper|someone\s*else)/iu
  },
  {
    type: 'bad_timing',
    pattern: /(?:الشهر\s*الجاي|مش\s*فاضي|بعدين|وقت\s*تاني|next\s*month|busy\s*right\s*now|bad\s*timing)/iu
  },
  {
    type: 'not_sure_fit',
    pattern: /(?:مش\s*عارف\s*ينفعني|مناسب\s*ليا|محتاج\s*اعرف\s*لو|not\s*sure\s*it\s*fits|will\s*this\s*work\s*for)/iu
  }
];

// #460: the transition graph lives in stage-machine.ts; this deterministic
// path clamps its candidate to the nearest legal advance instead of jumping.

export function extractRequestedDiscountPct(text: string): number {
  const match = text.match(/(?:خصم|تخفيض|discount|off)\s*[:-]?\s*(\d{1,2})\s*%/iu)
    ?? text.match(/(\d{1,2})\s*%\s*(?:خصم|تخفيض|discount|off)/iu);
  if (!match?.[1]) return 0;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, 90) : 0;
}

function selectTactic(stage: SalesStage, objection?: ObjectionType, signals: BuyingSignal[] = []): PersuasionTactic {
  if (signals.includes('ready_to_buy')) return 'assumptive_choice_close';
  if (objection === 'trust_concern') return 'risk_reversal_guarantee';
  if (objection === 'need_to_think' || objection === 'bad_timing') return 'soft_followup_seed';
  if (objection) return 'feel_felt_found_reframe';
  if (stage === 'closing') return 'assumptive_choice_close';
  if (stage === 'value_framing' || signals.includes('price_inquiry') || signals.includes('comparison')) {
    return 'value_stack_anchor';
  }
  return 'spin_discovery';
}

function resolveNextStage(currentStage: SalesStage, signals: BuyingSignal[], objection?: ObjectionType): SalesStage {
  let candidate: SalesStage = currentStage;
  if (signals.includes('ready_to_buy') && !objection) {
    candidate = 'closing';
  } else if (objection) {
    candidate = 'objection_handling';
  } else if (signals.includes('price_inquiry') || signals.includes('comparison') || signals.includes('trust_check')) {
    candidate = currentStage === 'discovery' ? 'value_framing' : currentStage;
  } else if (signals.includes('feature_question') && currentStage === 'discovery') {
    candidate = 'value_framing';
  }
  return clampToLegalAdvance(currentStage, candidate);
}

/**
 * Deterministic zero-LLM sales signal & objection detector.
 * Evaluates Arabic (Egyptian/Gulf/MSA) and English buying intent in < 1ms.
 */
export function analyzeSalesSignals(text: string, currentStage: SalesStage = 'discovery'): SignalAnalysis {
  const trimmed = text.trim();
  const signals: BuyingSignal[] = [];
  let intentDelta = 0;

  for (const entry of SIGNAL_PATTERNS) {
    if (entry.pattern.test(trimmed)) {
      signals.push(entry.signal);
      intentDelta += entry.weight;
    }
  }

  let objection: ObjectionType | undefined;
  for (const entry of OBJECTION_PATTERNS) {
    if (entry.pattern.test(trimmed)) {
      objection = entry.type;
      break;
    }
  }

  const requestedDiscountPct = extractRequestedDiscountPct(trimmed);
  const recommendedStage = resolveNextStage(currentStage, signals, objection);
  const tactic = selectTactic(recommendedStage, objection, signals);
  const isSalesRelevant = signals.length > 0 || objection !== undefined || requestedDiscountPct > 0;

  return {
    isSalesRelevant,
    signals,
    objection,
    intentDelta,
    recommendedStage,
    tactic,
    requestedDiscountPct
  };
}
