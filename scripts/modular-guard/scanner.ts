import { FILE_MAX_LINES, FILE_TARGET_LINES, FUNCTION_TARGET_LINES, exemptionReason, isTypeOnlyFile } from '../file-size-policy';

export { FILE_MAX_LINES, FILE_TARGET_LINES, FUNCTION_TARGET_LINES, isTypeOnlyFile };

export const GUARDED_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.py']);

export const IGNORED_DIR_SEGMENTS = new Set([
  'node_modules',
  '.venv',
  'venv',
  'dist',
  'buck-out',
  '.git',
  '.agents',
  '.claude',
  '.fable',
  '.worktrees',
  'data',
  'replica',
  'reports',
  'whale',
  'coverage',
  'release-evidence',
]);

export const MAX_SEMICOLONS_PER_LINE = 4;
export const MIN_CRAMMED_LINE_LEN = 180;
export const MAX_AVG_LINE_LEN = 160;
export const MIN_LINES_FOR_AVG_CHECK = 150;

const GENERATED_MARKER = /@generated\b|auto-generated|do not edit/i;
const CONTRACT_COMMENT_RE = /(?:SPDX-License-Identifier|Copyright|\b(?:SAFETY|INVARIANT)\s*:)/i;
const REGEX_PREV_KEYWORDS = new Set(['return', 'case', 'throw', 'typeof', 'in', 'of', 'void', 'delete', 'new', 'yield', 'await', 'else', 'do']);

export interface CrammedLineInfo {
  readonly line: number;
  readonly length: number;
  readonly semicolons: number;
}

export interface SourceMetrics {
  readonly codeLines: number;
  readonly nonContractCommentLines: number;
  readonly totalCodeChars: number;
  readonly crammedLine?: CrammedLineInfo;
}

export function normalizePosixPath(rawPath: string): string {
  return rawPath.replace(/\\/g, '/').replace(/^\.\//, '');
}

export function getExtension(relPath: string): string {
  const base = normalizePosixPath(relPath).split('/').pop() ?? '';
  const dot = base.lastIndexOf('.');
  return dot <= 0 ? '' : base.slice(dot).toLowerCase();
}

export function isGuardedSourcePath(relPosixPath: string): boolean {
  const posix = normalizePosixPath(relPosixPath);
  if (!GUARDED_EXTENSIONS.has(getExtension(posix))) return false;
  const segments = posix.split('/').filter(Boolean);
  for (let i = 0; i < segments.length - 1; i += 1) {
    const seg = segments[i];
    if (seg !== undefined && IGNORED_DIR_SEGMENTS.has(seg)) return false;
  }
  return true;
}

export function hasGeneratedMarker(text: string): boolean {
  return GENERATED_MARKER.test(text.split('\n', 5).join('\n'));
}

export function getExemptionReason(relPosixPath: string, text: string): string | undefined {
  const posix = normalizePosixPath(relPosixPath);
  if (getExtension(posix) === '.py') {
    const base = posix.split('/').pop() ?? '';
    if (/(^|\/)(tests?|__tests__)\//.test(posix) || (base.startsWith('test_') && base.endsWith('.py')) || base.endsWith('_test.py')) {
      return 'test';
    }
    if (/(^|\/)migrations\//.test(posix)) return 'migration';
    if (hasGeneratedMarker(text)) return 'generated';
    return undefined;
  }
  return exemptionReason(posix, text);
}

function isIdentChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 36;
}

function canStartRegex(prevChar: string, prevWord: string): boolean {
  if (!prevChar || '([{,=;:!&|?+-*~^%<>\n'.includes(prevChar)) return true;
  return REGEX_PREV_KEYWORDS.has(prevWord);
}

function scanRegexLiteral(text: string, start: number): number {
  let i = start + 1;
  let inClass = false;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\n' || ch === '\r') return -1;
    if (ch === '\\') { i += 2; continue; }
    if (ch === '[') inClass = true;
    else if (ch === ']') inClass = false;
    else if (ch === '/' && !inClass) {
      let end = i + 1;
      while (end < text.length && /[a-zA-Z]/.test(text[end] ?? '')) end += 1;
      return end;
    }
    i += 1;
  }
  return -1;
}

interface JsScanState {
  readonly text: string;
  readonly strip: boolean;
  readonly out: string[];
  readonly templateBraceStack: number[];
  i: number;
  inBlockComment: boolean;
  inJsDoc: boolean;
  inLineComment: boolean;
  inContractLineComment: boolean;
  inQuote: "'" | '"' | null;
  lineHasCode: boolean;
  lineHasNonContractComment: boolean;
  lineNum: number;
  lineStart: number;
  lineSemicolons: number;
  lineNonWs: number;
  codeLines: number;
  nonContractCommentLines: number;
  totalCodeChars: number;
  prevChar: string;
  prevWord: string;
  currentWord: string;
  crammedLine?: CrammedLineInfo;
}

function createJsState(text: string, strip: boolean): JsScanState {
  return {
    text, strip, out: [], templateBraceStack: [],
    i: 0, inBlockComment: false, inJsDoc: false, inLineComment: false,
    inContractLineComment: false, inQuote: null, lineHasCode: false,
    lineHasNonContractComment: false, lineNum: 1, lineStart: 0,
    lineSemicolons: 0, lineNonWs: 0, codeLines: 0, nonContractCommentLines: 0,
    totalCodeChars: 0, prevChar: '', prevWord: '', currentWord: '',
  };
}

function emitChar(st: JsScanState, ch: string, blanked: boolean): void {
  if (st.strip) st.out.push(ch === '\n' ? '\n' : blanked ? ' ' : ch);
}

function finishJsLine(st: JsScanState, endIdx: number): void {
  if (st.lineHasCode) {
    st.codeLines += 1;
    st.totalCodeChars += st.lineNonWs;
    if (!st.crammedLine && st.lineSemicolons >= MAX_SEMICOLONS_PER_LINE) {
      const rawTrimmed = st.text.slice(st.lineStart, endIdx).trim();
      if (rawTrimmed.length > MIN_CRAMMED_LINE_LEN && !/^for\s*\(/.test(rawTrimmed)) {
        st.crammedLine = { line: st.lineNum, length: rawTrimmed.length, semicolons: st.lineSemicolons };
      }
    }
  } else if (st.lineHasNonContractComment) {
    st.nonContractCommentLines += 1;
  }
  st.lineHasCode = false;
  st.lineHasNonContractComment = false;
  st.lineSemicolons = 0;
  st.lineNonWs = 0;
  st.lineNum += 1;
  st.lineStart = endIdx + 1;
}

export function isNonContractCommentText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed === '*' || trimmed === '*/') return false;
  return !CONTRACT_COMMENT_RE.test(trimmed);
}

function flushWord(st: JsScanState): void {
  if (st.currentWord) { st.prevWord = st.currentWord; st.currentWord = ''; }
}

function stepJsCommentOrString(st: JsScanState, ch: string, next: string): boolean {
  if (st.inLineComment) {
    emitChar(st, ch, true);
    if (ch === '\n') {
      if (!st.inContractLineComment && isNonContractCommentText(st.text.slice(st.lineStart, st.i))) {
        st.lineHasNonContractComment = true;
      }
      st.inLineComment = false;
      st.inContractLineComment = false;
      finishJsLine(st, st.i);
    }
    st.i += 1;
    return true;
  }
  if (st.inBlockComment) {
    if (ch === '\n') {
      if (!st.inJsDoc && isNonContractCommentText(st.text.slice(st.lineStart, st.i))) {
        st.lineHasNonContractComment = true;
      }
      emitChar(st, ch, true);
      finishJsLine(st, st.i);
    } else if (ch === '*' && next === '/') {
      if (!st.inJsDoc && isNonContractCommentText(st.text.slice(st.lineStart, st.i))) {
        st.lineHasNonContractComment = true;
      }
      emitChar(st, '*', true);
      emitChar(st, '/', true);
      st.inBlockComment = false;
      st.inJsDoc = false;
      st.i += 2;
      return true;
    } else {
      emitChar(st, ch, true);
    }
    st.i += 1;
    return true;
  }
  if (st.inQuote !== null) {
    st.lineHasCode = true;
    if (ch === '\\') { emitChar(st, ch, true); emitChar(st, next, true); st.lineNonWs += 2; st.i += 2; return true; }
    if (ch === '\n') { emitChar(st, ch, true); st.inQuote = null; finishJsLine(st, st.i); st.i += 1; return true; }
    if (ch !== ' ' && ch !== '\t' && ch !== '\r') st.lineNonWs += 1;
    if (ch === st.inQuote) { emitChar(st, ch, false); st.inQuote = null; st.prevChar = '"'; st.prevWord = ''; }
    else emitChar(st, ch, true);
    st.i += 1;
    return true;
  }
  const stackLen = st.templateBraceStack.length;
  if (stackLen > 0 && (st.templateBraceStack[stackLen - 1] ?? 0) === 0) {
    st.lineHasCode = true;
    if (ch === '\\') { emitChar(st, ch, true); emitChar(st, next, true); st.lineNonWs += 2; st.i += 2; return true; }
    if (ch === '\n') { emitChar(st, ch, true); finishJsLine(st, st.i); st.i += 1; return true; }
    if (ch !== ' ' && ch !== '\t' && ch !== '\r') st.lineNonWs += 1;
    if (ch === '`') { emitChar(st, ch, false); st.templateBraceStack.pop(); st.prevChar = '`'; st.prevWord = ''; st.i += 1; return true; }
    if (ch === '$' && next === '{') {
      emitChar(st, '$', false); emitChar(st, '{', false);
      st.templateBraceStack[stackLen - 1] = 1;
      st.prevChar = '{'; st.prevWord = ''; st.i += 2;
      return true;
    }
    emitChar(st, ch, true);
    st.i += 1;
    return true;
  }
  return false;
}

function stepJsCode(st: JsScanState, ch: string, next: string): void {
  if (ch === '\n') { flushWord(st); emitChar(st, ch, false); finishJsLine(st, st.i); st.i += 1; return; }
  if (ch === ' ' || ch === '\t' || ch === '\r') { flushWord(st); emitChar(st, ch, false); st.i += 1; return; }
  if (ch === '/' && next === '/') {
    flushWord(st);
    const isTriple = st.text[st.i + 2] === '/';
    st.inLineComment = true;
    st.inContractLineComment = isTriple;
    emitChar(st, '/', true); emitChar(st, '/', true);
    st.i += 2;
    return;
  }
  if (ch === '/' && next === '*') {
    flushWord(st);
    st.inBlockComment = true;
    st.inJsDoc = st.text[st.i + 2] === '*';
    emitChar(st, '/', true); emitChar(st, '*', true);
    st.i += 2;
    return;
  }
  if (ch === '/' && canStartRegex(st.prevChar, st.currentWord || st.prevWord)) {
    const regexEnd = scanRegexLiteral(st.text, st.i);
    if (regexEnd !== -1) {
      st.lineHasCode = true;
      st.lineNonWs += regexEnd - st.i;
      if (st.strip) for (let k = st.i; k < regexEnd; k += 1) emitChar(st, st.text[k] ?? ' ', k > st.i && k < regexEnd - 1);
      st.prevChar = '/'; st.prevWord = ''; st.currentWord = ''; st.i = regexEnd;
      return;
    }
  }
  st.lineHasCode = true;
  st.lineNonWs += 1;
  emitChar(st, ch, false);
  if (ch === "'" || ch === '"') { flushWord(st); st.inQuote = ch; st.i += 1; return; }
  if (ch === '`') { flushWord(st); st.templateBraceStack.push(0); st.i += 1; return; }
  const len = st.templateBraceStack.length;
  if (len > 0) {
    const top = st.templateBraceStack[len - 1] ?? 0;
    if (ch === '{' && top > 0) st.templateBraceStack[len - 1] = top + 1;
    else if (ch === '}' && top > 0) st.templateBraceStack[len - 1] = top - 1;
  }
  if (ch === ';') st.lineSemicolons += 1;
  if (isIdentChar(ch)) st.currentWord += ch;
  else { if (st.currentWord) { st.prevWord = st.currentWord; st.currentWord = ''; } else st.prevWord = ''; }
  st.prevChar = ch;
  st.i += 1;
}

function runJsScan(text: string, strip: boolean): { metrics: SourceMetrics; stripped: string } {
  const st = createJsState(text, strip);
  while (st.i < text.length) {
    const ch = text[st.i] ?? '';
    const next = text[st.i + 1] ?? '';
    if (!stepJsCommentOrString(st, ch, next)) stepJsCode(st, ch, next);
  }
  if (st.inLineComment && !st.inContractLineComment && isNonContractCommentText(text.slice(st.lineStart))) {
    st.lineHasNonContractComment = true;
  }
  finishJsLine(st, text.length);
  return {
    metrics: {
      codeLines: st.codeLines,
      nonContractCommentLines: st.nonContractCommentLines,
      totalCodeChars: st.totalCodeChars,
      crammedLine: st.crammedLine,
    },
    stripped: strip ? st.out.join('') : '',
  };
}

export function scanJsMetrics(text: string): SourceMetrics {
  return runJsScan(text, false).metrics;
}

export function stripJsForRuleScan(text: string): string {
  return runJsScan(text, true).stripped;
}
