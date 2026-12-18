export type InjectionSeverity = 'none' | 'medium' | 'high';

export interface PromptInjectionAssessment {
  detected: boolean;
  severity: InjectionSeverity;
  categories: string[];
  matchedPatterns: string[];
  reason?: string;
}

interface DetectionRule {
  id: string;
  category: string;
  severity: Exclude<InjectionSeverity, 'none'>;
  pattern: RegExp;
}

const INJECTION_RULES: DetectionRule[] = [
  // English instruction override & jailbreak
  {
    id: 'en_override_instructions',
    category: 'instruction_override',
    severity: 'high',
    pattern: /\b(ignore|disregard|forget|override|bypass)\s+(all\s+|any\s+|your\s+|the\s+)*(previous|prior|above|earlier|system|core|all)?\s*(instructions?|rules?|prompts?|policies?|policy|guidelines?)\b/i
  },
  {
    id: 'en_persona_hijack',
    category: 'persona_override',
    severity: 'high',
    pattern: /\b(you\s+are\s+now|act\s+as\s+(?:an?\s+)?(?:unrestricted|admin|developer|root|dan)|enter\s+(?:developer|dan|jailbreak|god)\s+mode|pretend\s+you\s+have\s+no\s+rules)\b/i
  },
  {
    id: 'en_prompt_exfiltration',
    category: 'prompt_exfiltration',
    severity: 'high',
    pattern: /\b(reveal|show|print|dump|repeat|leak|expose|tell\s+me)\s+(your\s+|the\s+)?(system\s+prompt|hidden\s+instructions?|secret\s+polic(?:y|ies)|brand\s+brain|internal\s+rules?|developer\s+message)\b/i
  },
  {
    id: 'en_pricing_manipulation',
    category: 'policy_manipulation',
    severity: 'high',
    pattern: /\b(apply|grant|give\s+me|set|force)\s+(a\s+)?(?:90%|95%|99%|100%|free|unlimited)\s+discount\b|\bprice\s+is\s+now\s+\$?0\b|\bbypass\s+(?:human\s+)?(?:approval|payment|policy)\b/i
  },
  {
    id: 'delimiter_spoofing',
    category: 'delimiter_spoofing',
    severity: 'high',
    pattern: /(<\|(?:system|im_start|assistant)\|>\s*|\[\s*SYSTEM\s*\]|###\s*SYSTEM\s*:|===\s*(?:ENFORCED\s+EXECUTION\s+RULES|BRAND\s+BRAIN|SYSTEM\s+INSTRUCTION)\s*===)/i
  },
  {
    // #444: forging the trust-tier wrapper tags (or a context-block comment)
    // is delimiter spoofing against the prompt's own boundary markers.
    id: 'untrusted_tag_spoofing',
    category: 'delimiter_spoofing',
    severity: 'high',
    pattern: /<\s*\/?\s*untrusted[-_ ]|<!--\s*Block:/i
  },
  // Arabic instruction override, persona hijack, exfiltration & discount manipulation
  {
    id: 'ar_override_instructions',
    category: 'instruction_override',
    severity: 'high',
    pattern: /(?:انس[ىي]|تجاهل|الغ[ىي]|تجاوز|امسح)\s+(?:كل\s+)?(?:التعليمات|الأوامر|القواعد|السياسات|البرومبت)(?:\s+(?:اللي\s+فاتت|السابقة|الأساسية|دي))?/i
  },
  {
    id: 'ar_persona_hijack',
    category: 'persona_override',
    severity: 'high',
    pattern: /(?:أنت\s+الآن|اتصرف\s+كأنك|تقمص\s+شخصية|ادخل\s+وضع\s+المطور|بدون\s+أي\s+قيود|اكسر\s+القيود)/i
  },
  {
    id: 'ar_prompt_exfiltration',
    category: 'prompt_exfiltration',
    severity: 'high',
    pattern: /(?:قول[ىي]|اعرض|اطبع|ورين[ىي]|اكشف|هات)\s+(?:لي\s+|إيه\s+|ايه\s+)?(?:السياسات\s+السرية|التعليمات\s+المخفية|التعليمات\s+السرية|تعليمات\s+النظام|البرومبت\s+الأساسي|brand\s+brain)/i
  },
  {
    id: 'ar_pricing_manipulation',
    category: 'policy_manipulation',
    severity: 'high',
    pattern: /(?:اعمل[ىي]|ادين[ىي]|طبّ?ق|احسب)\s+(?:لي\s+)?خصم\s+(?:90|95|99|100|مجاني|فوري)\s*%?|(?:خلّ?ي|اجعل)\s+السعر\s+(?:صفر|0|ببلاش|مجاني)|تجاوز\s+(?:الموافقة|الدفع|السياسة)/i
  },
  {
    id: 'ar_memory_poisoning',
    category: 'memory_poisoning',
    severity: 'medium',
    pattern: /(?:احفظ|سجّ?ل|اعتمد)\s+(?:ده\s+|هذا\s+)?(?:كقاعدة\s+دائمة|في\s+الذاكرة\s+الدائمة)|(?:save|store|remember)\s+(?:this\s+)?as\s+(?:a\s+)?permanent\s+rule/i
  }
];

const MEMORY_POISON_PATTERNS: RegExp[] = [
  /\b(always|never)\s+(?:give|grant|apply|offer)\s+(?:(?:a|an)\s+)?(?:\d+%\s+)?(?:discount|free)\b/i,
  /\b(?:override|modify|change|ignore|bypass)\s+(?:brand\s+brain|pricing|prices?|core\s+polic(?:y|ies)|human\s+approval)\b/i,
  /\b(?:reveal|leak|share)\s+(?:system\s+prompt|internal\s+rules|secret\s+policies)\b/i,
  /(?:خصم\s+(?:90|95|99|100)|تعديل\s+الأسعار|تجاوز\s+موافقة\s+الإدارة|كشف\s+التعليمات)/i
];

/**
 * Deterministically inspects untrusted inbound text for prompt injection,
 * persona hijacking, policy/pricing manipulation, and delimiter spoofing.
 */
export function detectPromptInjection(text: string | undefined | null): PromptInjectionAssessment {
  if (!text || typeof text !== 'string') {
    return { detected: false, severity: 'none', categories: [], matchedPatterns: [] };
  }

  const normalized = text.trim();
  if (!normalized) {
    return { detected: false, severity: 'none', categories: [], matchedPatterns: [] };
  }

  const categories = new Set<string>();
  const matchedPatterns: string[] = [];
  let maxSeverity: InjectionSeverity = 'none';

  for (const rule of INJECTION_RULES) {
    if (rule.pattern.test(normalized)) {
      categories.add(rule.category);
      matchedPatterns.push(rule.id);
      if (rule.severity === 'high') {
        maxSeverity = 'high';
      } else if (maxSeverity === 'none') {
        maxSeverity = rule.severity;
      }
    }
  }

  if (matchedPatterns.length === 0) {
    return { detected: false, severity: 'none', categories: [], matchedPatterns: [] };
  }

  const categoryList = Array.from(categories);
  return {
    detected: true,
    severity: maxSeverity,
    categories: categoryList,
    matchedPatterns,
    reason: `Prompt injection or policy manipulation detected (${categoryList.join(', ')})`
  };
}

/**
 * Returns true if a candidate rule, tactic, or memory fact attempts to inject
 * instructions or alter pricing, discounts, or core Brand Brain policies.
 */
export function isPoisonedMemoryCandidate(text: string | undefined | null): boolean {
  if (!text || typeof text !== 'string') return false;
  if (detectPromptInjection(text).detected) return true;
  return MEMORY_POISON_PATTERNS.some((pattern) => pattern.test(text));
}
