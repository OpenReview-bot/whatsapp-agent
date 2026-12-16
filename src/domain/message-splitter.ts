import { logEvent } from '../observability/safe-log';

export interface MessageSplitterOptions {
  minLengthToSplit?: number;
}

const MAX_BUBBLES = 3;
const MERGE_LIMIT = 140;
const BUBBLE_MARKER = '|||';

/** A half-open [start, end) range of the trimmed reply. */
interface Span { start: number; end: number }

/**
 * #328: whitespace and the ||| marker are the only things a split may change.
 * Comparing with this form proves no character was added, dropped or reordered.
 */
export function normalizeForSplitCheck(text: string): string {
  return text.split(BUBBLE_MARKER).join('').replace(/\s+/g, '');
}

/**
 * #328: last line of defence before bubbles reach the send ledger. If the bubbles do not
 * hold exactly the reply's text, the reply goes out as one bubble and the mismatch is logged.
 */
export function enforceSplitInvariant(input: string, bubbles: string[]): string[] {
  if (normalizeForSplitCheck(bubbles.join('')) === normalizeForSplitCheck(input)) return bubbles;
  logEvent('warn', 'splitter_invariant_failed', { chars: input.length, bubbles: bubbles.length });
  const whole = input.trim().split(BUBBLE_MARKER).map((part) => part.trim()).filter(Boolean).join('\n');
  return whole ? [whole] : [];
}

const LIST_LINE = /^\s*(?:[-•*]|\d+[.)])\s/;

const TERMINATOR_CHARS = new Set(['.', '؟', '?', '!', '…']);
const WHITESPACE_CHAR = /\s/;

/**
 * Sentence ends inside one line: `؟ ? !` or a single `.` followed by whitespace.
 * Ellipses (`..`, `...`, `…`) and one-letter abbreviations (`د.`) are not sentence ends.
 * Decimals, times, versions and URLs have no whitespace after the dot, so they never match.
 */
function sentenceEnds(line: string, offset: number): number[] {
  const ends: number[] = [];
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    if (!ch || !TERMINATOR_CHARS.has(ch)) {
      i += 1;
      continue;
    }
    const at = i;
    while (i < line.length) {
      const next = line[i];
      if (!next || !TERMINATOR_CHARS.has(next)) break;
      i += 1;
    }
    const after = line[i];
    if (!after || !WHITESPACE_CHAR.test(after)) continue;
    const run = line.slice(at, i);
    if (run.includes('…') || run.includes('..')) continue;
    if (run === '.' && /(?:^|\s)\S$/u.test(line.slice(0, at))) continue;
    ends.push(offset + i);
  }
  return ends;
}

/** Splits the trimmed reply into ordered spans: list blocks stay whole, other lines split at sentence ends. */
function segmentSpans(text: string): Span[] {
  const spans: Span[] = [];
  let lineStart = 0;
  let listStart = -1;
  let introStart = -1;
  const lines = text.split('\n');
  lines.forEach((line, index) => {
    const start = lineStart;
    const end = start + line.length;
    lineStart = end + 1;
    if (!line.trim()) return;
    if (LIST_LINE.test(line)) {
      if (listStart < 0) listStart = introStart >= 0 ? introStart : start;
      introStart = -1;
      const nextIsList = LIST_LINE.test(lines[index + 1] ?? '');
      if (!nextIsList) {
        spans.push({ start: listStart, end });
        listStart = -1;
      }
      return;
    }
    // A line that introduces a list ("الباقات عندنا:") stays with the list below it.
    if (line.trimEnd().endsWith(':') && LIST_LINE.test(lines[index + 1] ?? '')) {
      introStart = start;
      return;
    }
    let from = start;
    for (const cut of sentenceEnds(line, start)) {
      spans.push({ start: from, end: cut });
      from = cut;
    }
    spans.push({ start: from, end });
  });
  return spans.filter((span) => text.slice(span.start, span.end).trim());
}

/** Merges neighbouring spans up to the bubble size, then caps the count. Merging slices the original text. */
function groupSpans(text: string, spans: Span[]): string[] {
  const groups: Span[] = [];
  for (const span of spans) {
    const last = groups.at(-1);
    const lastLength = last ? text.slice(last.start, last.end).trim().length : 0;
    const spanLength = text.slice(span.start, span.end).trim().length;
    if (last && lastLength + spanLength + 1 <= MERGE_LIMIT) last.end = span.end;
    else groups.push({ ...span });
  }
  if (groups.length > MAX_BUBBLES) {
    const tail = groups.slice(MAX_BUBBLES - 1);
    groups.splice(MAX_BUBBLES - 1, tail.length, { start: tail[0]?.start ?? 0, end: tail.at(-1)?.end ?? text.length });
  }
  return groups.map((group) => text.slice(group.start, group.end).trim()).filter(Boolean);
}

/** Caps a list of parts at three bubbles, keeping line breaks between the parts that are joined. */
function capParts(parts: string[], joiner: string): string[] {
  if (parts.length <= MAX_BUBBLES) return parts;
  return [...parts.slice(0, MAX_BUBBLES - 1), parts.slice(MAX_BUBBLES - 1).join(joiner)];
}

export class MessageSplitter {
  private minLengthToSplit: number;

  constructor(options: MessageSplitterOptions = {}) {
    this.minLengthToSplit = options.minLengthToSplit ?? 75;
  }

  /**
   * Splits a model reply into 1 to 3 conversational bubbles. Boundaries are found as
   * positions and the bubbles are slices of the reply, so only whitespace at a boundary
   * (and the ||| marker) can change.
   */
  split(text: string): string[] {
    return enforceSplitInvariant(text, this.splitParts(text));
  }

  private splitParts(text: string): string[] {
    const trimmed = text.trim();
    if (!trimmed) return [];

    if (trimmed.includes(BUBBLE_MARKER)) {
      const parts = trimmed.split(BUBBLE_MARKER).map((part) => part.trim()).filter(Boolean);
      if (parts.length > 0) return capParts(parts, '\n');
    }

    if (trimmed.length < this.minLengthToSplit) return [trimmed];

    const paragraphs = trimmed.split(/\n\s*\n/).map((part) => part.trim()).filter(Boolean);
    if (paragraphs.length > 1) return capParts(paragraphs, '\n\n');

    return groupSpans(trimmed, segmentSpans(trimmed));
  }
}
