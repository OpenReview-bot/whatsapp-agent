import { createHash } from 'node:crypto';
import { zonedSlot } from '../../../domain/zoned-time';
import type { DelegationContract } from './ceo-settings';

const MAX_LINE = 300;

function isArabic(locale: string): boolean {
  return locale.toLowerCase().startsWith('ar');
}

function day(at: number | null, locale: string, timeZone: string | null): string | null {
  if (at === null || !Number.isFinite(at) || !Number.isFinite(new Date(at).getTime())) return null;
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
  options: { locale: string; timeZone?: string | null; updated?: boolean } = { locale: 'en' }
): string {
  const arabic = isArabic(options.locale);
  const header = options.updated
    ? (arabic ? `🔄 تحديث شروط التاسك من النظام (مراجعة ${contract.revision}):` : `🔄 Updated task details from the system (revision ${contract.revision}):`)
    : (arabic ? '📋 تفاصيل التاسك من النظام:' : '📋 Task details from the system:');
  const lines: string[] = [header];
  lines.push(`${arabic ? 'المطلوب' : 'Deliverable'}: ${contract.deliverable.slice(0, MAX_LINE)}`);
  if (contract.doneWhen.length > 0) {
    lines.push(arabic ? 'معايير الإنجاز:' : 'Done when:');
    for (const criterion of contract.doneWhen.slice(0, 3)) lines.push(`  - ${criterion.slice(0, MAX_LINE)}`);
  }
  const due = day(contract.dueAt, options.locale, options.timeZone ?? null);
  if (due) lines.push(`${arabic ? 'الموعد' : 'Due'}: ${due}`);
  if (contract.scopeNotes) lines.push(`${arabic ? 'حدود الصلاحية' : 'Scope'}: ${contract.scopeNotes.slice(0, MAX_LINE)}`);
  if (contract.checkInEveryMinutes !== null) {
    lines.push(arabic
      ? `المتابعة: هنراجع معاك كل ${contract.checkInEveryMinutes} دقيقة`
      : `Check-in: every ${contract.checkInEveryMinutes} minutes`);
  }
  return lines.join('\n');
}

/** The due fragment, or nothing when the stored time is not a representable Date. */
function dueDateKey(at: number | null, timeZone: string | null): string {
  if (at === null || !Number.isFinite(new Date(at).getTime())) return '';
  try {
    return ` · ⏰ ${zonedSlot(at, timeZone).dateKey}`;
  } catch {
    return '';
  }
}

/**
 * #304 remainder: the one-line contract fragment a CEO digest or escalation line carries, so the
 * line says what "done" means and by when without opening the panel. Deterministic, from the
 * stored contract only.
 */
export function contractDigestFragment(contract: DelegationContract, timeZone: string | null = null): string {
  const due = dueDateKey(contract.dueAt, timeZone);
  const critical = contract.criticality === 'high' ? ' · 🔴' : '';
  return `🎯 ${contract.deliverable.slice(0, 60)} · rev ${contract.revision}${due}${critical}`;
}

/** A stable id per task, so a retried send is not a second message. */
export function contractBriefingLogicalId(chatId: string, taskKey: string, revision: number): string {
  return 'contract_briefing:' + createHash('sha256').update(JSON.stringify([chatId, taskKey, revision])).digest('hex');
}
