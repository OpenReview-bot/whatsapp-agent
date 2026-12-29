import { ContactAgreementsPanel } from './ContactAgreementsPanel';
import { DeliverablesPanel } from './DeliverablesPanel';

/** The panels kept beside a one-to-one chat's notes: standing agreements (#923) and client approvals (#931). */
export function ContactSidePanels({ chatId }: { chatId: string }) {
  return <>
    <ContactAgreementsPanel key={`agreements-${chatId}`} chatId={chatId} />
    <DeliverablesPanel key={`deliverables-${chatId}`} chatId={chatId} />
  </>;
}
