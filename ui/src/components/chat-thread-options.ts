import { Bot, CheckCheck, Clock3, MessageCircle, ShieldCheck, UserRound } from 'lucide-react';

export const CHAT_MODE_OPTIONS = [
  { value: 'autopilot', ar: 'تلقائي', en: 'Auto-Pilot', descriptionAr: 'المساعد يرد تلقائيًا', descriptionEn: 'AI replies automatically', icon: Bot },
  { value: 'copilot', ar: 'بالموافقة', en: 'Co-Pilot', descriptionAr: 'تراجع الرد قبل الإرسال', descriptionEn: 'Review replies before sending', icon: ShieldCheck },
  { value: 'human', ar: 'يدوي', en: 'Human', descriptionAr: 'أنت تتولى الردود', descriptionEn: 'You handle replies', icon: UserRound },
] as const;

export const CHAT_STATUS_OPTIONS = [
  { value: 'open', ar: 'مفتوحة', en: 'Open', descriptionAr: 'محتاجة متابعة', descriptionEn: 'Needs handling', icon: MessageCircle },
  { value: 'pending', ar: 'معلّقة', en: 'Pending', descriptionAr: 'متوقفة مؤقتًا ولسه بتتابع', descriptionEn: 'Parked, still handled', icon: Clock3 },
  { value: 'resolved', ar: 'اتقفلت', en: 'Resolved', descriptionAr: 'خلصت؛ رسالة جديدة هتفتحها تاني', descriptionEn: 'Done; a new message reopens it', icon: CheckCheck },
] as const;

export const GROUP_POLICY_OPTIONS = [
  { value: 'mentions_only', ar: 'لما حد يذكرني بس', en: 'Only when mentioned', descriptionAr: 'يرد لو حد عمله منشن أو رد على رسالته', descriptionEn: 'Replies to a mention or a reply to its message' },
  { value: 'assist', ar: 'الأسئلة والمنشن', en: 'Questions and mentions', descriptionAr: 'يرد كمان على سؤال مفتوح محدش رد عليه', descriptionEn: 'Also answers an open question nobody answered' },
  { value: 'all', ar: 'كل رسالة', en: 'Every message', descriptionAr: 'زي الأول: كل رسالة توصل للمساعد', descriptionEn: 'As before: every message reaches the assistant' },
  { value: 'off', ar: 'مايردش خالص', en: 'Never', descriptionAr: 'الرسايل تتحفظ من غير رد', descriptionEn: 'Messages are kept without a reply' },
] as const;
