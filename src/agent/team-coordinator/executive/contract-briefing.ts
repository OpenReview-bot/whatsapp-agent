/**
 * #304: the contract goes to the employee as its own system message, never inside the CEO's words.
 *
 * The CEO's message is the CEO's. Appending criteria to it would put words in his mouth and leave the
 * employee unable to tell who said what. So the details travel separately, clearly attributed to the
 * system, right after the message the CEO wrote.
 */
import type { DelegationContract } from './ceo-settings';

const MAX_LINE = 240;

function isArabic(locale: string): boolean {
  return locale.toLowerCase().startsWith('ar');
}

function day(at: number | null, locale: string, timeZone: string | null): string | null {
  if (at === null) return null;
  const tag = locale.startsWith('ar') ? 'ar-EG' : 'en-GB';
  return new Date(at).toLocaleString(tag, {
    timeZone: timeZone ?? undefined, weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit',
  });
}

/**
 * The block the employee reads, attributed to the system so nobody mistakes it for the CEO's words.
 * Deterministic: every line comes from the stored contract, none from a model.
 */
export function renderContractBriefing(
  contract: DelegationContract,
  options: { locale: string; timeZone?: string | null } = { locale: 'en' }
): string {
  const arabic = isArabic(options.locale);
  const lines: string[] = [arabic ? '📋 تفاصيل التاسك من النظام:' : '📋 Task details from the system:'];
  lines.push(`${arabic ? 'المطلوب' : 'Deliverable'}: ${contract.deliverable.slice(0, MAX_LINE)}`);
  if (contract.doneWhen.length > 0) {
    lines.push(arabic ? 'معايير الإنجاز:' : 'Done when:');
    for (const criterion of contract.doneWhen.slice(0, 3)) lines.push(`  - ${criterion.slice(0, MAX_LINE)}`);
  }
  const due = day(contract.dueAt, options.locale, options.timeZone ?? null);
  if (due) lines.push(`${arabic ? 'الموعد' : 'Due'}: ${due}`);
  if (contract.scopeNotes) lines.push(`${arabic ? 'حدود الصلاحية' : 'Scope'}: ${contract.scopeNotes.slice(0, MAX_LINE)}`);
  return lines.join('\n');
}

/** A stable id per task, so a retried send is not a second message. */
export function contractBriefingLogicalId(chatId: string, taskKey: string): string {
  return `contract_briefing:${chatId}:${taskKey}`;
}
