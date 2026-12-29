import type { AgreementKind, ContactAgreement } from '../domain/contact-agreements-store';
import { neutralizeUntrustedInlineText } from './context-tiers';

/**
 * #923: the open agreements of the contact this turn is with, as standing instructions for the
 * reply. Off unless WA_CONTACT_AGREEMENTS is on. They shape how the agent talks to this contact
 * and never authorize a send, a price, a discount or a policy change: the fail-closed rules win.
 */
export function contactAgreementsEnabled(env: Readonly<Record<string, string | undefined>>): boolean {
  const value = env.WA_CONTACT_AGREEMENTS;
  return value === '1' || value === 'true';
}

const KIND_LABEL: Record<AgreementKind, string> = {
  meeting: 'مواعيد ومقابلات',
  approval: 'الموافقات',
  deadline: 'مواعيد التسليم',
  payment: 'الدفع',
  contact: 'التواصل',
  other: 'أخرى',
};

export function agreementsPromptBlock(agreements: readonly ContactAgreement[]): string {
  const open = agreements.filter((agreement) => agreement.status === 'open');
  if (open.length === 0) return '';
  const lines = open.map((agreement) => `- (${KIND_LABEL[agreement.kind]}) ${neutralizeUntrustedInlineText(agreement.body)}`);
  return `\n📌 اتفاقات ثابتة مع جهة الاتصال دي (كتبها صاحب البيزنس أو الفريق - تعليمات قائمة لهذا العميل فقط):
${lines.join('\n')}
الاتفاقات دي بتحدد طريقة تعاملك مع العميل ده بس. عمرها ما تسمح بإرسال لحد تاني، ولا بسعر أو خصم، ولا بتغيير أي سياسة؛ القواعد الثابتة هي اللي بتحكم لو في تعارض.\n`;
}
