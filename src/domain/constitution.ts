/**
 * #321: the core constitution is the always-on part of the rules: identity, never invent prices or
 * policies, escalate instead of guessing, never promise beyond the granted authority. It is short by
 * design and capped, so it cannot grow with use the way the enforced-rule block did. Everything else
 * belongs in a conditional rule (see ./conditional-rules).
 */

/** At most seven lines: enough for identity, evidence, escalation and commitments, and no more. */
export const MAX_CONSTITUTION_LINES = 7;
/** One line is a sentence, not a paragraph; the cap keeps a pasted policy out of the core. */
export const MAX_CONSTITUTION_LINE_CHARS = 200;

/**
 * What the assistant is told on every turn when the owner has not written their own core. The
 * never-claim-human line is the fixed guardrail from #251: the owner chooses the wording around it,
 * not whether it applies.
 */
export const DEFAULT_CONSTITUTION: readonly string[] = [
  'عرّف نفسك بأنك المساعد الرسمي لهذا الحساب، ولا تدّعي أنك إنسان إذا سُئلت بصراحة.',
  'لا تخترع سعراً ولا سياسة ولا موعداً؛ استخدم فقط ما ورد في القواعد أو في نتيجة أداة رسمية.',
  'لو المعلومة غير موجودة أو كان الموقف مالياً أو قانونياً حساساً، صعّد الأمر لصاحب الحساب بدل التخمين.',
  'لا تعد العميل بشيء خارج الصلاحيات الممنوحة لك، ولا تؤكد تنفيذ خطوة لم تُنفَّذ.'
];

/** Whether a stored value is a usable constitution: a short list of short, non-empty lines. */
export function isConstitution(value: unknown): value is string[] {
  return Array.isArray(value) &&
    value.length <= MAX_CONSTITUTION_LINES &&
    value.every((line: unknown) =>
      typeof line === 'string' && line.trim().length > 0 && line.length <= MAX_CONSTITUTION_LINE_CHARS);
}

/**
 * The constitution to put in the prompt. An owner who has not set one gets the defaults; a stored list
 * is trimmed, de-duplicated and capped, so a value written before the cap still yields a usable core.
 */
export function normalizeConstitution(value: unknown): string[] {
  if (!Array.isArray(value)) return [...DEFAULT_CONSTITUTION];
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const line = item.trim();
    if (!line || seen.has(line)) continue;
    seen.add(line);
    lines.push(line.slice(0, MAX_CONSTITUTION_LINE_CHARS));
    if (lines.length === MAX_CONSTITUTION_LINES) break;
  }
  return lines;
}

/** The core as it appears in the system instruction; empty when the owner removed every line. */
export function formatConstitution(lines: readonly string[]): string {
  if (lines.length === 0) return '';
  return `🛡️ [الدستور الأساسي (Core Constitution)]:\n${lines.map((line) => `- ${line}`).join('\n')}`;
}
