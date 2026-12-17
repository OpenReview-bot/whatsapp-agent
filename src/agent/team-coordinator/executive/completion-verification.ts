/**
 * #305: an employee's "done" is a claim, not the settled state.
 *
 * Everything here is deterministic and model-free: the evidence list is what the employee actually
 * sent, and the verifier's answer is a word. The point is to keep oversight cheap enough that the
 * CEO keeps doing it, so the request is one message and the answer is one word.
 */
import type { ChatMessage } from '../../../domain/types';

export type VerificationDecision =
  | { decision: 'approve' }
  | { decision: 'reject'; reason: string | null };

/** Words that settle a claim on their own. A bare "لا" is deliberately absent: it answers too many things. */
const APPROVE = /^(?:تمام|موافق|اعتمد|معتمد|approve|approved|ok|okay|yes|done)$/i;
/** "not yet", optionally followed by the reason on the same line. */
const REJECT = /^(?:لسه|لسة|مش\s+خلص|مش\s+مكتمل|رفض|reject|rejected|not\s+yet|no)(?:[\s,:،؛-]+(.+))?$/i;

const MAX_DECISION_LENGTH = 240;

/**
 * Reads the verifier's answer to a completion request, or null when the message is anything else.
 * The caller must only act on this when exactly one claim is waiting, so an ordinary "ok" to some
 * other question is never mistaken for an approval.
 */
export function parseVerificationDecision(text: string): VerificationDecision | null {
  const trimmed = text.trim().replace(/[.!?؟\s]+$/u, '');
  if (!trimmed || trimmed.length > MAX_DECISION_LENGTH) return null;
  if (APPROVE.test(trimmed)) return { decision: 'approve' };
  const reject = REJECT.exec(trimmed);
  if (reject) {
    const reason = (reject[1] ?? '').trim();
    return { decision: 'reject', reason: reason.length > 0 ? reason : null };
  }
  return null;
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

/**
 * The evidence for a claim is what the employee sent in their own chat since the task went out.
 * A caption counts, because the file itself may be the finished work. Nothing is fetched, opened
 * or forwarded: the CEO gets a list, and the contract decides where the deliverable actually goes.
 */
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
  evidence: CompletionEvidence;
}

/**
 * The one message the verifier reads: the task, the claim, what came with it, and the two words
 * that settle it. Kept out of the owner-overridable template catalog on purpose: this is a system
 * prompt for a decision, not a message style.
 */
export function renderVerificationRequest({ locale, label, task, claim, evidence }: VerificationRequestFacts): string {
  const arabic = isArabic(locale);
  const head = arabic ? '⏳ بانتظار مراجعتك' : '⏳ Waiting for your check';
  const claimLine = claim ? (arabic ? `الادعاء: "${claim}"` : `Claim: "${claim}"`) : null;
  const taskLine = arabic ? `المهمة: "${task}"` : `Task: "${task}"`;
  const evidenceLines: string[] = [];
  if (evidence.files.length > 0) {
    evidenceLines.push(arabic ? `📎 المرفقات (${evidence.files.length}):` : `📎 Attachments (${evidence.files.length}):`);
    for (const file of evidence.files.slice(0, 5)) evidenceLines.push(`  - ${file}`);
  }
  if (evidence.links.length > 0) {
    evidenceLines.push(arabic ? '🔗 روابط:' : '🔗 Links:');
    for (const link of evidence.links) evidenceLines.push(`  - ${link}`);
  }
  if (evidenceLines.length === 0) {
    evidenceLines.push(arabic
      ? '📎 مافيش مرفقات ولا روابط مع الادعاء.'
      : '📎 No attachments or links came with the claim.');
  }
  const ask = arabic
    ? 'رد بـ "تمام" لو الإنجاز مقبول، أو "لسه" وبعدها السبب لو لسه.'
    : 'Reply "approve" to accept it, or "not yet" followed by the reason.';
  return [head, `${label} — ${taskLine}`, ...(claimLine ? [claimLine] : []), ...evidenceLines, ask].join('\n');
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
