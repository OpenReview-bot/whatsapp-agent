/**
 * #1040: how an automatic reply goes out as a voice note.
 *
 * - Companion text: links, emails, phone numbers and order or booking codes cannot be tapped or
 *   copied from audio and are awkward to hear, so they leave the spoken text and follow the voice
 *   note as one short text bubble.
 * - Mirroring: with the owner's `voiceReplyMode: 'mirror'`, a customer who sent a voice note gets a
 *   voice reply, unless the reply is too long to listen to comfortably.
 *
 * Every scan here is a single pass over whitespace tokens (FL-086): no backtracking regex runs
 * over customer-facing text.
 */
export type VoiceReplyMode = 'when_asked' | 'mirror';

export interface VoiceCompanionSplit {
  /** The text the voice note speaks. */
  spoken: string;
  /** The details that follow the voice note as text, one per line; empty when there are none. */
  companion: string;
}

/** Characters a mirrored voice reply may hold; longer replies stay text (about 40 seconds of speech). */
export const MIRROR_VOICE_MAX_CHARS = 600;
/** A run of at least this many digits reads as a phone number or a code, not a price or a time. */
const MIN_DETAIL_DIGITS = 7;
const TRAILING_PUNCTUATION = new Set(['.', ',', '!', '?', ':', ';', ')', ']', '»', '"', "'", '،', '؟', '؛']);
const LEADING_PUNCTUATION = new Set(['(', '[', '«', '"', "'"]);

function trimPunctuation(token: string): { core: string; lead: string; trail: string } {
  let start = 0;
  let end = token.length;
  while (start < end && LEADING_PUNCTUATION.has(token[start] ?? '')) start++;
  while (end > start && TRAILING_PUNCTUATION.has(token[end - 1] ?? '')) end--;
  return { core: token.slice(start, end), lead: token.slice(0, start), trail: token.slice(end) };
}

function isDigit(char: string): boolean {
  const code = char.charCodeAt(0);
  return (code >= 48 && code <= 57) || (code >= 0x0660 && code <= 0x0669) || (code >= 0x06f0 && code <= 0x06f9);
}

function digitCount(value: string): number {
  let count = 0;
  for (const char of value) if (isDigit(char)) count++;
  return count;
}

function isLink(core: string): boolean {
  const lower = core.toLowerCase();
  return lower.startsWith('http://') || lower.startsWith('https://') || lower.startsWith('www.') || lower.startsWith('wa.me/');
}

function isEmail(core: string): boolean {
  const at = core.indexOf('@');
  return at > 0 && at === core.lastIndexOf('@') && core.indexOf('.', at) > at + 1 && !core.endsWith('.');
}

/** Digits with the separators phone numbers and codes use; letters allowed only with enough digits. */
function isNumericDetailPart(core: string): boolean {
  if (!core) return false;
  for (const char of core) {
    if (isDigit(char) || char === '+' || char === '-' || char === '/' || char === '#') continue;
    return false;
  }
  return digitCount(core) > 0;
}

function isCode(core: string): boolean {
  // An order or booking code such as ORD-2024-118833 or AB12CD34: letters with a long digit run.
  if (core.length > 40 || digitCount(core) < MIN_DETAIL_DIGITS - 1) return false;
  for (const char of core) {
    const isLatin = (char >= 'A' && char <= 'Z') || (char >= 'a' && char <= 'z');
    if (!isLatin && !isDigit(char) && char !== '-' && char !== '_' && char !== '#') return false;
  }
  return true;
}

export function splitVoiceCompanion(text: string): VoiceCompanionSplit {
  const tokens = text.split(/\s+/).filter(Boolean);
  const spoken: string[] = [];
  const details: string[] = [];
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index] ?? '';
    const { core, lead, trail } = trimPunctuation(token);
    if (isLink(core) || isEmail(core)) {
      details.push(core);
      if (trail.trim()) spoken.push(trail);
      index++;
      continue;
    }
    if (isNumericDetailPart(core)) {
      // Phone numbers are often written in groups: "010 1234 5678".
      let end = index;
      let joined = core;
      let lastTrail = trail;
      while (end + 1 < tokens.length) {
        const next = trimPunctuation(tokens[end + 1] ?? '');
        if (next.lead || !isNumericDetailPart(next.core) || lastTrail) break;
        joined = `${joined} ${next.core}`;
        lastTrail = next.trail;
        end++;
      }
      if (digitCount(joined) >= MIN_DETAIL_DIGITS) {
        details.push(joined);
        if (lead.trim()) spoken.push(lead);
        if (lastTrail.trim()) spoken.push(lastTrail);
        index = end + 1;
        continue;
      }
    } else if (isCode(core)) {
      details.push(core);
      if (trail.trim()) spoken.push(trail);
      index++;
      continue;
    }
    spoken.push(token);
    index++;
  }
  return { spoken: tidySpoken(spoken.join(' ')), companion: [...new Set(details)].join('\n') };
}

function isPunctuationOnly(part: string): boolean {
  for (const char of part) if (!TRAILING_PUNCTUATION.has(char)) return false;
  return true;
}

/** Joins stray punctuation left behind by a removed detail back onto the sentence. */
function tidySpoken(value: string): string {
  const parts = value.split(' ').filter(Boolean);
  const out: string[] = [];
  for (const part of parts) {
    if (out.length && isPunctuationOnly(part)) {
      out[out.length - 1] = `${out[out.length - 1]}${part}`;
      continue;
    }
    out.push(part);
  }
  return out.join(' ').trim();
}

export interface VoiceReplyInput {
  /** The model asked for a voice note (the customer asked for one, or a warm voice reply fit). */
  modelChoseVoice: boolean;
  mode: VoiceReplyMode | undefined;
  /** The customer's burst holds at least one voice note. */
  customerSentVoice: boolean;
  isGroup: boolean;
  replyText: string;
  /** The reply carries a share, booking offer or product media that belong in text. */
  hasStructuredPayload: boolean;
}

/** Whether this reply goes out as a voice note, and with what spoken and companion text. */
export function planVoiceReply(input: VoiceReplyInput): (VoiceCompanionSplit & { reason: 'asked' | 'mirror' }) | undefined {
  const mirrored = input.mode === 'mirror' && input.customerSentVoice && !input.isGroup
    && !input.hasStructuredPayload && input.replyText.trim().length <= MIRROR_VOICE_MAX_CHARS;
  if (!input.modelChoseVoice && !mirrored) return undefined;
  const split = splitVoiceCompanion(input.replyText);
  // A reply that is only a link or a number has nothing worth saying aloud: it stays text.
  if (!split.spoken) return undefined;
  return { ...split, reason: input.modelChoseVoice ? 'asked' : 'mirror' };
}

/**
 * How long "recording audio" shows before a voice note goes out: roughly the time a person needs to
 * record it, within a short cap so a long note does not hold the send.
 */
export function recordingIndicatorMs(durationSeconds: number | undefined): number {
  if (durationSeconds === undefined || !Number.isFinite(durationSeconds) || durationSeconds <= 0) return 2_500;
  return Math.round(Math.min(8_000, Math.max(2_500, durationSeconds * 1000 * 0.6)));
}
