import type { ModeratorAgent } from '../../../ai/moderator-agent';
import type { MemoryStore } from '../../../domain/memory-store';
import { isRecord } from '../../../domain/sqlite-values';
import { normalizePhoneDigits, type CeoExecutiveSettingsStore, type DelegationContract } from './ceo-settings';
import { zonedLocalToEpoch } from '../../../domain/zoned-time';
import type { ParsedCeoCommand } from './ceo-command-handler';

/** #270: delegation contract capture, command JSON parsing, phone and answer parsers and the decision builders for CeoCommandHandler, split out of ceo-command-handler.ts. */

export const DELIVERABLE_LINE = /^(?:deliverable|المطلوب)\s*:\s*(.*)$/iu;
export const DONE_WHEN_LINE = /^(?:done when|معيار الإنجاز)\s*:\s*(.*)$/iu;
export const DUE_LINE = /^(?:due|deadline|الموعد|آخر موعد|الميعاد)\s*:\s*(.*)$/iu;
export const NO_DEADLINE = /^(?:none|no deadline|open|بدون|بدون موعد|مفيش|مفيش موعد|لا يوجد)$/iu;

export type DelegationContractField = 'deliverable' | 'doneWhen' | 'due';

/**
 * #304 AC1 (option C): the CEO's own message, line by line. A contract is
 * intended as soon as any marker line is present; it is complete only with
 * a deliverable, 1-3 done criteria and a due line (a date, or explicitly
 * none). Unlabelled delegations carry no intent and proceed as before.
 */
export type DelegationCapture =
  | { kind: 'none' }
  | { kind: 'complete'; contract: DelegationContract }
  | { kind: 'incomplete'; missing: DelegationContractField[]; invalid: DelegationContractField[] };

export function captureDelegationContract(text: string, timeZone: string | null): DelegationCapture {
  let deliverable: string | undefined;
  const doneWhen: string[] = [];
  let due: number | null | undefined;
  let intent = false;
  const invalid = new Set<DelegationContractField>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const output = DELIVERABLE_LINE.exec(line);
    if (output) {
      intent = true;
      const value = output[1]?.trim() ?? '';
      if (!value) continue;
      if (deliverable || value.length > 300) invalid.add('deliverable');
      else deliverable = value;
      continue;
    }
    const criterion = DONE_WHEN_LINE.exec(line);
    if (criterion) {
      intent = true;
      const value = criterion[1]?.trim() ?? '';
      if (!value || doneWhen.includes(value)) continue;
      if (value.length > 200 || doneWhen.length >= 3) invalid.add('doneWhen');
      else doneWhen.push(value);
      continue;
    }
    const dueLine = DUE_LINE.exec(line);
    if (dueLine) {
      intent = true;
      const value = dueLine[1]?.trim() ?? '';
      if (!value) continue;
      if (due !== undefined) { invalid.add('due'); continue; }
      if (NO_DEADLINE.test(value)) { due = null; continue; }
      const local = /^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value} 23:59` : value;
      const at = zonedLocalToEpoch(local, timeZone);
      if (at === null) invalid.add('due');
      else due = at;
    }
  }
  if (!intent) return { kind: 'none' };
  const missing: DelegationContractField[] = [];
  if (!deliverable && !invalid.has('deliverable')) missing.push('deliverable');
  if (doneWhen.length === 0 && !invalid.has('doneWhen')) missing.push('doneWhen');
  if (due === undefined && !invalid.has('due')) missing.push('due');
  if (missing.length > 0 || invalid.size > 0 || !deliverable || due === undefined) {
    return { kind: 'incomplete', missing, invalid: [...invalid] };
  }
  return {
    kind: 'complete',
    contract: {
      deliverable, doneWhen, dueAt: due, authority: 'needs_ceo_approval', scopeNotes: null,
      checkInEveryMinutes: null, verifier: 'ceo', criticality: 'normal', revision: 1,
    },
  };
}

export const CONTRACT_FIELD_LABEL: Record<DelegationContractField, string> = {
  deliverable: 'المطلوب: (التسليم بالظبط)',
  doneWhen: 'معيار الإنجاز: (سطر لكل معيار، لحد 3)',
  due: 'الموعد: (YYYY-MM-DD أو YYYY-MM-DD HH:MM، أو "بدون موعد")',
};

/** One question back to the CEO; nothing went to the employee. */
export function renderContractClarification(capture: Extract<DelegationCapture, { kind: 'incomplete' }>): string {
  const lines = ['شروط المهمة ناقصة، فما بعتش حاجة للموظف لسه.'];
  if (capture.missing.length > 0) {
    lines.push('ناقص:', ...capture.missing.map((field) => `- ${CONTRACT_FIELD_LABEL[field]}`));
  }
  if (capture.invalid.length > 0) {
    lines.push('محتاج تتظبط:', ...capture.invalid.map((field) => `- ${CONTRACT_FIELD_LABEL[field]}`));
  }
  lines.push('ابعت الأمر تاني كامل بالسطور دي، أو من غير أي سطر شروط لو مش عايز عقد للمهمة.');
  return lines.join('\n');
}

export type DecisionResult = Awaited<ReturnType<ModeratorAgent['processInboundMessage']>>;

export function buildReplyDecision(replyText: string, intent = 'executive_command'): DecisionResult {
  return {
    decision: {
      action: 'reply',
      intent,
      replyText,
      reasoning: 'Verified CEO executive command handler',
      confidence: 1,
      simulatedDelayMs: 0,
      sendAsVoiceNote: false,
    },
    shouldSendImmediately: true,
  };
}

/** A staff message is the executive module's: the customer lanes must not answer it. */
export function staffTurn(intent: 'executive_employee_reply' | 'executive_staff_message'): DecisionResult {
  return {
    decision: {
      action: 'ignore',
      intent,
      reasoning: 'Team member chat handled by the executive module',
      confidence: 1,
      simulatedDelayMs: 0,
    },
    shouldSendImmediately: false,
  };
}

export const DELEGATION_NOTE = '[CEO Follow-up Task]';

/**
 * Older versions wrote a lead dossier, or a task note on an existing dossier, when the CEO
 * delegated a task. The task lines are dropped; a dossier that held nothing else is archived.
 * Returns how many changed; running it again changes nothing.
 */
export function retireDelegatedLeadDossiers(deps: {
  store: Pick<CeoExecutiveSettingsStore, 'listFollowUpChatIds'>;
  memoryStore: Pick<MemoryStore, 'getDossier' | 'saveDossier' | 'listDossiers'>;
}): number {
  // Approval-mode delegations wrote a dossier without a follow-up thread, so recent dossiers are scanned too.
  const dossiers = new Map(deps.memoryStore.listDossiers().map((d) => [d.chatId, d]));
  for (const chatId of deps.store.listFollowUpChatIds()) {
    const dossier = dossiers.has(chatId) ? undefined : deps.memoryStore.getDossier(chatId);
    if (dossier) dossiers.set(chatId, dossier);
  }
  let retired = 0;
  for (const dossier of dossiers.values()) {
    if (!dossier.notes?.includes(DELEGATION_NOTE)) continue;
    const notes = dossier.notes.split('\n').filter((line) => !line.startsWith(DELEGATION_NOTE)).join('\n').trim();
    const onlyDelegation = dossier.stage === 'lead' && !notes && !dossier.facts.length && !dossier.commitments.length;
    deps.memoryStore.saveDossier({ ...dossier, stage: onlyDelegation ? 'archived' : dossier.stage, notes, updatedAt: Date.now() });
    retired++;
  }
  return retired;
}

export function parseJsonResponse(raw: string): ParsedCeoCommand | null {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced?.[1]?.trim() ?? trimmed;
  try {
    const parsed: unknown = JSON.parse(candidate);
    if (!isRecord(parsed)) return null;
    if (typeof parsed.isExecutiveCommand !== 'boolean') return null;
    return {
      isExecutiveCommand: parsed.isExecutiveCommand,
      isStatusInquiry: typeof parsed.isStatusInquiry === 'boolean' ? parsed.isStatusInquiry : undefined,
      statusAnswer: typeof parsed.statusAnswer === 'string' ? parsed.statusAnswer : undefined,
      targetPhone: typeof parsed.targetPhone === 'string' ? parsed.targetPhone : undefined,
      employeeName: typeof parsed.employeeName === 'string' ? parsed.employeeName : undefined,
      rosterMemberId: typeof parsed.rosterMemberId === 'string' ? parsed.rosterMemberId : undefined,
      messageToSend: typeof parsed.messageToSend === 'string' ? parsed.messageToSend : undefined,
      taskSummary: typeof parsed.taskSummary === 'string' ? parsed.taskSummary : undefined,
      sendAsVoiceNote: typeof parsed.sendAsVoiceNote === 'boolean' ? parsed.sendAsVoiceNote : undefined,
      isReminder: typeof parsed.isReminder === 'boolean' ? parsed.isReminder : undefined,
      reminderTopic: typeof parsed.reminderTopic === 'string' ? parsed.reminderTopic : undefined,
      reminderMessage: typeof parsed.reminderMessage === 'string' ? parsed.reminderMessage : undefined,
      remindAtLocal: typeof parsed.remindAtLocal === 'string' ? parsed.remindAtLocal : undefined,
      reminderAck: typeof parsed.reminderAck === 'string' ? parsed.reminderAck : undefined,
      cancelReminderId: typeof parsed.cancelReminderId === 'string' ? parsed.cancelReminderId : undefined,
    };
  } catch {
    return null;
  }
}

/** Arabic-Indic and Eastern Arabic digits to ASCII, so CEO-typed numbers compare equal. */
export function transliterateDigits(text: string): string {
  return text.replace(/[٠-٩۰-۹]/g, (ch) => {
    const code = ch.charCodeAt(0);
    return String(code >= 0x660 && code <= 0x669 ? code - 0x660 : code - 0x6f0);
  });
}

/**
 * #447 structural provenance: a non-roster command target is accepted only when
 * the CEO's own words carry the number (latest message or CEO-authored recent
 * lines). Employee text and assistant lines never source a target.
 */
export function ceoSourcedPhoneDigits(ceoTexts: string[]): Set<string> {
  const found = new Set<string>();
  for (const text of ceoTexts) {
    const ascii = transliterateDigits(text);
    for (const run of ascii.match(/\+?[\d][\d\s\-()]{6,}[\d]/g) ?? []) {
      const digits = normalizePhoneDigits(run);
      if (digits) found.add(digits);
    }
    const joined = normalizePhoneDigits(ascii.replace(/[^\d+]/g, ''));
    if (joined) found.add(joined);
  }
  return found;
}

export function isCeoSourcedTarget(digits: string, ceoDigits: Set<string>): boolean {
  if (ceoDigits.has(digits)) return true;
  // The CEO may write the local trunk form (0100…) while the model returns the
  // international form (+20100…): accept when the CEO form is a suffix.
  for (const candidate of ceoDigits) {
    const local = candidate.replace(/^0+/, '');
    if (local.length >= 8 && digits.endsWith(local)) return true;
  }
  return false;
}

export function parseStatusAnswer(raw: string): string | null {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced?.[1]?.trim() ?? trimmed;
  try {
    const parsed: unknown = JSON.parse(candidate);
    if (!isRecord(parsed) || typeof parsed.statusAnswer !== 'string') return null;
    const answer = parsed.statusAnswer.trim();
    return answer ? answer.slice(0, 2000) : null;
  } catch {
    return null;
  }
}

export function mapDecisionChoice(text: string): 'A' | 'B' | null {
  const cleaned = text.trim().toUpperCase();
  if (cleaned === 'A' || cleaned === 'أ' || cleaned === 'OPTION A') return 'A';
  if (cleaned === 'B' || cleaned === 'ب' || cleaned === 'OPTION B') return 'B';
  return null;
}
