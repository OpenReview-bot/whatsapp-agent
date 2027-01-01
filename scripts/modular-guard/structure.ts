import { MAX_SEMICOLONS_PER_LINE, MIN_CRAMMED_LINE_LEN, isNonContractCommentText } from './scanner';
import type { CrammedLineInfo, SourceMetrics } from './scanner';

const JS_DECL_RE = /^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:async\s+)?(function\*?|abstract\s+class|class|const|let)\s+([A-Za-z_$][A-Za-z0-9_$]*)/;
const PY_DECL_RE = /^(?:async\s+)?(def|class)\s+([A-Za-z_][A-Za-z0-9_]*)/;
const JS_FN_DECL_RE = /(?:export\s+(?:default\s+)?)?(?:async\s+)?function\*?\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/;
const JS_ARROW_DECL_RE = /^(?:export\s+)?(?:const|let)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][A-Za-z0-9_$]*)\s*(?::[^=]+)?=>\s*\{/;
const JS_METHOD_DECL_RE = /^\s*(?:(?:public|private|protected|static|readonly|override|async)\s+)*([A-Za-z_$][A-Za-z0-9_$]*)\s*\([^;]*\)\s*(?::[^{;]+)?\{/;
const CONTROL_KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'with', 'do', 'else', 'function', 'return']);

export interface SplitHint {
  readonly name: string;
  readonly startLine: number;
  readonly lines: number;
}

export interface FunctionSpan {
  readonly name: string;
  readonly startLine: number;
  readonly codeLines: number;
}

function countSemicolonsOutsideStrings(line: string, commentPrefix: string): number {
  let quote: "'" | '"' | null = null;
  let count = 0;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i] ?? '';
    if (quote !== null) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === commentPrefix) break;
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === ';') count += 1;
  }
  return count;
}

export function scanPythonMetrics(text: string): SourceMetrics {
  const lines = text.split('\n');
  let codeLines = 0;
  let nonContractCommentLines = 0;
  let totalCodeChars = 0;
  let docQuote: '"""' | "'''" | null = null;
  let crammedLine: CrammedLineInfo | undefined;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const trimmed = (lines[idx] ?? '').trim();
    if (!trimmed) continue;
    if (docQuote !== null) {
      if (trimmed.includes(docQuote)) docQuote = null;
      continue;
    }
    if (trimmed.startsWith('#')) {
      if (isNonContractCommentText(trimmed.slice(1))) nonContractCommentLines += 1;
      continue;
    }
    if (trimmed.startsWith('"""') || trimmed.startsWith("'''")) {
      const q = trimmed.startsWith('"""') ? '"""' : "'''";
      const rest = trimmed.slice(3);
      const closeIdx = rest.indexOf(q);
      if (closeIdx === -1) { docQuote = q; continue; }
      const after = rest.slice(closeIdx + 3).trim();
      if (!after || after.startsWith('#')) continue;
    }
    codeLines += 1;
    totalCodeChars += trimmed.replace(/\s+/g, '').length;
    if (!crammedLine && trimmed.length > MIN_CRAMMED_LINE_LEN) {
      const semicolons = countSemicolonsOutsideStrings(trimmed, '#');
      if (semicolons >= MAX_SEMICOLONS_PER_LINE) {
        crammedLine = { line: idx + 1, length: trimmed.length, semicolons };
      }
    }
  }
  return { codeLines, nonContractCommentLines, totalCodeChars, crammedLine };
}

export function stripPythonForRuleScan(text: string): string {
  return text.split('\n').map((line) => {
    let quote: "'" | '"' | null = null;
    let out = '';
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i] ?? '';
      if (quote !== null) {
        if (ch === '\\') { out += '  '; i += 1; continue; }
        if (ch === quote) { out += ch; quote = null; } else out += ' ';
        continue;
      }
      if (ch === '#') return out + ' '.repeat(line.length - i);
      if (ch === "'" || ch === '"') { quote = ch; out += ch; continue; }
      out += ch;
    }
    return out;
  }).join('\n');
}

export function extractModularSplitHints(text: string, ext: string): SplitHint[] {
  const lines = text.split('\n');
  const matcher = ext === '.py' ? PY_DECL_RE : JS_DECL_RE;
  const decls: Array<{ name: string; startLine: number }> = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    if (!line || line.startsWith(' ') || line.startsWith('\t')) continue;
    const match = matcher.exec(line);
    if (match?.[2]) decls.push({ name: match[2], startLine: i + 1 });
  }
  return decls.map((cur, idx) => ({
    name: cur.name,
    startLine: cur.startLine,
    lines: Math.max(1, (decls[idx + 1]?.startLine ?? lines.length + 1) - cur.startLine),
  })).toSorted((a, b) => b.lines - a.lines).slice(0, 5);
}

function extractPythonFunctionSpans(text: string): FunctionSpan[] {
  const lines = text.split('\n');
  const spans: FunctionSpan[] = [];
  const stack: Array<{ name: string; startLine: number; indent: number; codeLines: number }> = [];
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i] ?? '';
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = raw.length - raw.trimStart().length;
    while (stack.length > 0 && indent <= (stack[stack.length - 1]?.indent ?? 0)) {
      const done = stack.pop();
      if (done) spans.push({ name: done.name, startLine: done.startLine, codeLines: done.codeLines });
    }
    for (const active of stack) active.codeLines += 1;
    const match = /^(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(trimmed);
    if (match?.[1]) stack.push({ name: match[1], startLine: i + 1, indent, codeLines: 1 });
  }
  while (stack.length > 0) {
    const done = stack.pop();
    if (done) spans.push({ name: done.name, startLine: done.startLine, codeLines: done.codeLines });
  }
  return spans;
}

function detectJsFunctionName(line: string): string | undefined {
  const fnMatch = JS_FN_DECL_RE.exec(line);
  if (fnMatch?.[1] && !line.trimStart().startsWith('(')) return fnMatch[1];
  const arrowMatch = JS_ARROW_DECL_RE.exec(line);
  if (arrowMatch?.[1]) return arrowMatch[1];
  const methodMatch = JS_METHOD_DECL_RE.exec(line);
  if (methodMatch?.[1] && !CONTROL_KEYWORDS.has(methodMatch[1])) return methodMatch[1];
  return undefined;
}

export function extractFunctionSpans(text: string, ext: string, strippedJs?: string): FunctionSpan[] {
  if (ext === '.py') return extractPythonFunctionSpans(text);
  const strippedLines = (strippedJs ?? text).split('\n');
  const spans: FunctionSpan[] = [];
  const active: Array<{ name: string; startLine: number; openDepth: number; codeLines: number }> = [];
  let braceDepth = 0;

  for (let i = 0; i < strippedLines.length; i += 1) {
    const line = strippedLines[i] ?? '';
    const hasCode = line.trim().length > 0;
    const openDepth = braceDepth;
    let delta = 0;
    for (let k = 0; k < line.length; k += 1) {
      if (line[k] === '{') delta += 1;
      else if (line[k] === '}') delta -= 1;
    }
    const candidateName = hasCode && delta > 0 ? detectJsFunctionName(line) : undefined;
    if (candidateName) active.push({ name: candidateName, startLine: i + 1, openDepth, codeLines: 0 });
    if (hasCode) for (const fn of active) fn.codeLines += 1;
    braceDepth = Math.max(0, braceDepth + delta);
    while (active.length > 0 && braceDepth <= (active[active.length - 1]?.openDepth ?? 0)) {
      const done = active.pop();
      if (done) spans.push({ name: done.name, startLine: done.startLine, codeLines: done.codeLines });
    }
  }
  return spans;
}
