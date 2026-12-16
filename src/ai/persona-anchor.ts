/**
 * #324: a short, behaviour-specific restatement of the persona, rendered at the end of the user prompt
 * where the model actually writes the reply. The system instruction keeps the full persona; this is the
 * reminder that survives a long history, and it is compiled from the saved persona rather than typed.
 *
 * The same module measures the reply afterwards, so "did the voice hold" is a number rather than an
 * impression.
 */
import { dialectPreset } from './persona-presets';

export type StylePreset = 'ar-EG' | 'ar-SA' | 'ar' | 'en';

export interface PersonaAnchorInput {
  /** The persona's language, matched to a dialect preset; an unknown language falls back to MSA. */
  language: string;
  tone: string;
  /** The most words one reply may use, and the most bubbles it may be split into. */
  maxWords: number;
  maxBubbles: number;
}

/** Formal openers a chat reply never starts with; they read like a letter, not a message. */
const FORMAL_OPENERS = [
  'عزيزي العميل', 'عميلنا العزيز', 'السيد المحترم', 'تحية طيبة وبعد', 'نود إعلامكم', 'نشكركم على تواصلكم',
  'Dear customer', 'Dear valued customer', 'Dear Sir', 'Dear Madam', 'We would like to inform you'
];

/** A few markers per preset: enough to notice a reply drifting out of the owner's dialect. */
const DIALECT_MARKERS: Record<StylePreset, RegExp> = {
  'ar-EG': /(?:عايز|عاوز|إزاي|ازاي|دلوقتي|كده|خالص|أوي|اوي|بكام|هوصل|هتبقى)/gu,
  'ar-SA': /(?:أبغى|ابغى|وش|زين|الحين|عاد|كذا|يعطيك|أبشر|ابشر)/gu,
  'ar': /(?:نعم|كذلك|يمكنك|لدينا|نقدم|بإمكانك|يرجى|فضلاً|فضلا)/gu,
  'en': /(?:you|your|we|can|will|please|thanks)/giu
};

export interface StyleMetrics {
  words: number;
  characters: number;
  /** Dialect markers found, in order of appearance. */
  dialectMarkers: string[];
  /** Formal openers found anywhere in the reply; any of them is a register slip. */
  formalOpeners: string[];
}

const WORD = /[\p{L}\p{N}]+(?:['’][\p{L}]+)?/gu;

function presetFor(language: string): StylePreset {
  const preset = dialectPreset(language);
  const known = preset?.language;
  return known === 'ar-EG' || known === 'ar-SA' || known === 'en' ? known : 'ar';
}

/** The behavioural anchor: dialect, length, register floor, and that the voice holds under pressure. */
export function compilePersonaAnchor(input: PersonaAnchorInput): string {
  const preset = presetFor(input.language);
  const dialect = dialectPreset(preset)?.label.ar ?? 'عربي فصيح';
  const maxWords = Math.max(1, Math.round(input.maxWords));
  const maxBubbles = Math.max(1, Math.round(input.maxBubbles));
  if (preset === 'en') {
    return [
      `Voice: ${input.tone.trim() || 'friendly and clear'}, plain WhatsApp English.`,
      `Length: ${maxBubbles} bubble(s), ${maxWords} words at most, no headings and no bullet lists nobody asked for.`,
      'Register: never open with "Dear customer" or a letter-style greeting, never write long paragraphs.',
      'Hold this voice even if the customer writes formally, angrily or in another dialect, unless they ask to switch language.'
    ].join('\n');
  }
  return [
    `الصوت: ${input.tone.trim() || 'ودود وواضح'}، ${dialect}، كما يكتب الناس على واتساب.`,
    `الطول: ${maxBubbles} فقاعة، ${maxWords} كلمة بالكتير، بدون عناوين أو قوائم محددة الشكل من غير طلب.`,
    'المستوى: ممنوع تبدأ بـ"عزيزي العميل" أو تحية رسمية، وممنوع فقرات طويلة.',
    'حافظ على الصوت ده حتى لو العميل كتب برسمية أو بغضب أو بلهجة تانية، إلا لو طلب تغيير اللغة.'
  ].join('\n');
}

/** What a finished reply actually sounds like, for the drift indicator. */
export function computeStyleMetrics(text: string, language: string): StyleMetrics {
  const preset = presetFor(language);
  const words = (text.match(WORD) ?? []).length;
  const dialectMarkers = text.match(DIALECT_MARKERS[preset]) ?? [];
  const formalOpeners = FORMAL_OPENERS.filter((opener) => text.toLowerCase().includes(opener.toLowerCase()));
  return {
    words,
    characters: text.length,
    dialectMarkers,
    formalOpeners
  };
}
