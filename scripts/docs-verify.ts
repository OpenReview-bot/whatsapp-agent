import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { collectStatusFacts, type StatusFacts } from './status-facts';
import { TOOL_TIERS } from '../src/mcp/trifecta-guard';

// #227 (decision 5A): the decision-free documentation harness. It verifies the
// markdown surface a candidate publish would ship — README + docs/ + the
// changelog site — for internal link/anchor integrity, status-facts freshness
// against scripts/status-facts.ts, and numeric claims that either disagree
// with the facts or lack evidence (AC-32). The docs-platform choice and the
// candidate publish itself stay with the maintainer; this gate only proves the
// current tree is internally consistent.

export type DocsIssueKind =
  | 'broken-link'
  | 'broken-anchor'
  | 'missing-status-block'
  | 'stale-status-facts'
  | 'numeric-claim'
  | 'unevidenced-claim';

export interface DocsIssue {
  file: string;
  line: number;
  kind: DocsIssueKind;
  message: string;
}

export interface DocsVerifyReport {
  ok: boolean;
  issues: DocsIssue[];
  filesChecked: number;
}

export interface DocsVerifyOptions {
  facts?: StatusFacts;
  tierCounts?: Record<'read' | 'exfil' | 'mutate', number>;
}

export interface StatusFactsBlock {
  testFiles: { backend: number; ui: number };
  mcpTools: { standaloneManaged: number; fullProfile: number; readOnlyNoChannel: number; scopedReader: number };
  httpMcpEndpointRegistered: boolean;
}

const STATUS_DOC = 'docs/IMPLEMENTATION_STATUS.md';
const BLOCK_START = '<!-- status-facts:start';
const BLOCK_END = '<!-- status-facts:end -->';
const STATUS_HEADER = /^# Implementation status at main [0-9a-f]{7,40} \(refreshed \d{4}-\d{2}-\d{2}\)$/m;
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const LINE_ANCHOR = /^L\d+(?:-L\d+)?$/;

// --- slug / anchors -------------------------------------------------------

export function slugifyHeading(text: string): string {
  let plain = text.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');
  // Strip HTML tags to a fixpoint: a single pass can reassemble a tag from
  // nested fragments (<<script>script>), so repeat until stable.
  let previous: string;
  do {
    previous = plain;
    plain = plain.replace(/<[^>]*>/g, '');
  } while (plain !== previous);
  plain = plain.toLowerCase();
  let slug = '';
  for (const char of plain) {
    if (char === ' ') slug += '-';
    else if (/[\p{L}\p{N}_-]/u.test(char)) slug += char;
  }
  return slug;
}

/** An open fenced code block: its marker character and run length. */
interface Fence { char: string; length: number }

/**
 * Advances the fence state by one line (CommonMark): a fence opens on 3+ backticks or tildes, and
 * closes only on the same character, a run at least as long as the opener, and nothing but
 * whitespace after it. So a ``` line inside a ```` block is content, not a closer.
 */
function stepFence(line: string, fence: Fence | null): { fence: Fence | null; isFenceLine: boolean } {
  if (fence === null) {
    const run = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    return run ? { fence: { char: run.charAt(0), length: run.length }, isFenceLine: true } : { fence: null, isFenceLine: false };
  }
  const closer = /^\s{0,3}(`{3,}|~{3,})\s*$/.exec(line)?.[1];
  if (closer && closer.charAt(0) === fence.char && closer.length >= fence.length) return { fence: null, isFenceLine: true };
  return { fence, isFenceLine: false };
}

export function collectAnchors(markdown: string): Set<string> {
  const anchors = new Set<string>();
  const seen = new Map<string, number>();
  let fence: Fence | null = null;
  for (const line of markdown.split('\n')) {
    const step = stepFence(line, fence);
    if (step.isFenceLine) {
      fence = step.fence;
      continue;
    }
    if (fence !== null) continue;
    const heading = /^#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    const headingText = heading?.[1];
    if (headingText !== undefined) {
      const base = slugifyHeading(headingText);
      const count = seen.get(base) ?? 0;
      seen.set(base, count + 1);
      anchors.add(count === 0 ? base : `${base}-${count}`);
    }
    for (const match of line.matchAll(/\b(?:id|name)\s*=\s*"([^"]+)"/g)) {
      const id = match[1];
      if (id !== undefined) anchors.add(id);
    }
    for (const match of line.matchAll(/\b(?:id|name)\s*=\s*'([^']+)'/g)) {
      const id = match[1];
      if (id !== undefined) anchors.add(id);
    }
  }
  return anchors;
}

// --- link extraction ------------------------------------------------------

export interface MarkdownLink {
  target: string;
  line: number;
}

function maskCodeSpans(line: string): string {
  let result = '';
  let index = 0;
  while (index < line.length) {
    const open = line.indexOf('`', index);
    if (open === -1) {
      result += line.slice(index);
      break;
    }
    let run = 0;
    while (line.charAt(open + run) === '`') run += 1;
    let close = -1;
    let scan = open + run;
    while (scan < line.length) {
      const next = line.indexOf('`', scan);
      if (next === -1) break;
      let closeRun = 0;
      while (line.charAt(next + closeRun) === '`') closeRun += 1;
      if (closeRun === run) {
        close = next;
        break;
      }
      scan = next + closeRun;
    }
    if (close === -1) {
      result += line.slice(index);
      break;
    }
    result += line.slice(index, open) + ' '.repeat(close + run - open);
    index = close + run;
  }
  return result;
}

const DEFINITION = /^\s{0,3}\[([^\]]+)\]:\s*(<[^>]*>|\S+)/;

function normalizeLabel(label: string): string {
  return label.trim().toLowerCase().replace(/\s+/g, ' ');
}

interface ParsedMarkdown {
  links: MarkdownLink[];
  definitions: Set<string>;
  referenceUsages: { label: string; line: number }[];
  proseLines: { text: string; line: number }[];
}

function parseMarkdown(markdown: string): ParsedMarkdown {
  const links: MarkdownLink[] = [];
  const definitions = new Set<string>();
  const referenceUsages: { label: string; line: number }[] = [];
  const proseLines: { text: string; line: number }[] = [];
  let fence: Fence | null = null;
  const lines = markdown.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index];
    if (raw === undefined) continue;
    const lineNumber = index + 1;
    const step = stepFence(raw, fence);
    if (step.isFenceLine) {
      fence = step.fence;
      continue;
    }
    if (fence !== null) continue;
    const masked = maskCodeSpans(raw);
    proseLines.push({ text: masked, line: lineNumber });

    const definition = DEFINITION.exec(masked);
    const defLabel = definition?.[1];
    const defTarget = definition?.[2];
    if (defLabel !== undefined && defTarget !== undefined && !defLabel.startsWith('^')) {
      definitions.add(normalizeLabel(defLabel));
      const target = defTarget.startsWith('<') ? defTarget.slice(1, -1) : defTarget;
      links.push({ target, line: lineNumber });
      continue;
    }

    let cursor = 0;
    for (;;) {
      const open = masked.indexOf('](', cursor);
      if (open === -1) break;
      const bracket = masked.lastIndexOf('[', open);
      if (bracket === -1) {
        cursor = open + 2;
        continue;
      }
      const start = open + 2;
      let target: string;
      if (masked[start] === '<') {
        const end = masked.indexOf('>', start);
        if (end === -1) break;
        target = masked.slice(start + 1, end);
        cursor = end + 1;
      } else {
        let end = start;
        while (end < masked.length && masked[end] !== ')' && masked[end] !== ' ' && masked[end] !== '\t') end += 1;
        target = masked.slice(start, end);
        cursor = end;
      }
      if (target !== '') links.push({ target, line: lineNumber });
    }

    cursor = 0;
    for (;;) {
      const joint = masked.indexOf('][', cursor);
      if (joint === -1) break;
      const close = masked.indexOf(']', joint + 2);
      if (close === -1) break;
      const openBracket = masked.lastIndexOf('[', joint);
      const explicit = masked.slice(joint + 2, close);
      const label = explicit !== '' ? explicit : openBracket === -1 ? '' : masked.slice(openBracket + 1, joint);
      if (label !== '' && !label.startsWith('^')) referenceUsages.push({ label, line: lineNumber });
      cursor = close + 1;
    }
  }
  return { links, definitions, referenceUsages, proseLines };
}

export function extractMarkdownLinks(markdown: string): MarkdownLink[] {
  return parseMarkdown(markdown).links;
}

// --- status facts block ---------------------------------------------------

export function renderStatusFactsBlock(facts: StatusFacts): string {
  const block: StatusFactsBlock = {
    testFiles: facts.testFiles,
    mcpTools: facts.mcpTools,
    httpMcpEndpointRegistered: facts.httpMcpEndpointRegistered,
  };
  return [
    `${BLOCK_START} — generated by \`bun run docs:status\`; do not edit by hand -->`,
    '```json',
    JSON.stringify(block, null, 2),
    '```',
    BLOCK_END,
  ].join('\n');
}

function isStatusFactsBlock(value: unknown): value is StatusFactsBlock {
  if (typeof value !== 'object' || value === null) return false;
  const testFiles: unknown = Reflect.get(value, 'testFiles');
  const mcpTools: unknown = Reflect.get(value, 'mcpTools');
  if (typeof testFiles !== 'object' || testFiles === null) return false;
  if (typeof mcpTools !== 'object' || mcpTools === null) return false;
  const numbers = [
    Reflect.get(testFiles, 'backend'),
    Reflect.get(testFiles, 'ui'),
    Reflect.get(mcpTools, 'standaloneManaged'),
    Reflect.get(mcpTools, 'fullProfile'),
    Reflect.get(mcpTools, 'readOnlyNoChannel'),
    Reflect.get(mcpTools, 'scopedReader'),
  ];
  return numbers.every((entry) => typeof entry === 'number') &&
    typeof Reflect.get(value, 'httpMcpEndpointRegistered') === 'boolean';
}

export function parseStatusFactsBlock(markdown: string): StatusFactsBlock | null {
  const start = markdown.indexOf(BLOCK_START);
  if (start === -1) return null;
  const end = markdown.indexOf(BLOCK_END, start);
  if (end === -1) return null;
  const region = markdown.slice(start, end);
  const jsonStart = region.indexOf('```json');
  if (jsonStart === -1) return null;
  const jsonEnd = region.indexOf('```', jsonStart + 7);
  if (jsonEnd === -1) return null;
  try {
    const parsed: unknown = JSON.parse(region.slice(jsonStart + 7, jsonEnd));
    return isStatusFactsBlock(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

// --- verification ---------------------------------------------------------

function readFileOrNull(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

function collectMarkdownFiles(rootDir: string): string[] {
  const found: string[] = [];
  const readme = join(rootDir, 'README.md');
  if (readFileOrNull(readme) !== null) found.push(readme);
  const walk = (dir: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const entry of entries.toSorted()) {
      if (entry === 'node_modules' || entry.startsWith('.')) continue;
      const path = join(dir, entry);
      let isDir = false;
      try {
        isDir = statSync(path).isDirectory();
      } catch {
        continue;
      }
      if (isDir) walk(path);
      else if (entry.endsWith('.md')) found.push(path);
    }
  };
  walk(join(rootDir, 'docs'));
  walk(join(rootDir, 'changelog-site'));
  return found;
}

function decode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

interface FactRule {
  pattern: RegExp;
  expected: (facts: StatusFacts) => number[];
  describe: string;
}

const FACT_RULES: FactRule[] = [
  { pattern: /binds \*\*(\d+)\*\* tools/, expected: (f) => [f.mcpTools.standaloneManaged], describe: 'standalone-managed tool count' },
  { pattern: /(\d+) in the full runtime profiles/, expected: (f) => [f.mcpTools.fullProfile], describe: 'full-profile tool count' },
  { pattern: /(\d+) read-only tools when no channel/, expected: (f) => [f.mcpTools.readOnlyNoChannel], describe: 'read-only tool count' },
  { pattern: /\bexposing (\d+) tools/, expected: (f) => [f.mcpTools.fullProfile], describe: 'full-profile tool count' },
  { pattern: /(\d+) backend test files/, expected: (f) => [f.testFiles.backend], describe: 'backend test-file count' },
  { pattern: /(\d+) UI test files/, expected: (f) => [f.testFiles.ui], describe: 'UI test-file count' },
  {
    pattern: /(\d+)\/(\d+) MCP tools/,
    expected: (f) => [f.mcpTools.standaloneManaged, f.mcpTools.fullProfile],
    describe: 'standalone/full MCP tool counts',
  },
];

const EVIDENCE_PATTERNS: { pattern: RegExp; describe: string }[] = [
  { pattern: /\$\s?\d/, describe: 'money amount' },
  { pattern: /\d+(?:\.\d+)?\s*%\s*(?:savings|cheaper|faster|reduction|less|lower|fewer|more efficient)/i, describe: 'percentage savings claim' },
  { pattern: /\b\d+\s*(?:GB|MB)\b[^.\n]{0,24}\bRAM\b/i, describe: 'RAM claim' },
  { pattern: /\bRAM\b[^.\n]{0,24}\b\d+\s*(?:GB|MB)\b/i, describe: 'RAM claim' },
  { pattern: /\bsetup\b[^.\n]{0,32}\b\d+\s*(?:seconds?|minutes?|hours?)\b/i, describe: 'setup-time claim' },
  { pattern: /\b\d+\s*(?:seconds?|minutes?)\b[^.\n]{0,24}\bsetup\b/i, describe: 'setup-time claim' },
];

function countToolRows(lines: string[], from: number, to: number): number {
  let count = 0;
  for (let index = from; index < to; index += 1) {
    const line = lines[index];
    if (line !== undefined && line.startsWith('| `whatsapp_')) count += 1;
  }
  return count;
}

export function verifyDocs(rootDir: string, options: DocsVerifyOptions = {}): DocsVerifyReport {
  const issues: DocsIssue[] = [];
  const files = collectMarkdownFiles(rootDir);
  const anchorCache = new Map<string, Set<string>>();
  const anchorsFor = (absPath: string): Set<string> => {
    const cached = anchorCache.get(absPath);
    if (cached) return cached;
    const content = readFileOrNull(absPath);
    const anchors = content === null ? new Set<string>() : collectAnchors(content);
    anchorCache.set(absPath, anchors);
    return anchors;
  };

  for (const absPath of files) {
    const file = relative(rootDir, absPath);
    const markdown = readFileOrNull(absPath);
    if (markdown === null) continue;
    const parsed = parseMarkdown(markdown);
    const lines = markdown.split('\n');

    for (const usage of parsed.referenceUsages) {
      if (!parsed.definitions.has(normalizeLabel(usage.label))) {
        issues.push({
          file,
          line: usage.line,
          kind: 'broken-link',
          message: `reference link [${usage.label}] has no definition`,
        });
      }
    }

    for (const link of parsed.links) {
      const target = link.target;
      if (target === '' || SCHEME.test(target) || target.startsWith('//')) continue;
      const hash = target.indexOf('#');
      const pathPart = hash === -1 ? target : target.slice(0, hash);
      const anchor = hash === -1 ? '' : decode(target.slice(hash + 1));
      const targetPath = pathPart === ''
        ? absPath
        : pathPart.startsWith('/')
          ? resolve(rootDir, `.${decode(pathPart)}`)
          : resolve(dirname(absPath), decode(pathPart));
      let isDir = false;
      try {
        isDir = statSync(targetPath).isDirectory();
      } catch {
        issues.push({ file, line: link.line, kind: 'broken-link', message: `link target does not exist: ${target}` });
        continue;
      }
      if (anchor === '') continue;
      if (isDir) {
        issues.push({ file, line: link.line, kind: 'broken-anchor', message: `anchor on a directory link cannot resolve: ${target}` });
        continue;
      }
      if (targetPath.endsWith('.md')) {
        const anchors = anchorsFor(targetPath);
        if (!anchors.has(anchor) && !anchors.has(anchor.toLowerCase())) {
          issues.push({ file, line: link.line, kind: 'broken-anchor', message: `anchor not found in target: ${target}` });
        }
      } else if (!LINE_ANCHOR.test(anchor)) {
        issues.push({ file, line: link.line, kind: 'broken-anchor', message: `only line anchors resolve on non-markdown targets: ${target}` });
      }
    }

    // Numeric claims.
    for (const { text, line } of parsed.proseLines) {
      if (options.facts) {
        for (const rule of FACT_RULES) {
          const match = rule.pattern.exec(text);
          if (!match) continue;
          const stated = match.slice(1).map(Number);
          const expected = rule.expected(options.facts);
          if (stated.some((value, index) => value !== expected[index])) {
            issues.push({
              file,
              line,
              kind: 'numeric-claim',
              message: `${rule.describe} states ${stated.join('/')} but the facts say ${expected.join('/')}`,
            });
          }
        }
      }
      const hasEvidence = text.includes('](') || /<https?:\/\//.test(text) || /not measured/i.test(text);
      if (!hasEvidence) {
        for (const { pattern, describe } of EVIDENCE_PATTERNS) {
          if (pattern.test(text)) {
            issues.push({
              file,
              line,
              kind: 'unevidenced-claim',
              message: `${describe} without an evidence link or "not measured" note (AC-32)`,
            });
            break;
          }
        }
        if (/\btokens?\b/i.test(text) && /\d/.test(text) && /\b(?:sav\w*|reduc\w*|cut|lower|cheaper|faster|efficient)/i.test(text)) {
          issues.push({
            file,
            line,
            kind: 'unevidenced-claim',
            message: 'token-savings claim without an evidence link or "not measured" note (AC-32)',
          });
        }
      }
    }

    if (file === 'README.md') {
      const stated = /\bexposes (\d+) tools/.exec(markdown);
      const statedCount = stated?.[1];
      if (statedCount !== undefined) {
        const rows = countToolRows(lines, 0, lines.length);
        if (Number(statedCount) !== rows) {
          issues.push({
            file,
            line: lines.findIndex((entry) => /\bexposes \d+ tools/.test(entry)) + 1,
            kind: 'numeric-claim',
            message: `README states ${statedCount} exposed tools but its table documents ${rows}`,
          });
        }
      }
    }

    if (file === 'docs/MCP_SYSTEM.md') {
      const total = /(\d+) Model Context Protocol \(MCP\) tools/.exec(markdown);
      const totalCount = total?.[1];
      const rows = countToolRows(lines, 0, lines.length);
      if (totalCount !== undefined && Number(totalCount) !== rows) {
        issues.push({
          file,
          line: lines.findIndex((entry) => /\d+ Model Context Protocol \(MCP\) tools/.test(entry)) + 1,
          kind: 'numeric-claim',
          message: `MCP_SYSTEM states ${totalCount} tools but its catalog lists ${rows}`,
        });
      }
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index];
        if (line === undefined) continue;
        const section = /^### .* \((\d+) tools\)\s*$/.exec(line);
        const sectionCount = section?.[1];
        if (sectionCount !== undefined) {
          let end = index + 1;
          while (end < lines.length && !/^#{2,3} /.test(lines[end] ?? '')) end += 1;
          const sectionRows = countToolRows(lines, index + 1, end);
          if (Number(sectionCount) !== sectionRows) {
            issues.push({
              file,
              line: index + 1,
              kind: 'numeric-claim',
              message: `section states ${sectionCount} tools but lists ${sectionRows}`,
            });
          }
        }
        const tier = /^- \*\*(read|exfil|mutate)\*\* \((\d+) tools\)/.exec(line);
        const tierName = tier?.[1];
        const tierCount = tier?.[2];
        if ((tierName === 'read' || tierName === 'exfil' || tierName === 'mutate') && tierCount !== undefined && options.tierCounts) {
          const expected = options.tierCounts[tierName];
          if (Number(tierCount) !== expected) {
            issues.push({
              file,
              line: index + 1,
              kind: 'numeric-claim',
              message: `${tierName} tier states ${tierCount} tools but the registry classifies ${expected} advertised tools`,
            });
          }
        }
      }
    }

    if (file === STATUS_DOC) {
      if (!STATUS_HEADER.test(markdown)) {
        issues.push({ file, line: 1, kind: 'stale-status-facts', message: 'status header does not match the generated format' });
      }
      const block = parseStatusFactsBlock(markdown);
      if (block === null) {
        issues.push({ file, line: 1, kind: 'missing-status-block', message: 'status-facts block missing; run bun run docs:status' });
      } else if (options.facts) {
        const facts = options.facts;
        const drift: string[] = [];
        if (block.testFiles.backend !== facts.testFiles.backend) drift.push(`testFiles.backend ${block.testFiles.backend} != ${facts.testFiles.backend}`);
        if (block.testFiles.ui !== facts.testFiles.ui) drift.push(`testFiles.ui ${block.testFiles.ui} != ${facts.testFiles.ui}`);
        if (block.mcpTools.standaloneManaged !== facts.mcpTools.standaloneManaged) drift.push(`standaloneManaged ${block.mcpTools.standaloneManaged} != ${facts.mcpTools.standaloneManaged}`);
        if (block.mcpTools.fullProfile !== facts.mcpTools.fullProfile) drift.push(`fullProfile ${block.mcpTools.fullProfile} != ${facts.mcpTools.fullProfile}`);
        if (block.mcpTools.readOnlyNoChannel !== facts.mcpTools.readOnlyNoChannel) drift.push(`readOnlyNoChannel ${block.mcpTools.readOnlyNoChannel} != ${facts.mcpTools.readOnlyNoChannel}`);
        if (block.mcpTools.scopedReader !== facts.mcpTools.scopedReader) drift.push(`scopedReader ${block.mcpTools.scopedReader} != ${facts.mcpTools.scopedReader}`);
        if (block.httpMcpEndpointRegistered !== facts.httpMcpEndpointRegistered) drift.push('httpMcpEndpointRegistered differs');
        if (drift.length > 0) {
          issues.push({ file, line: 1, kind: 'stale-status-facts', message: `status-facts block is stale: ${drift.join('; ')}` });
        }
      }
    }
  }

  issues.sort((a, b) => (a.file === b.file ? a.line - b.line : a.file < b.file ? -1 : 1));
  return { ok: issues.length === 0, issues, filesChecked: files.length };
}

// --- regeneration ---------------------------------------------------------

const PHRASING_REWRITES: { pattern: RegExp; replace: (facts: StatusFacts) => string }[] = [
  { pattern: /binds \*\*\d+\*\* tools/, replace: (f) => `binds **${f.mcpTools.standaloneManaged}** tools` },
  { pattern: /\d+ in the full runtime profiles/, replace: (f) => `${f.mcpTools.fullProfile} in the full runtime profiles` },
  { pattern: /\d+ read-only tools when no channel/, replace: (f) => `${f.mcpTools.readOnlyNoChannel} read-only tools when no channel` },
  { pattern: /\d+ backend test files/, replace: (f) => `${f.testFiles.backend} backend test files` },
  { pattern: /\d+ UI test files/, replace: (f) => `${f.testFiles.ui} UI test files` },
  { pattern: /\d+\/\d+ MCP tools/, replace: (f) => `${f.mcpTools.standaloneManaged}/${f.mcpTools.fullProfile} MCP tools` },
];

export function writeStatusDoc(rootDir: string, facts: StatusFacts, dateISO?: string): void {
  const path = join(rootDir, STATUS_DOC);
  const current = readFileOrNull(path);
  if (current === null) throw new Error(`${STATUS_DOC} not found under ${rootDir}`);
  const date = dateISO ?? new Date().toISOString().slice(0, 10);
  const lines = current.split('\n');

  const headerIndex = lines.findIndex((line) => line.startsWith('# Implementation status at main '));
  const headerLine = headerIndex === -1 ? undefined : lines[headerIndex];
  const oldSha = headerLine === undefined ? null : /at main ([0-9a-f]{7,40})/.exec(headerLine)?.[1] ?? null;
  const sha = facts.commit ?? oldSha ?? '0000000';
  if (headerIndex !== -1) lines[headerIndex] = `# Implementation status at main ${sha} (refreshed ${date})`;

  let fence: Fence | null = null;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line === undefined) continue;
    const step = stepFence(line, fence);
    if (step.isFenceLine) {
      fence = step.fence;
      continue;
    }
    if (fence !== null) continue;
    let rewritten = line;
    for (const rewrite of PHRASING_REWRITES) {
      rewritten = rewritten.replace(rewrite.pattern, rewrite.replace(facts));
    }
    lines[index] = rewritten;
  }

  let text = lines.join('\n');
  text = text.replace(/at commit `[0-9a-f]{7,40}`/, `at commit \`${sha}\``);

  const block = renderStatusFactsBlock(facts);
  const start = text.indexOf(BLOCK_START);
  if (start !== -1) {
    const end = text.indexOf(BLOCK_END, start);
    if (end !== -1) text = `${text.slice(0, start)}${block}${text.slice(end + BLOCK_END.length)}`;
  } else {
    const out = text.split('\n');
    let insertAt = headerIndex === -1 ? 0 : headerIndex + 1;
    while (insertAt < out.length && (out[insertAt] ?? '').trim() === '') insertAt += 1;
    while (insertAt < out.length && (out[insertAt] ?? '').trim() !== '') insertAt += 1;
    out.splice(insertAt, 0, '', block);
    text = out.join('\n');
  }

  const verification = /^Local verification on \d{4}-\d{2}-\d{2} from a clone of `main` [0-9a-f]{7,40}[^\n]*\n(?:\n- [^\n]*)+/m;
  text = text.replace(
    verification,
    `Status facts regenerated on ${date} from \`main\` ${sha} with Bun ${facts.bunVersion} (\`bun install --frozen-lockfile\` in the root, in \`ui/\`, and in \`changelog-site/\`): counts live in the generated status-facts block at the top of this page; reproduce with \`bun scripts/status-facts.ts\` and gate with \`bun run docs:verify\`. Suite results for a refresh belong in the PR that regenerates this page, not frozen here.`,
  );

  writeFileSync(path, text);
}

// --- CLI ------------------------------------------------------------------

function collectTierCounts(rootDir: string): DocsVerifyOptions['tierCounts'] {
  const raw = readFileOrNull(join(rootDir, 'docs/architecture/mcp-contract-inventory.json'));
  if (raw === null) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    const contracts: unknown = typeof parsed === 'object' && parsed !== null ? Reflect.get(parsed, 'contracts') : undefined;
    if (!Array.isArray(contracts)) return undefined;
    const counts = { read: 0, exfil: 0, mutate: 0 };
    for (const contract of contracts) {
      const name: unknown = typeof contract === 'object' && contract !== null ? Reflect.get(contract, 'name') : undefined;
      if (typeof name !== 'string') continue;
      const entry = TOOL_TIERS[name];
      if (entry) counts[entry.tier] += 1;
    }
    return counts;
  } catch {
    return undefined;
  }
}

if (import.meta.main) {
  const rootDir = join(import.meta.dir, '..');
  const facts = collectStatusFacts();
  if (process.argv.includes('--write-status')) {
    writeStatusDoc(rootDir, facts);
    console.log(`regenerated ${STATUS_DOC} at ${facts.commit ?? 'unknown'}`);
  }
  const report = verifyDocs(rootDir, { facts, tierCounts: collectTierCounts(rootDir) });
  for (const issue of report.issues) {
    console.log(`${issue.file}:${issue.line} [${issue.kind}] ${issue.message}`);
  }
  console.log(
    report.ok
      ? `docs-verify: OK (${report.filesChecked} markdown files)`
      : `docs-verify: ${report.issues.length} issue(s) across ${report.filesChecked} markdown files`,
  );
  process.exitCode = report.ok ? 0 : 1;
}
