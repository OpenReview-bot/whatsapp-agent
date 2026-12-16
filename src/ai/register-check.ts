/**
 * #335: a deterministic register check on a reply before it is split and sent. The prompt already asks
 * the model to avoid assistant-style formatting and phrasing; nothing checked it afterwards. This reads
 * the finished text and reports what a person would notice, and applies only the edits that cannot
 * change a fact.
 *
 * Nothing here judges tone with a model, and no edit is allowed to touch a number, a currency word or a
 * link: those carry the commercial content that #320 verifies, so the check never rewrites them.
 */
import type { RegisterFinding } from '../domain/types';

export type { RegisterFinding, RegisterFindingKind } from '../domain/types';

export interface RegisterCheckInput {
  reply: string;
  /** The customer's last message in the burst, for the "did they ask for a list" test. */
  customerText: string;
  /** True when the agent has already written in this chat, so a fresh greeting would be odd. */
  agentWroteInChat: boolean;
}

export interface RegisterCheckResult {
  findings: RegisterFinding[];
  /** The reply after the safe edits. Equal to the input when nothing could be fixed safely. */
  edited: string;
}

/** Openers and closers that read as a script rather than a person. Per dialect, plus English. */
const STOCK_PHRASES: ReadonlyArray<[string, RegExp]> = [
  ['بالتأكيد', /^\s*بالتأكيد[!،.]?\s*/u],
  ['يسعدني مساعدتك', /^\s*يسعدني\s+(?:أن\s+)?مساعدتك[!،.]?\s*/u],
  ['أتفهم مشاعرك تماماً', /^\s*أتفهم\s+مشاعرك\s+تماماً[!،.]?\s*/u],
  ['كيف يمكنني مساعدتك', /كيف\s+يمكنني\s+مساعدتك\s+اليوم[?؟]?/u],
  ['لا تتردد في التواصل', /لا\s+تتردد\s+في\s+(?:التواصل|مراسلتي)[.!]?/u],
  ['أنا هنا لمساعدتك', /أنا\s+هنا\s+لمساعدتك[.!]?/u],
  ['I hope this helps', /I\s+hope\s+this\s+helps[.!]?/iu],
  ['Let me know if you need anything else', /let\s+me\s+know\s+if\s+you\s+need\s+anything\s+else[.!]?/iu],
  ['Great question', /^\s*great\s+question[!,.]?\s*/iu],
];

const GREETING = /^\s*(?:أهلاً|أهلا|مرحباً|مرحبا|هلا|السلام\s+عليكم|hello|hi|hey)(?![\p{L}])/iu;
const LIST_LINE = /^\s*(?:[•\-*]|\d{1,2}[.)])\s+\S/u;
const LIST_REQUEST = /(?:الأسعار|اسعار|السعر|الخطوات|خطوات|ابعتلي\s+القائمة|القائمة|كل\s+الخيارات|الخيارات|قارن|مقارنة|list|lists|steps|prices?|options?|compare)/iu;
/** A segment holding any of these carries a fact, so no safe edit may touch it. */
const FACT_BEARING = /[\d٠-٩]|\b(?:EGP|SAR|AED|USD|EUR|GBP|جنيه|ريال|درهم|دولار|يورو)\b|https?:\/\/|www\./iu;
const ARABIC = /[\u0600-\u06FF]/u;

function isFactBearing(segment: string): boolean {
  return FACT_BEARING.test(segment);
}

/**
 * The title of a line that is nothing but a bold title, or undefined. Written as plain string work on
 * purpose: a reply is untrusted text, and a regex with nested quantifiers can be made to backtrack on it.
 */
function headingText(line: string): string | undefined {
  let text = line.trim();
  if (text.endsWith(':')) text = text.slice(0, -1).trimEnd();
  if (text.length < 5 || !text.startsWith('**') || !text.endsWith('**')) return undefined;
  const inner = text.slice(2, -2);
  if (!inner || inner.includes('*')) return undefined;
  const title = inner.trim();
  return title ? title : undefined;
}

/** A line is only a heading when it is nothing but a bold title, and holds no fact. */
function headingLines(reply: string): string[] {
  return reply.split('\n').filter((line) => headingText(line) !== undefined && !isFactBearing(line));
}

function listLines(reply: string): string[] {
  return reply.split('\n').filter((line) => LIST_LINE.test(line));
}

/** The reply with headings unwrapped, so the text reads as a line rather than a title. */
function dropHeadings(reply: string): string {
  return reply
    .split('\n')
    .map((line) => {
      const title = headingText(line);
      if (title === undefined || isFactBearing(line)) return line;
      return `${title}:`;
    })
    .join('\n');
}

/**
 * One line with an em dash or a semicolon replaced by a comma, keeping every other character in place.
 * A semicolon only counts when whitespace follows it, as before; the scan never backtracks.
 */
function softenPunctuationInLine(line: string): string {
  const out: string[] = [];
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index] ?? '';
    const semicolonWithSpace = char === ';' && /\s/u.test(line[index + 1] ?? '');
    if (char !== '—' && char !== '؛' && !semicolonWithSpace) {
      out.push(char);
      continue;
    }
    while (out.length > 0 && (out.at(-1) === ' ' || out.at(-1) === '\t')) out.pop();
    out.push('،');
    while (index + 1 < line.length && (line[index + 1] === ' ' || line[index + 1] === '\t')) index += 1;
    if (index + 1 < line.length) out.push(' ');
  }
  return out.join('');
}

/** An em dash or a semicolon in an Arabic reply reads like a translated document, not a message. */
function softenPunctuation(reply: string): string {
  if (!ARABIC.test(reply)) return reply;
  // The replacement swaps the punctuation and its spacing for a comma; every other character,
  // including a number or a link, is left exactly where it was. The scan is linear on purpose.
  return reply
    .split('\n')
    .map((line) => softenPunctuationInLine(line))
    .join('\n');
}

/** Drops a leading stock opener sentence, never one that carries a number or a link. */
function dropLeadingStockOpener(reply: string): string {
  for (const [, pattern] of STOCK_PHRASES) {
    const match = pattern.exec(reply);
    if (!match || match.index !== 0) continue;
    const rest = reply.slice(match[0].length);
    if (!rest.trim() || isFactBearing(match[0])) return reply;
    return rest.trimStart();
  }
  return reply;
}

/** Drops a trailing "let me know" closer, keeping everything before it. */
function dropTrailingCloser(reply: string): string {
  const closers = STOCK_PHRASES.filter(([label]) => label === 'لا تتردد في التواصل' || label === 'I hope this helps' || label === 'Let me know if you need anything else');
  for (const [, pattern] of closers) {
    const global = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : pattern.flags + 'g');
    for (const match of reply.matchAll(global)) {
      const before = reply.slice(0, match.index).trimEnd();
      if (!before || isFactBearing(match[0])) continue;
      return before;
    }
  }
  return reply;
}

/**
 * The findings and the safely edited text. `edited` is the reply with the safe edits applied; a finding
 * that needs a rewrite (a list nobody asked for, a re-greeting) is reported but never edited here.
 */
export function checkRegister(input: RegisterCheckInput): RegisterCheckResult {
  const reply = input.reply ?? '';
  if (!reply.trim()) return { findings: [], edited: reply };
  const findings: RegisterFinding[] = [];

  const lists = listLines(reply);
  if (lists.length >= 2 && !LIST_REQUEST.test(input.customerText ?? '')) {
    findings.push({ kind: 'unrequested_list', detail: `${lists.length} list lines` });
  }
  const headings = headingLines(reply);
  if (headings.length > 0) findings.push({ kind: 'heading', detail: headings[0]?.trim() ?? '' });

  if (ARABIC.test(reply) && (/—/u.test(reply) || /[؛;]/u.test(reply))) {
    findings.push({ kind: 'punctuation', detail: '— or ; in an Arabic reply' });
  }

  for (const [label, pattern] of STOCK_PHRASES) {
    if (pattern.test(reply)) {
      findings.push({ kind: 'stock_phrase', detail: label });
      break;
    }
  }

  if (input.agentWroteInChat && GREETING.test(reply)) {
    findings.push({ kind: 'regreeting', detail: 'greeting after the agent already wrote' });
  }

  let edited = dropLeadingStockOpener(reply);
  edited = dropTrailingCloser(edited);
  edited = dropHeadings(edited);
  edited = softenPunctuation(edited);
  return { findings, edited: edited.trim() ? edited : reply };
}
