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
  // #304: the check is against what the CEO asked for, not against the summary.
  if (contract && contract.doneWhen.length > 0) {
    evidenceLines.push(arabic ? `🎯 معايير الإنجاز (مراجعة ${contract.revision}):` : `🎯 Done criteria (revision ${contract.revision}):`);
    for (const criterion of contract.doneWhen.slice(0, 3)) evidenceLines.push(`  - ${criterion}`);
  }
  if (evidence && evidenceLines.length === 0) {
    evidenceLines.push(arabic
      ? '📎 مافيش مرفقات ولا روابط مع الادعاء.'
      : '📎 No attachments or links came with the claim.');
  }
  return [head, `${label} — ${taskLine}`, ...(claimLine ? [claimLine] : []), ...evidenceLines, verificationInstructions(locale, ref)].join('\n');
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
