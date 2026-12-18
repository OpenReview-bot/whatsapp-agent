/**
 * #268 (WA-AUDIT-27): Executive Assistant messages per locale, with owner overrides.
 *
 * Nudges and the escalation notice are customer-facing (they reach employees and the
 * CEO), so the owner can rewrite them. The digest labels follow the locale only.
 */

export const EXECUTIVE_LOCALES = ['ar-EG', 'ar-SA', 'ar', 'en'] as const;
export type ExecutiveLocale = (typeof EXECUTIVE_LOCALES)[number];
/** The locale the Executive Assistant shipped with; existing workspaces keep it. */
export const DEFAULT_EXECUTIVE_LOCALE: ExecutiveLocale = 'ar-EG';

/** Templates an owner may override, with the variables each one may use. */
export const OVERRIDABLE_TEMPLATE_VARIABLES = {
  nudge1: ['name', 'task'],
  nudge2: ['name', 'task'],
  nudge3: ['name', 'task'],
  nudgeBlocker: ['name', 'task', 'blocker'],
  escalation: ['label', 'count', 'task'],
  /** #295: the one private question a colleague gets before the mediator escalates. */
  peerQuestion: ['task']
} as const;
export type OverridableTemplateKey = keyof typeof OVERRIDABLE_TEMPLATE_VARIABLES;
export type ExecutiveTemplateOverrides = Partial<Record<OverridableTemplateKey, string>>;
export const MAX_TEMPLATE_LENGTH = 500;
/** WhatsApp / Meta Cloud text message ceiling; digests are capped at or below this length. */
export const MAX_DIGEST_LENGTH = 4096;
const MAX_DIGEST_LINE_LENGTH = 240;

function capDigestLine(line: string): string {
  return line.length <= MAX_DIGEST_LINE_LENGTH ? line : `${line.slice(0, MAX_DIGEST_LINE_LENGTH - 1)}…`;
}

function capDigestBody(text: string): string {
  return text.length <= MAX_DIGEST_LENGTH ? text : `${text.slice(0, MAX_DIGEST_LENGTH - 1)}…`;
}

interface ExecutiveCatalog {
  fallbackName: string;
  nudge1: string;
  nudge2: string;
  nudge3: string;
  /** #289: a nudge that names the blocker the employee reported. */
  nudgeBlocker: string;
  escalation: string;
  /** #303: the headline when an agreed time passed and the private check-in had no answer. */
  escalationMissedCommitment: string;
  /** #303: the headline when agreed times keep passing, after the private check-ins are used up. */
  escalationRepeatedMisses: string;
  /** #303: the one private question after a missed commitment, before the CEO hears of it. */
  checkIn: string;
  briefLastReply: string;
  briefNoReply: string;
  briefBlocker: string;
  briefNeeded: string;
  briefDeadlineChange: string;
  briefDeadlineNeeded: string;
  briefDraftsOnly: string;
  digestTitle: string;
  digestDone: string;
  digestBlocked: string;
  digestWaiting: string;
  digestNone: string;
  /** #302 review: the line that says how many entries a section left out. */
  digestMore: string;
  conflict: string;
  /** #295: the private question to a colleague whose side has not been heard yet. */
  peerQuestion: string;
  /** #295: what the CEO reads while that question is out, so the silence is explained. */
  mediatorChecking: string;
  /** #306: what the CEO reads about an employee reply under the default policy; never the employee's words. */
  replyHeadline: string;
  replyDone: string;
  replyWaitingOnPeer: string;
  replyUnavailable: string;
  replyUnreadable: string;
}

const CATALOG: Record<ExecutiveLocale, ExecutiveCatalog> = {
  'ar-EG': {
    fallbackName: 'يا بطل',
    nudge1: 'أهلاً {name}، طمني وصلت لإيه في "{task}"؟',
    nudge2: 'مساء الخير {name}، محتاجين تحديث سريع على "{task}" عشان ميعاد التسليم. فيه حاجة معطلاك؟',
    nudge3: 'أهلاً {name}، فيه حاجة معطلاك في "{task}"؟ رد بـ "أيوه" أو "لا"، ولو محتاج وقت زيادة قولي الميعاد الجديد.',
    nudgeBlocker: 'أهلاً {name}، بخصوص "{task}": قلت إن فيه حاجة معطلاك — "{blocker}". محتاج مني حاجة عشان تخلص؟',
    escalation: '🚨 تصعيد متابعة: اتبعت {count} تذكيرات لـ {label} بخصوص "{task}".',
    escalationMissedCommitment: '🚨 تصعيد متابعة: {label}، ميعاد "{task}" المتفق عليه كان الساعة {eta} وعدى. فيه سؤال خاص اتجهز الساعة {checkIn} ومفيش رد لسه.',
    checkIn: 'أهلاً {name}، ميعاد "{task}" كان الساعة {eta}. ماشي تمام ولا محتاج ميعاد جديد؟',
    briefLastReply: 'آخر رد: {time}',
    briefNoReply: 'مفيش رد من وقت ما المهمة اتبعتت الساعة {time}',
    briefBlocker: 'العائق اللي اتذكر: {reason}',
    briefNeeded: 'محتاج قرارك: مد الميعاد، أو تواصل مباشر، أو تحويل المهمة لحد تاني.',
    briefDeadlineChange: '⏰ كان ملتزم بـ {from} ودلوقتي عايز {to}. الميعاد الأصلي ماشي لحد ما توافق.',
    briefDeadlineNeeded: 'محتاج قرارك: توافق على الميعاد الجديد ولا يلتزم بالأصلي؟',
    escalationRepeatedMisses: '🚨 تصعيد متابعة: {label}، ميعاد "{task}" المتفق عليه عدى {count} مرات، وآخر ميعاد كان {eta}.',
    briefDraftsOnly: 'الرسايل للموظف كانت مسودات مستنية الموافقة في الداشبورد، فممكن ميكونش شافها.',
    digestTitle: '📊 ملخص المتابعة اليومي ({time}):',
    digestDone: '✅ تم إنجازه ({count}):',
    digestBlocked: '⚠️ متأخر / محتاج قرارك ({count}):',
    digestWaiting: '⏳ في الانتظار ({count}):',
    digestNone: '• لا يوجد',
    digestMore: '• +{count} غيرها',
    conflict: 'تعارض',
    peerQuestion: 'سؤال سريع بخصوص "{task}": في زميل مستني تسليم منها. إيه اللي محتاجه أو اللي معطّلك عشان تخلص؟',
    mediatorChecking: '⚖️ {label} مستني {peer} على "{task}". سألت {peer} الأول بشكل خاص، وهبلغك أول ما يرد أو بعد {minutes} دقيقة.',
    replyHeadline: '📩 {label} بخصوص "{task}":',
    replyDone: 'قال إن المهمة خلصت.',
    replyWaitingOnPeer: 'مستني حد من الفريق عشان يكمل.',
    replyUnavailable: '{label} مش متاح النهاردة، فوقفت متابعة "{task}" 24 ساعة.',
    replyUnreadable: 'ماقدرتش أفهم رده، شوف المحادثة من الداشبورد.'
  },
  'ar-SA': {
    fallbackName: 'يا الغالي',
    nudge1: 'هلا {name}، وش آخر الأخبار في "{task}"؟',
    nudge2: 'مساء الخير {name}، نحتاج تحديث سريع على "{task}" عشان موعد التسليم. فيه شي معطلك؟',
    nudge3: 'هلا {name}، فيه شي معطلك في "{task}"؟ رد بـ "إيه" أو "لا"، وإذا تحتاج وقت زيادة عطني الموعد الجديد.',
    nudgeBlocker: 'هلا {name}، بخصوص "{task}": قلت إن فيه شي معطلك — "{blocker}". تحتاج مني شي عشان تخلص؟',
    escalation: '🚨 تصعيد متابعة: انرسل {count} تذكيرات لـ {label} بخصوص "{task}".',
    escalationMissedCommitment: '🚨 تصعيد متابعة: {label}، موعد "{task}" المتفق عليه كان الساعة {eta} وفات. فيه سؤال خاص تجهز الساعة {checkIn} وما وصل رد للحين.',
    checkIn: 'هلا {name}، موعد "{task}" كان الساعة {eta}. كل شي تمام ولا تحتاج موعد جديد؟',
    briefLastReply: 'آخر رد: {time}',
    briefNoReply: 'ما فيه رد من وقت إرسال المهمة الساعة {time}',
    briefBlocker: 'العائق المذكور: {reason}',
    briefNeeded: 'نحتاج قرارك: تمديد الموعد، أو تواصل مباشر، أو تحويل المهمة لشخص ثاني.',
    briefDeadlineChange: '⏰ كان ملتزم بـ {from} والحين يبي {to}. الموعد الأصلي قائم لين توافق.',
    briefDeadlineNeeded: 'نحتاج قرارك: توافق على الموعد الجديد ولا يلتزم بالأصلي؟',
    escalationRepeatedMisses: '🚨 تصعيد متابعة: {label}، موعد "{task}" المتفق عليه فات {count} مرات، وآخر موعد كان {eta}.',
    briefDraftsOnly: 'الرسائل للموظف كانت مسودات تنتظر الموافقة في لوحة التحكم، فيمكن ما شافها.',
    digestTitle: '📊 ملخص المتابعة اليومي ({time}):',
    digestDone: '✅ تم إنجازه ({count}):',
    digestBlocked: '⚠️ متأخر أو يحتاج قرارك ({count}):',
    digestWaiting: '⏳ بالانتظار ({count}):',
    digestNone: '• لا يوجد',
    digestMore: '• +{count} غيرها',
    conflict: 'تعارض',
    peerQuestion: 'سؤال سريع بخصوص "{task}": فيه زميل ينتظر تسليمًا منها. ما الذي تحتاجه أو ما الذي يعيقك حتى تُنجزه؟',
    mediatorChecking: '⚖️ {label} ينتظر {peer} على "{task}". سألت {peer} أولًا بشكل خاص، وسأبلغك فور ردّه أو بعد {minutes} دقيقة.',
    replyHeadline: '📩 {label} بخصوص "{task}":',
    replyDone: 'يقول إن المهمة خلصت.',
    replyWaitingOnPeer: 'ينتظر أحد من الفريق عشان يكمل.',
    replyUnavailable: '{label} مو متاح اليوم، فوقفت متابعة "{task}" 24 ساعة.',
    replyUnreadable: 'ما قدرت أفهم رده، شوف المحادثة من لوحة التحكم.'
  },
  ar: {
    fallbackName: 'زميلنا',
    nudge1: 'مرحبًا {name}، ما آخر المستجدات في "{task}"؟',
    nudge2: 'مساء الخير {name}، نحتاج إلى تحديث سريع بشأن "{task}" قبل موعد التسليم. هل هناك ما يعيقك؟',
    nudge3: 'مرحبًا {name}، هل هناك ما يعيقك في "{task}"؟ يكفي الرد بنعم أو لا، وإذا احتجت وقتًا إضافيًا فأخبرني بالموعد الجديد.',
    nudgeBlocker: 'مرحبًا {name}، بخصوص "{task}": ذكرت أن هناك ما يعيقك — "{blocker}". هل تحتاج شيئًا مني لإنجازها؟',
    escalation: '🚨 تصعيد متابعة: أُرسلت {count} تذكيرات إلى {label} بشأن "{task}".',
    escalationMissedCommitment: '🚨 تصعيد متابعة: {label}، الموعد المتفق عليه لـ "{task}" كان الساعة {eta} وقد مضى. جُهّز سؤال خاص الساعة {checkIn} ولم يصل رد حتى الآن.',
    checkIn: 'مرحبًا {name}، كان موعد "{task}" الساعة {eta}. هل كل شيء على ما يرام أم تحتاج إلى موعد جديد؟',
    briefLastReply: 'آخر رد: {time}',
    briefNoReply: 'لا رد منذ إرسال المهمة الساعة {time}',
    briefBlocker: 'العائق المذكور: {reason}',
    briefNeeded: 'المطلوب منك: تمديد الموعد، أو تواصل مباشر، أو إسناد المهمة لشخص آخر.',
    briefDeadlineChange: '⏰ كان ملتزمًا بـ {from} ويطلب الآن {to}. يبقى الموعد الأصلي قائمًا حتى توافق.',
    briefDeadlineNeeded: 'المطلوب منك: الموافقة على الموعد الجديد أو إلزامه بالموعد الأصلي.',
    escalationRepeatedMisses: '🚨 تصعيد متابعة: {label}، مضى الموعد المتفق عليه لـ "{task}" {count} مرات، وكان آخر موعد {eta}.',
    briefDraftsOnly: 'كانت الرسائل إلى الموظف مسودات تنتظر الموافقة في لوحة التحكم، فقد لا يكون اطلع عليها.',
    digestTitle: '📊 ملخص المتابعة اليومي ({time}):',
    digestDone: '✅ تم إنجازه ({count}):',
    digestBlocked: '⚠️ متأخر أو بانتظار قرارك ({count}):',
    digestWaiting: '⏳ قيد الانتظار ({count}):',
    digestNone: '• لا يوجد',
    digestMore: '• +{count} غيرها',
    conflict: 'تعارض',
    peerQuestion: 'سؤال سريع بخصوص "{task}": هناك زميل ينتظر تسليمًا منها. ماذا تحتاج أو ما الذي يعيقك لإنجازه؟',
    mediatorChecking: '⚖️ {label} ينتظر {peer} على "{task}". سألت {peer} أولًا على انفراد، وسأبلغك فور الرد أو بعد {minutes} دقيقة.',
    replyHeadline: '📩 {label} بشأن "{task}":',
    replyDone: 'يفيد بأن المهمة أُنجزت.',
    replyWaitingOnPeer: 'ينتظر أحد أعضاء الفريق ليكمل.',
    replyUnavailable: '{label} غير متاح اليوم، فأوقفت متابعة "{task}" لمدة 24 ساعة.',
    replyUnreadable: 'تعذر عليّ فهم رده، يمكنك مراجعة المحادثة من لوحة التحكم.'
  },
  en: {
    fallbackName: 'team',
    nudge1: 'Hi {name}, how is "{task}" going?',
    nudge2: 'Hi {name}, could you send a quick update on "{task}" before the deadline? Is anything blocking you?',
    nudge3: 'Hi {name}, is anything blocking "{task}"? A yes or no is enough, and if you need more time, tell me the new time.',
    nudgeBlocker: 'Hi {name}, about "{task}": you said "{blocker}" is in the way. Do you need anything from me to finish it?',
    escalation: '🚨 Follow-up escalation: {count} reminders sent to {label} about "{task}".',
    escalationMissedCommitment: '🚨 Follow-up escalation: {label} agreed to finish "{task}" by {eta}, and that time has passed. A private check-in prepared at {checkIn} has no answer yet.',
    checkIn: 'Hi {name}, "{task}" was due at {eta}. Is it on track, or do you need a new time?',
    briefLastReply: 'Last reply: {time}',
    briefNoReply: 'No reply since the task was sent at {time}',
    briefBlocker: 'Reported blocker: {reason}',
    briefNeeded: 'Needed from you: extend the deadline, contact them directly, or reassign the task.',
    briefDeadlineChange: '⏰ Committed to {from}, now asking for {to}. The original deadline stands until you approve.',
    briefDeadlineNeeded: 'Needed from you: approve the new deadline or hold them to the original one.',
    escalationRepeatedMisses: '🚨 Follow-up escalation: {label} has missed the agreed time for "{task}" {count} times; the latest was {eta}.',
    briefDraftsOnly: 'Messages to the employee were drafts waiting for approval on the dashboard, so they may not have seen them.',
    digestTitle: '📊 Daily follow-up summary ({time}):',
    digestDone: '✅ Done ({count}):',
    digestBlocked: '⚠️ Late or needs your decision ({count}):',
    digestWaiting: '⏳ Waiting ({count}):',
    digestNone: '• None',
    digestMore: '• +{count} more',
    conflict: 'Conflict',
    peerQuestion: 'Quick question about "{task}": a colleague is waiting on a handover from it. What do you need, or what is holding it up?',
    mediatorChecking: '⚖️ {label} is waiting on {peer} for "{task}". I have asked {peer} privately first, and will tell you as soon as they answer or after {minutes} minutes.',
    replyHeadline: '📩 {label} on "{task}":',
    replyDone: 'Says the task is done.',
    replyWaitingOnPeer: 'Waiting on a teammate to continue.',
    replyUnavailable: '{label} is unavailable today, so I paused the follow-up on "{task}" for 24 hours.',
    replyUnreadable: 'I could not read this reply. You can open the chat on the dashboard.'
  }
};

/** #306: the language a model writes in for each locale. */
export const EXECUTIVE_LOCALE_LANGUAGE: Record<ExecutiveLocale, string> = {
  'ar-EG': 'Egyptian Arabic',
  'ar-SA': 'Saudi (Gulf) Arabic',
  ar: 'Modern Standard Arabic',
  en: 'English'
};

export function isExecutiveLocale(value: unknown): value is ExecutiveLocale {
  return typeof value === 'string' && EXECUTIVE_LOCALES.some((locale) => locale === value);
}

function isOverridableKey(value: string): value is OverridableTemplateKey {
  return Object.hasOwn(OVERRIDABLE_TEMPLATE_VARIABLES, value);
}

const PLACEHOLDER = /\{([^{}]*)\}/g;

/** Replaces {variable} placeholders. Values are inserted once, so a value holding braces stays literal. */
export function renderTemplate(template: string, values: Record<string, string | number>): string {
  return template.replace(PLACEHOLDER, (match, name: string) => {
    const value = values[name];
    return value === undefined ? match : String(value);
  });
}

/**
 * Validates owner overrides. Returns the cleaned overrides, or the first problem.
 * An empty or blank value removes the override, so the locale default applies.
 */
export function validateTemplateOverrides(input: unknown):
  { ok: true; overrides: ExecutiveTemplateOverrides } | { ok: false; error: string } {
  if (input === null || input === undefined) return { ok: true, overrides: {} };
  if (typeof input !== 'object' || Array.isArray(input)) return { ok: false, error: 'messageTemplates must be an object' };
  const overrides: ExecutiveTemplateOverrides = {};
  for (const [key, raw] of Object.entries(input)) {
    if (!isOverridableKey(key)) return { ok: false, error: `Unknown message template "${key}"` };
    if (raw === null) continue;
    if (typeof raw !== 'string') return { ok: false, error: `Message template "${key}" must be text` };
    const text = raw.trim();
    if (!text) continue;
    if (text.length > MAX_TEMPLATE_LENGTH) {
      return { ok: false, error: `Message template "${key}" is longer than ${MAX_TEMPLATE_LENGTH} characters` };
    }
    const allowed: readonly string[] = OVERRIDABLE_TEMPLATE_VARIABLES[key];
    for (const match of text.matchAll(PLACEHOLDER)) {
      const name = match[1] ?? '';
      if (!allowed.includes(name)) {
        return { ok: false, error: `Message template "${key}" uses {${name}}; allowed: ${allowed.map((v) => `{${v}}`).join(', ')}` };
      }
    }
    overrides[key] = text;
  }
  return { ok: true, overrides };
}

export interface EscalationFacts {
  label: string;
  count: number;
  task: string;
  sentAt: string;
  lastReplyAt: string | null;
  blocker: string | null;
  /** checkInAt when a private check-in had no answer; otherwise the agreed times kept passing. */
  missedCommitment?: { eta: string; misses: number; checkInAt?: string };
  /** Messages to the employee were only drafted (approval mode). */
  draftsOnly: boolean;
}

export interface ExecutiveMessages {
  nudge(input: { nudgeNumber: number; employeeName: string | null; task: string }): string;
  /** #289: the nudge rewritten around the blocker the employee reported. */
  nudgeAboutBlocker(input: { employeeName: string | null; task: string; blocker: string }): string;
  checkIn(input: { employeeName: string | null; task: string; eta: string }): string;
  /** A brief built only from the thread record; times are wall-clock in the workspace zone. */
  escalation(input: EscalationFacts): string;
  digest(input: { time: string; done: string[]; blocked: string[]; waiting: string[] }): string;
  /** #306: a reply summary for the CEO; an absence uses a fixed neutral line and no summary. */
  employeeReply(input: EmployeeReplyFacts): string;
  /** #307: what the store holds about one thread, in the CEO's language; times are wall-clock. */
  statusLine(input: StatusLineFacts): string;
  conflictLabel: string;
  /** #295: the private question to a colleague, in the owner's language and words. */
  peerQuestion(input: { task: string }): string;
  /** #295: the note to the CEO that the colleague is being asked first. */
  mediatorChecking(input: { label: string; peer: string; task: string; minutes: number }): string;
}

export interface StatusLineFacts {
  label: string;
  task: string;
  /** When the task went out; the anchor for "no reply since". */
  sentAt: string;
  lastReplyAt: string | null;
  blocker: string | null;
}

export interface EmployeeReplyFacts {
  label: string;
  task: string;
  kind: 'done' | 'absence' | 'waiting_on_peer' | 'unreadable' | 'other';
  /** One line from the classifier, written for the CEO; null when it gave none. */
  summary: string | null;
  blocker: string | null;
  decisionNeeded: boolean;
  /** Set when the employee asks to move a deadline they committed to. */
  deadlineChange?: { from: string; to: string };
}

export function executiveMessages(locale: ExecutiveLocale, overrides: ExecutiveTemplateOverrides = {}): ExecutiveMessages {
  const catalog = CATALOG[locale];
  const template = (key: OverridableTemplateKey): string => overrides[key] ?? catalog[key];
  const section = (title: string, lines: string[]): string[] => {
    const shown = lines.slice(0, 5).map(capDigestLine);
    const hidden = lines.length - shown.length;
    const body = hidden > 0 ? [...shown, renderTemplate(catalog.digestMore, { count: hidden })] : shown;
    return [renderTemplate(title, { count: lines.length }), body.length ? body.join('\n') : catalog.digestNone];
  };
  return {
    nudge({ nudgeNumber, employeeName, task }) {
      const key: OverridableTemplateKey = nudgeNumber <= 1 ? 'nudge1' : nudgeNumber === 2 ? 'nudge2' : 'nudge3';
      return renderTemplate(template(key), { name: employeeName || catalog.fallbackName, task });
    },
    nudgeAboutBlocker({ employeeName, task, blocker }) {
      return renderTemplate(template('nudgeBlocker'), { name: employeeName || catalog.fallbackName, task, blocker });
    },
    checkIn({ employeeName, task, eta }) {
      return renderTemplate(catalog.checkIn, { name: employeeName || catalog.fallbackName, task, eta });
    },
    escalation({ label, count, task, sentAt, lastReplyAt, blocker, missedCommitment, draftsOnly }) {
      const headline = !missedCommitment
        ? renderTemplate(template('escalation'), { label, count, task })
        : missedCommitment.checkInAt
          ? renderTemplate(catalog.escalationMissedCommitment, { label, task, eta: missedCommitment.eta, checkIn: missedCommitment.checkInAt })
          : renderTemplate(catalog.escalationRepeatedMisses, { label, task, eta: missedCommitment.eta, count: missedCommitment.misses });
      return [
        headline,
        lastReplyAt ? renderTemplate(catalog.briefLastReply, { time: lastReplyAt }) : renderTemplate(catalog.briefNoReply, { time: sentAt }),
        ...(blocker ? [renderTemplate(catalog.briefBlocker, { reason: blocker })] : []),
        ...(draftsOnly ? [catalog.briefDraftsOnly] : []),
        catalog.briefNeeded
      ].join('\n');
    },
    digest({ time, done, blocked, waiting }) {
      return capDigestBody([
        renderTemplate(catalog.digestTitle, { time }),
        '',
        ...section(catalog.digestDone, done),
        '',
        ...section(catalog.digestBlocked, blocked),
        '',
        ...section(catalog.digestWaiting, waiting)
      ].join('\n'));
    },
    employeeReply({ label, task, kind, summary, blocker, decisionNeeded, deadlineChange }) {
      if (kind === 'absence') return renderTemplate(catalog.replyUnavailable, { label, task });
      const fallback = kind === 'done' ? catalog.replyDone
        : kind === 'waiting_on_peer' ? catalog.replyWaitingOnPeer
        : kind === 'unreadable' ? catalog.replyUnreadable : null;
      const body = summary ?? (blocker ? renderTemplate(catalog.briefBlocker, { reason: blocker }) : fallback);
      return [
        renderTemplate(catalog.replyHeadline, { label, task }),
        ...(body ? [body] : []),
        ...(deadlineChange ? [renderTemplate(catalog.briefDeadlineChange, deadlineChange), catalog.briefDeadlineNeeded]
          : decisionNeeded ? [catalog.briefNeeded] : [])
      ].join('\n');
    },
    statusLine({ label, task, sentAt, lastReplyAt, blocker }) {
      return [
        `${label} — "${task}"`,
        lastReplyAt ? renderTemplate(catalog.briefLastReply, { time: lastReplyAt }) : renderTemplate(catalog.briefNoReply, { time: sentAt }),
        ...(blocker ? [renderTemplate(catalog.briefBlocker, { reason: blocker })] : [])
      ].join('\n');
    },
    conflictLabel: catalog.conflict,
    peerQuestion({ task }) {
      return renderTemplate(template('peerQuestion'), { task });
    },
    mediatorChecking({ label, peer, task, minutes }) {
      return renderTemplate(catalog.mediatorChecking, { label, peer, task, minutes });
    }
  };
}
