import type { SetupStepView } from '../api/setup';

type Tr = (ar: string, en: string) => string;

/** The step's name, and what to do next, in plain words. */
export function stepTitle(id: SetupStepView['id'], tr: Tr): string {
  if (id === 'business_profile') return tr('بيانات النشاط والأسلوب', 'Business profile and tone');
  if (id === 'whatsapp') return tr('ربط واتساب', 'WhatsApp connection');
  return tr('مزود الذكاء الاصطناعي', 'AI provider');
}

export function stepHint(item: SetupStepView, tr: Tr): string {
  if (item.status === 'done') {
    if (item.id === 'ai_provider') return tr('المزود رد على رسالة تجربة دلوقتي.', 'The provider just answered a test message.');
    if (item.id === 'whatsapp') return tr('الرقم متصل دلوقتي.', 'The number is connected right now.');
    return tr('بيانات النشاط محفوظة.', 'The business profile is saved.');
  }
  if (item.reason === 'not_checked') return tr('لسه ما اتفحصش. دوس "افحص تاني".', 'Not checked yet. Press "Check again".');
  if (item.id === 'business_profile') return tr('اكتب اسم النشاط والأسلوب والكلمات الممنوعة من إعدادات الشخصية.', 'Add the business name, tone and words to avoid in the persona settings.');
  if (item.id === 'whatsapp') {
    return item.reason === 'connecting'
      ? tr('الربط شغال. امسح الكود أو اكتب كود الربط من إدارة الاتصال.', 'Pairing is under way. Scan the code or enter the pairing code from Manage connection.')
      : tr('اربط الرقم من الإعدادات العامة، إدارة الاتصال.', 'Link the number from General settings, Manage connection.');
  }
  if (item.reason === 'no_key') return tr('محتاج مفتاح المزود في إعدادات السيرفر، وبعدين افحص تاني.', 'The provider key goes in the server settings; then check again.');
  return tr('المفتاح موجود بس المزود ما ردش. راجع المفتاح أو الشبكة وافحص تاني.', 'A key is set but the provider did not answer. Check the key or the network and try again.');
}
