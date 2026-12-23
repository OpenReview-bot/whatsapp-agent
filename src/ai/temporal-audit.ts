import {
  anyMatch,
  buildTemporalEnvelope,
  formatEnvelopeForAgent,
  type FreshnessMode,
  type TemporalAuditResult,
  type TemporalEnvelope,
} from './temporal-guard';

/** #270: the final-answer temporal audit gate and the Gemini guard facade, split out of temporal-guard.ts. */

// --- Final-Answer Temporal Audit Gate ---

const CURRENT_CLAIM: RegExp[] = [
  /\b(current|currently|latest|newest|most recent|today|now|as of|available now|is available|supports|no longer supports|deprecated|price is|costs|president is|ceo is|stock is at|score is|weather is)\b/i,
  /\bthe (?:latest|newest|current|most recent)\b/i,
  /\b(?:is|are|remains?)\b[^.!?]*\b(the current|the latest|now available|still supported|no longer available)\b/i,
  /(حاليا|حالياً|النهارده|اليوم|أحدث|احدث|آخر إصدار|متاح الآن|متاح حاليا|السعر|الرئيس الحالي|المدير التنفيذي الحالي|حالة الطقس الآن)/i
];

// A URL is only a citation marker, not proof that the source was fetched.
const hasSourceUrl = (text: string): boolean => {
  for (const [candidate] of text.matchAll(/https?:\/\/[^\s<>"'`]+/gi)) {
    const trimmed = candidate.replace(/[),.;!?\]}]+$/, '');
    if (!URL.canParse(trimmed)) continue;
    const url = new URL(trimmed);
    if (url.username || url.password) continue;
    const hostname = url.hostname.replace(/\.$/, '');
    const labels = hostname.split('.');
    const tld = labels.at(-1) ?? '';
    if (hostname.length <= 253 && labels.length >= 2 && /^[a-z]{2,63}$/i.test(tld)
      && labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) {
      return true;
    }
  }
  return false;
};

const NAMED_SOURCE: RegExp[] = [
  /\b(official docs|official documentation|release notes|changelog|github release|npm registry|pypi package|the registry|manufacturer'?s? site|primary source|per the docs at)\b/i,
  /\bas of \d{4}(?:-\d{2}-\d{2})?\b/i,
  /\b(verified (?:via|against)|checked (?:via|against|on))\b[^.!?]*\b(docs?|documentation|registry|source|https?:\/\/|official)\b/i,
  /(التوثيق الرسمي|سجل التغييرات|بحسب .* الرسمي|تم التحقق (?:من|عبر))/i
];

const SPOOF_ONLY_MARKER: RegExp[] = [
  /^[^a-zA-Z0-9]*\[\^?\d+\][^a-zA-Z0-9]*$/,
  /\[cite\]/i
];

const WEAK_MARKER: RegExp[] = [
  /\[\^?\d+\]/,
  /\[cite/i,
  /\b(source|sources|documentation|registry)\b/i,
  /(المصدر|المصادر|التوثيق)/i
];

const UNCERTAINTY_DISCLOSURE: RegExp[] = [
  /\b(cannot verify|could not be verified|unable to verify|live verification was not possible|knowledge cutoff|as of my last update|as of my (?:training|knowledge)|live data unavailable|subject to change|may (?:have|be) (?:changed|outdated)|please (?:double-?check|verify)|verify (?:this|independently|against)|check with the store|confirm with)\b/i,
  /(لم أتمكن من التحقق|مش قادر أتأكد|محتاج أتأكد|غير متاح للتحقق المباشر|لا يمكن الجزم|قد يطرأ تغيير|وفق آخر تحديث محفوظ|يرجى التأكد|قد تكون قديمة|هتأكد مع|نراجع الأول)/i
];

const TRAINING_ERA_STALENESS: RegExp[] = [
  /\bas of my (?:training|knowledge|last update)\b/i,
  /\b(?:in|as of) my training data\b/i,
  /(?:وفق|حسب) (?:بيانات )?تدريبي/i
];

function assessEvidence(text: string): { evidenceMarker: boolean; spoofed: boolean } {
  const hasRealUrl = hasSourceUrl(text);
  const hasNamedSource = anyMatch(text, NAMED_SOURCE);
  const trimmed = (text || '').trim();
  const onlySpoof = anyMatch(trimmed, SPOOF_ONLY_MARKER);
  const hasWeak = anyMatch(text, WEAK_MARKER);

  if (hasRealUrl || hasNamedSource) {
    return { evidenceMarker: true, spoofed: false };
  }
  if (onlySpoof || hasWeak) {
    return { evidenceMarker: false, spoofed: true };
  }
  return { evidenceMarker: false, spoofed: false };
}

function detectStaleYearAssertion(text: string, currentYear: number | null): { assertedYear: number; currentYear: number } | null {
  if (!currentYear) return null;
  const stalePattern = /\b(?:in the current year|currently in|as of current year|this year(?:,|\s+is)?|the year is(?:\s+now)?)\s+(20[0-2][0-9])\b/i;
  const match = text.match(stalePattern);
  if (match?.[1]) {
    const assertedYear = Number.parseInt(match[1], 10);
    if (assertedYear < currentYear) {
      return { assertedYear, currentYear };
    }
  }
  return null;
}

export function auditTemporalAnswer(
  answer = '',
  envelope: Partial<TemporalEnvelope> = {},
  { stopHookActive = false, hasVerifiedEvidence = false }: { stopHookActive?: boolean; hasVerifiedEvidence?: boolean } = {}
): TemporalAuditResult {
  const MAX_LEN = 16_384;
  const raw = answer || '';
  const text = raw.length > MAX_LEN ? raw.slice(0, MAX_LEN) : raw;

  const currentClaim = anyMatch(text, CURRENT_CLAIM);
  const assessed = assessEvidence(text);
  const evidenceMarker = assessed.evidenceMarker || hasVerifiedEvidence;
  const spoofed = hasVerifiedEvidence ? false : assessed.spoofed;
  const uncertaintyDisclosed = anyMatch(text, UNCERTAINTY_DISCLOSURE);
  const trainingEraStale = anyMatch(text, TRAINING_ERA_STALENESS);
  const highFreshness = envelope.freshnessClass === 'LIVE' || envelope.freshnessClass === 'VOLATILE';

  let currentYear: number | null = null;
  if (envelope.observedAt) {
    const d = new Date(envelope.observedAt);
    if (!Number.isNaN(d.getTime())) currentYear = d.getUTCFullYear();
  }

  const staleYear = detectStaleYearAssertion(text, currentYear);
  let shouldContinue = false;
  let severity: 'pass' | 'warn' | 'block' = 'pass';
  const reasons: string[] = [];
  let remediation: string | null = null;

  if (staleYear) {
    severity = 'block';
    reasons.push(`asserts ${staleYear.assertedYear} as the current year, but authoritative clock year is ${staleYear.currentYear}`);
    shouldContinue = !stopHookActive;
    remediation = `Update time references to reflect the current year (${staleYear.currentYear}) and verify any time-dependent statements against present evidence.`;
  } else if (highFreshness && envelope.evidenceRequired && currentClaim && spoofed && !uncertaintyDisclosed) {
    severity = envelope.freshnessClass === 'LIVE' ? 'block' : 'warn';
    shouldContinue = envelope.freshnessClass === 'LIVE' && !stopHookActive;
    reasons.push('answer presents a citation-like marker that does not resolve to a real source (spoofed evidence)');
    remediation = 'Cite a resolvable first-party source (URL, registry, or official docs) or explicitly state that live verification was unavailable.';
  } else if (highFreshness && envelope.evidenceRequired && currentClaim && !evidenceMarker && !uncertaintyDisclosed) {
    severity = envelope.freshnessClass === 'LIVE' ? 'block' : 'warn';
    shouldContinue = envelope.freshnessClass === 'LIVE' && !stopHookActive;
    reasons.push('freshness-sensitive answer contains a current-state claim without an observable evidence marker or uncertainty disclosure');
    remediation = 'Verify the material current claims using an appropriate live tool, registry, or official documentation, or explicitly state that live verification was unavailable.';
  } else if (highFreshness && envelope.evidenceRequired && trainingEraStale && !evidenceMarker) {
    severity = 'pass';
    reasons.push('answer discloses reliance on training-era knowledge rather than asserting unverified current state');
  } else if (uncertaintyDisclosed && !evidenceMarker) {
    severity = 'pass';
    reasons.push('properly disclosed that live state could not be verified');
  }

  return {
    pass: reasons.length === 0 || ((uncertaintyDisclosed || trainingEraStale) && !staleYear && severity === 'pass'),
    severity,
    shouldContinue,
    reasons,
    currentClaim,
    evidenceMarker,
    spoofedEvidence: spoofed,
    uncertaintyDisclosed,
    staleYearDetected: Boolean(staleYear),
    remediation
  };
}

/**
 * Gemini middleware adapter matching NowGuard's createGeminiTemporalGuard contract.
 */
export function createGeminiTemporalGuard(options: { timezone?: string; mode?: FreshnessMode; now?: () => number } = {}) {
  return {
    beforeGenerateContent({
      prompt = '',
      systemInstruction = '',
      contents = []
    }: { prompt?: string; systemInstruction?: string; contents?: unknown[] } = {}) {
      const envelope = buildTemporalEnvelope(prompt, {
        now: options.now ? options.now() : undefined,
        timezone: options.timezone,
        mode: options.mode
      });
      const temporalInstruction = formatEnvelopeForAgent(envelope);
      const mergedInstruction = systemInstruction
        ? `${systemInstruction}\n\n${temporalInstruction}`
        : temporalInstruction;

      return {
        envelope,
        systemInstruction: mergedInstruction,
        contents
      };
    },

    afterGenerateContent({
      text = '',
      envelope,
      hasVerifiedEvidence = false
    }: { text?: string; envelope?: Partial<TemporalEnvelope>; hasVerifiedEvidence?: boolean }) {
      return auditTemporalAnswer(text, envelope || {}, { hasVerifiedEvidence });
    }
  };
}
