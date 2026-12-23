import type { DossierFactRecord } from '../api/types';

/** Names and phone numbers for the queue, keyed by chat id, so a card says who is waiting. */
export type ModeratorDrawerContacts = Record<string, { name?: string; phone?: string }>;

/** Labels shown by ModeratorDrawer. Split out of ModeratorDrawer.tsx for #270. */

export const MINUTE = 60_000;

/** How long the customer behind a draft has been waiting, in the owner's language. */
export function waitedLabel(createdAt: number, now: number, tr: (arabic: string, english: string) => string): string {
  const minutes = Math.max(0, Math.floor((now - createdAt) / MINUTE));
  if (minutes < 1) return tr('وصلت دلوقتي', 'Just arrived');
  if (minutes < 60) return tr(`مستني من ${minutes} دقيقة`, `Waiting ${minutes} min`);
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return tr(`مستني من ${hours} ساعة`, `Waiting ${hours} h`);
  return tr(`مستني من ${Math.floor(hours / 24)} يوم`, `Waiting ${Math.floor(hours / 24)} d`);
}

/** The contact behind a chat id: its saved name and number, or the number in a phone-based id. */
export function contactLabel(chatId: string, contacts: ModeratorDrawerContacts | undefined): { name: string; phone?: string } | undefined {
  const [user, server] = chatId.split('@');
  // A @lid id is WhatsApp's internal number, not the customer's phone. The chat store
  // also saves it as the chat's phone and, with no sender name, as its name.
  const lid = server === 'lid';
  const known = contacts?.[chatId];
  const isLidNumber = (value?: string) => lid && Boolean(value) && value?.replace(/\D/g, '') === user;
  const storedPhone = known?.phone?.trim() || undefined;
  const phone = isLidNumber(storedPhone) ? undefined : storedPhone;
  const savedName = known?.name?.trim();
  const name = isLidNumber(savedName) ? undefined : savedName;
  if (name) return { name, phone: phone && phone.replace(/\D/g, '') !== name.replace(/\D/g, '') ? phone : undefined };
  if (phone) return { name: phone };
  return lid || !user ? undefined : { name: user };
}

export function confidenceLabel(value: number): string {
  return Math.round(Math.max(0, Math.min(1, value)) * 100).toString() + '%';
}

/** #625: provenance label for one dossier record (source messages, operator, or legacy unknown). */
export function provenanceLabel(record: DossierFactRecord, tr: (arabic: string, english: string) => string): string {
  if (record.provenance === 'operator') return tr('أضافها المشغّل', 'Added by operator');
  if (record.provenance === 'unknown') return tr('مصدر غير موثّق (سجل قديم)', 'Unverified source (legacy)');
  const count = record.sourceMessageIds.length;
  return count === 1
    ? tr('من رسالة واحدة', 'From 1 message')
    : tr(`من ${count} رسائل`, `From ${count} messages`);
}
