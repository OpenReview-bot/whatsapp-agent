import type { ChatMessage } from '../../../domain/types';

export type VerificationDecision =
  | { ref: string; decision: 'approve' }
  | { ref: string; decision: 'reject'; reason: string };

const VERDICT = /^\/verify ([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}) (approve|reject)(?: ([^\r\n]+))?$/i;

export function parseVerificationDecision(text: string): VerificationDecision | null {
  const trimmed = text.trim();
  if (trimmed.length > 320) return null;
  const match = VERDICT.exec(trimmed);
  const ref = match?.[1]?.toLowerCase();
  const verb = match?.[2]?.toLowerCase();
  if (!ref) return null;
  const reason = match?.[3]?.trim();
  if (verb === 'approve' && !reason) return { ref, decision: 'approve' };
  if (verb === 'reject' && reason) return { ref, decision: 'reject', reason };
  return null;
}

export function verificationInstructions(locale: string, ref: string): string {
  return isArabic(locale)
    ? `للقبول: /verify ${ref} approve\nللرفض: /verify ${ref} reject وبعدها السبب`
    : `Accept: /verify ${ref} approve\nReject: /verify ${ref} reject followed by a reason`;
}

export interface CompletionEvidence {
  /** Files the employee sent for this task, in the order they arrived. */
  files: string[];
  /** Links that appeared in the employee's own text. */
  links: string[];
  /** How many messages the employee sent since the task went out; 0 means the claim came with nothing. */
  messagesSinceStart: number;
}

const FILE_TYPES = new Set<ChatMessage['type']>(['image', 'video', 'document', 'audio']);
const LINK = /\bhttps?:\/\/[^\s<>"']+/gi;
const MAX_FILE_LABEL = 80;
const MAX_LINKS = 5;

function fileLabel(message: ChatMessage): string {
  const kind = message.type === 'document' ? 'file' : message.type;
  const caption = message.text.trim().replace(/\s+/g, ' ').slice(0, MAX_FILE_LABEL);
  return caption ? `${kind}: ${caption}` : kind;
}

export function collectCompletionEvidence(messages: readonly ChatMessage[], sinceTs: number): CompletionEvidence {
  const files: string[] = [];
  const links: string[] = [];
  let messagesSinceStart = 0;
  for (const message of messages) {
    if (message.isFromMe || message.timestamp < sinceTs) continue;
    messagesSinceStart++;
    if (FILE_TYPES.has(message.type)) files.push(fileLabel(message));
    for (const match of message.text.matchAll(LINK)) {
      const url = match[0].replace(/[.,;)]+$/, '');
      if (links.length < MAX_LINKS && !links.includes(url)) links.push(url);
    }
  }
  return { files, links, messagesSinceStart };
}

function isArabic(locale: string): boolean {
  return locale.toLowerCase().startsWith('ar');
}

export interface VerificationRequestFacts {
  locale: string;
  label: string;
  task: string;
  /**
   * What the employee claimed, as the CEO is allowed to see it: the classifier's summary under the
   * default policy, their own words only when the owner chose the "all" forward (#306).
   */
  claim: string | null;
  ref: string;
  evidence: CompletionEvidence | null;
  /** #304: the criteria the claim is checked against, when the task carries a contract. */
  contract?: { doneWhen: string[]; revision: number } | null;
}

export function renderVerificationRequest({ locale, label, task, claim, ref, evidence, contract }: VerificationRequestFacts): string {
  const arabic = isArabic(locale);
  const head = arabic ? '⏳ بانتظار مراجعتك' : '⏳ Waiting for your check';
  const claimLine = claim ? (arabic ? `الادعاء: "${claim}"` : `Claim: "${claim}"`) : null;
  const taskLine = arabic ? `المهمة: "${task}"` : `Task: "${task}"`;
  const evidenceLines: string[] = [];
  if (evidence && evidence.files.length > 0) {
    evidenceLines.push(arabic ? `📎 المرفقات (${evidence.files.length}):` : `📎 Attachments (${evidence.files.length}):`);
    for (const file of evidence.files.slice(0, 5)) evidenceLines.push(`  - ${file}`);
  }
  if (evidence && evidence.links.length > 0) {
    evidenceLines.push(arabic ? '🔗 روابط:' : '🔗 Links:');
    for (const link of evidence.links) evidenceLines.push(`  - ${link}`);
  }
  if (evidence && evidenceLines.length === 0) {
    evidenceLines.push(arabic
      ? '📎 مافيش مرفقات ولا روابط مع الادعاء.'
      : '📎 No attachments or links came with the claim.');
  }
  // #304: the check is against what the CEO asked for, not against the summary.
  if (contract && contract.doneWhen.length > 0) {
    evidenceLines.push(arabic ? `🎯 معايير الإنجاز (مراجعة ${contract.revision}):` : `🎯 Done criteria (revision ${contract.revision}):`);
    for (const criterion of contract.doneWhen.slice(0, 3)) evidenceLines.push(`  - ${criterion}`);
  }
  return [head, `${label} — ${taskLine}`, ...(claimLine ? [claimLine] : []), ...evidenceLines, verificationInstructions(locale, ref)].join('\n');
}

/**
 * #305 remainder: partial-completion words the deterministic guard demotes from "done" to progress.
 * Single-pass substring scan over a bounded prefix (FL-086: no backtracking regex over inbound text).
 * The model classifies first; this guard only ever demotes, so a model "done" over partial words
 * can never open a claim, and a genuine "done" with no partial words is untouched.
 */
const PARTIAL_PHRASES = [
  'first part', 'part one', 'part 1', 'almost done', 'almost finished', 'almost there', 'nearly done',
  'half done', 'halfway', 'partially done', 'partly done', 'rest tomorrow', 'the rest later',
  'الجزء الأول', 'الجزء الاول', 'أول جزء', 'اول جزء', 'النص الأول', 'نص الشغل', 'قربت أخلص', 'قربت اخلص',
  'لسه شوية', 'لسه باقي', 'باقي شوية', 'الباقي بكرة', 'الباقي بعدين', 'خلصت نص', 'خلصت جزء',
] as const;
const PARTIAL_SCAN_LIMIT = 600;

export function detectPartialCompletion(text: string): boolean {
  const bounded = text.slice(0, PARTIAL_SCAN_LIMIT).toLowerCase();
  return PARTIAL_PHRASES.some((phrase) => bounded.includes(phrase));
}

/** #305 remainder: how stale an unanswered claim is, by the owner's thresholds. */
export type ClaimStaleStage = 'none' | 'reminded' | 'escalated' | 'parked';

export interface ClaimStaleThresholds {
  remindHours: number;
  escalateHours: number;
  parkHours: number;
}

export function claimStaleStageFor(ageMs: number, thresholds: ClaimStaleThresholds): ClaimStaleStage {
  if (ageMs >= thresholds.parkHours * 3_600_000) return 'parked';
  if (ageMs >= thresholds.escalateHours * 3_600_000) return 'escalated';
  if (ageMs >= thresholds.remindHours * 3_600_000) return 'reminded';
  return 'none';
}

/**
 * #305 remainder: auto-accept is the owner's explicit setting (off by default, settled 2026-12-12).
 * Only an explicitly low-criticality claim qualifies: a task with no contract, or one whose
 * criticality reads as anything else, defaults up and always waits for the verifier (#304).
 */
export function isAutoAcceptEligible(input: {
  criticality: 'low' | 'normal' | 'high';
  claimedAt: number;
  now: number;
  autoAcceptHours: number | null;
  revisionCurrent: boolean;
}): boolean {
  if (input.autoAcceptHours === null || input.criticality !== 'low' || !input.revisionCurrent) return false;
  return input.now - input.claimedAt >= input.autoAcceptHours * 3_600_000;
}

/** The digest mark for a completion nobody reviewed (#305 AC4). */
export function autoAcceptedDigestMark(locale: string): string {
  return isArabic(locale) ? '⚠️ قُبل تلقائيًا بدون مراجعة' : '⚠️ accepted without review';
}

export function renderAutoAcceptedNotice({ locale, label, task }: { locale: string; label: string; task: string }): string {
  return isArabic(locale)
    ? `✅ قُبل إنجاز "${task}" من ${label} تلقائيًا بدون مراجعة، حسب إعدادك لقبول المهام منخفضة الأهمية بعد مهلة بدون اعتراض.`
    : `✅ "${task}" from ${label} was accepted without review, per your setting to auto-accept low-criticality claims after the waiting period.`;
}

/** First stale rung: a plain reminder that the claim still waits, with its verify line. */
export function renderClaimStaleReminder({ locale, label, task, ref }: { locale: string; label: string; task: string; ref: string }): string {
  const head = isArabic(locale)
    ? `⏳ ادعاء إنجاز "${task}" من ${label} لسه بانتظار مراجعتك (still waiting).`
    : `⏳ The completion claim for "${task}" from ${label} is still waiting for your check.`;
  return [head, verificationInstructions(locale, ref)].join('\n');
}

/** Second stale rung: the claim has waited long; it parks back into follow-up if still unanswered. */
export function renderClaimStaleEscalation({ locale, label, task, ref }: { locale: string; label: string; task: string; ref: string }): string {
  const head = isArabic(locale)
    ? `⚠️ ادعاء إنجاز "${task}" من ${label} بانتظار مراجعتك من فترة طويلة. لو فضل بدون رد، هيرجع للمتابعة تلقائيًا بدل ما يفضل معلّق.`
    : `⚠️ The completion claim for "${task}" from ${label} has waited a long time for your check. If it stays unanswered it will park back into follow-up instead of hanging.`;
  return [head, verificationInstructions(locale, ref)].join('\n');
}

/** Final stale rung, to the CEO: the claim parked, the task is back in follow-up, nothing was accepted. */
export function renderClaimParkedNotice({ locale, label, task }: { locale: string; label: string; task: string }): string {
  return isArabic(locale)
    ? `🅿️ ادعاء إنجاز "${task}" من ${label} فضل بدون مراجعة، فاتعلّق ورجعت المهمة للمتابعة. ما اتقبلش حاجة؛ الموظف هيتطلب منه تأكيد جديد لما يخلص فعلًا.`
    : `🅿️ The completion claim for "${task}" from ${label} went unanswered, so it parked and the task is back in follow-up. Nothing was accepted; the employee will be asked for a fresh confirmation when the work is truly done.`;
}

/** Final stale rung, privately to the employee: the claim expired unreviewed; re-confirm when done. */
export function renderClaimParkedEmployeeNote({ locale, task }: { locale: string; task: string }): string {
  return isArabic(locale)
    ? `بخصوص "${task}": تأكيد الإنجاز اللي بعتّه فضل بدون مراجعة وانتهى، فالمهمة رجعت للمتابعة. لما تخلص فعلًا ابعت تأكيد جديد.`
    : `About "${task}": the completion confirmation you sent went unreviewed and expired, so the task is back in follow-up. Please send a fresh confirmation when the work is truly done.`;
}

/** The private line the employee gets when a claim comes back: the reason, and that work continues. */
export function renderVerificationRejection({ locale, task, reason }: { locale: string; task: string; reason: string | null }): string {
  if (isArabic(locale)) {
    return [
      `↩️ مراجعة "${task}": لسه مش مقبول.`,
      ...(reason ? [`السبب: ${reason}`] : []),
      'كمّل من فضلك، وأنا متابع معاك.'
    ].join('\n');
  }
  return [
    `↩️ Review of "${task}": not accepted yet.`,
    ...(reason ? [`Reason: ${reason}`] : []),
    'Please carry on, and I will keep following up.'
  ].join('\n');
}
