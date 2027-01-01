import { dialectStyleFragment } from '../ai/persona-presets';

/**
 * #1040 items 11 & 12:
 * - Item 11: derive a default TTS style hint from the persona's dialect when no explicit
 *   profile style override is configured.
 * - Item 12: when a voice reply exceeds the owner's configured length cap, speak a concise
 *   sentence-bounded summary and send the full reply as companion text.
 *
 * Every scan is linear (FL-086): no backtracking regex runs over customer-facing text.
 */
export const VOICE_SUMMARY_MIN_CHARS = 100;
export const VOICE_SUMMARY_MAX_CHARS = 2_000;
export const DEFAULT_VOICE_SUMMARY_CAP = 450;

export interface LongVoiceSplit {
  spokenSummary: string;
  companionText: string;
  truncated: boolean;
}

const SENTENCE_ENDINGS = new Set(['.', '!', '?', '؟', '؛', '\n']);

export function resolveVoiceStyleHint(personaLanguage: string, explicitStyle?: string): string {
  const override = explicitStyle?.trim();
  if (override) return override;
  return dialectStyleFragment(personaLanguage);
}

function findSummaryCut(text: string, limit: number): number {
  let bestSentenceEnd = -1;
  let lastSpace = -1;
  const upper = Math.min(text.length, limit);
  for (let i = 0; i < upper; i++) {
    const ch = text[i] ?? '';
    if (SENTENCE_ENDINGS.has(ch) && i >= Math.floor(limit * 0.35)) {
      bestSentenceEnd = i + 1;
    } else if (ch === ' ' && i >= Math.floor(limit * 0.5)) {
      lastSpace = i;
    }
  }
  if (bestSentenceEnd > 0) return bestSentenceEnd;
  if (lastSpace > 0) return lastSpace;
  return upper;
}

export function splitLongVoiceReply(text: string, maxChars: number = DEFAULT_VOICE_SUMMARY_CAP): LongVoiceSplit {
  const trimmed = text.trim();
  const limit = Math.max(VOICE_SUMMARY_MIN_CHARS, Math.min(VOICE_SUMMARY_MAX_CHARS, Math.floor(maxChars)));
  if (trimmed.length <= limit) {
    return { spokenSummary: trimmed, companionText: '', truncated: false };
  }
  const cut = findSummaryCut(trimmed, limit);
  const summary = trimmed.slice(0, cut).trim();
  if (!summary || summary.length >= trimmed.length) {
    return { spokenSummary: trimmed, companionText: '', truncated: false };
  }
  return {
    spokenSummary: summary,
    companionText: trimmed,
    truncated: true,
  };
}
