import { FUNCTION_TARGET_LINES, MAX_AVG_LINE_LEN, MIN_LINES_FOR_AVG_CHECK, scanJsMetrics, stripJsForRuleScan } from './scanner';
import { extractFunctionSpans, scanPythonMetrics, stripPythonForRuleScan } from './structure';

function scanSourceMetrics(text: string, ext: string) {
  return ext === '.py' ? scanPythonMetrics(text) : scanJsMetrics(text);
}

function stripCodeForRuleScan(text: string, ext: string): string {
  return ext === '.py' ? stripPythonForRuleScan(text) : stripJsForRuleScan(text);
}

export function countCodeLines(text: string, ext: string): number {
  return scanSourceMetrics(text, ext).codeLines;
}

export function detectMinificationEvasion(text: string, ext: string): string | undefined {
  const metrics = scanSourceMetrics(text, ext);
  if (metrics.crammedLine) {
    const { line, length, semicolons } = metrics.crammedLine;
    return `Line ${line} packs ${semicolons} statements into ${length} chars (minification/cramming detected). Format one statement per line and split into modules.`;
  }
  if (metrics.codeLines >= MIN_LINES_FOR_AVG_CHECK) {
    const avg = metrics.totalCodeChars / metrics.codeLines;
    if (avg > MAX_AVG_LINE_LEN) {
      return `Average non-whitespace code line length is ${avg.toFixed(1)} chars across ${metrics.codeLines} lines (limit ${MAX_AVG_LINE_LEN}). Avoid horizontal cramming/minification.`;
    }
  }
  return undefined;
}

export const COMMENT_BUDGET_MAX_CCR = 0.35;
export const COMMENT_BUDGET_MIN_CODE_LINES = 40;

export interface AntiSlopFinding {
  readonly ruleId: string;
  readonly section: string;
  readonly skill: string;
  readonly message: string;
}

export interface AntiSlopInput {
  readonly relPath: string;
  readonly ext: string;
  readonly isTest: boolean;
  readonly existingText: string | null;
  readonly projectedText: string;
}

interface PatternRule {
  readonly ruleId: string;
  readonly section: string;
  readonly skill: string;
  readonly scope: 'runtime' | 'test' | 'both';
  readonly scanTarget: 'stripped' | 'raw' | 'comment_only';
  readonly regex: RegExp;
  readonly remediation: string;
}

const PATTERN_RULES: readonly PatternRule[] = [
  {
    ruleId: 'AST_CHAINED_TYPE_ASSERTION',
    section: 'Rule §5 (Type-Level & AST Slop Gate)',
    skill: 'type-level-and-ast-slop-gate / anti_slop_ast_guard',
    scope: 'runtime',
    scanTarget: 'stripped',
    regex: new RegExp(['\\bas\\s+(?:unknown', '|any|object)\\s+as\\b'].join(''), 'g'),
    remediation: 'Replace chained assertion with a schema boundary parser or explicit type guard.',
  },
  {
    ruleId: 'AST_SUPPRESSION_DIRECTIVE',
    section: 'Rule §5 (Type-Level & AST Slop Gate)',
    skill: 'anti_slop_ast_guard',
    scope: 'runtime',
    scanTarget: 'raw',
    regex: new RegExp(
      ['(?:@ts', '-ignore|@ts', '-expect-error|eslint', '-disable|oxlint', '-disable|#\\s*noqa\\b|#\\s*type:\\s*ignore\\b)'].join(''),
      'gi',
    ),
    remediation: 'Remove lint/type suppression directives and fix the underlying type or lint issue.',
  },
  {
    ruleId: 'AST_CONDITIONAL_EMPTY_SPREAD',
    section: 'Rule §5 (Type-Level & AST Slop Gate)',
    skill: 'type-level-and-ast-slop-gate',
    scope: 'runtime',
    scanTarget: 'stripped',
    regex: /\.\.\.\s*\([^;\n]*\?\s*\{[^}\n]*\}\s*:\s*\{\s*\}\s*\)/g,
    remediation: 'Replace conditional empty object spread with explicit property assignment.',
  },
  {
    ruleId: 'AST_REDUCE_ACCUMULATOR_COPY',
    section: 'Rule §5 (Type-Level & AST Slop Gate)',
    skill: 'type-level-and-ast-slop-gate',
    scope: 'runtime',
    scanTarget: 'stripped',
    regex: /\.reduce(?:Right)?\s*\([\s\S]{0,160}?(?:\{\s*\.\.\.\s*(?:acc|accumulator)\b|Object\.assign\s*\(\s*\{\s*\}\s*,)/g,
    remediation: 'Mutate the local reducer accumulator directly (or use a loop) instead of quadratic O(N^2) copies.',
  },
  {
    ruleId: 'SRE_YAGNI_DEAD_BRANCH',
    section: 'Rule §3 (SRE YAGNI)',
    skill: 'anti_slop_sre_guard',
    scope: 'runtime',
    scanTarget: 'stripped',
    regex: /\b(?:if\s*\(\s*(?:false|0)\s*\)|if\s+False\s*:)/g,
    remediation: 'Delete hardcoded dead conditional branches.',
  },
  {
    ruleId: 'SRE_YAGNI_SPECULATIVE',
    section: 'Rule §3 (SRE YAGNI)',
    skill: 'anti_slop_sre_guard',
    scope: 'runtime',
    scanTarget: 'raw',
    regex: new RegExp(['(?:\\bTODO\\s*\\(\\s*(?:future|later|v2|next)\\s*\\)', '|\\b(?:fut', 'ure_kwargs|_un', 'used_param)\\b)'].join(''), 'gi'),
    remediation: 'Remove speculative parameters and future placeholders; keep interfaces minimal.',
  },
  {
    ruleId: 'SRE_SCALE_SILENT_SWALLOW',
    section: 'Rule §3 (SRE Scale)',
    skill: 'anti_slop_sre_guard',
    scope: 'runtime',
    scanTarget: 'stripped',
    regex: new RegExp(['(?:catch\\s*(?:\\([^)]*\\))?\\s*\\{\\s*\\}', '|except\\s+Exception(?:\\s+as\\s+\\w+)?\\s*:\\s*pass\\b)'].join(''), 'g'),
    remediation: 'Handle, log, or rethrow caught errors explicitly instead of silently swallowing them.',
  },
  {
    ruleId: 'COMMENT_OBVIOUS_NARRATION',
    section: 'Rule §6 (Comment Budget)',
    skill: 'comment-budget-guard / anti_slop_comment_guard',
    scope: 'runtime',
    scanTarget: 'comment_only',
    regex: /(?:^|\n)\s*(?:\/\/|#)\s*(?:increment\s+\w+|decrement\s+\w+|return\s+(?:the\s+)?result\b|loop\s+(?:through|over)\s+)/gi,
    remediation: 'Remove obvious syntax play-by-play narration comments; keep only non-obvious why/SAFETY contracts.',
  },
  {
    ruleId: 'DEMOCK_MODULE_MOCKING',
    section: 'Rule §5 (Demock Gate)',
    skill: 'demock-guard / anti_slop_demock_guard',
    scope: 'test',
    scanTarget: 'stripped',
    regex: new RegExp(['\\b(?:vi|jest)\\.', '(?:mock|doMock|unstable_mockModule)\\s*\\('].join(''), 'g'),
    remediation: 'Replace whole-module mocking with dependency injection or lightweight in-memory fakes.',
  },
  {
    ruleId: 'MANDELA_TAUTOLOGICAL_ASSERTION',
    section: 'Rule §9 (Mandela Test-Oracle)',
    skill: 'mandela-guard / anti_slop_mandela_guard',
    scope: 'both',
    scanTarget: 'stripped',
    regex: new RegExp(['(?:expect\\s*\\(\\s*(?:true', '|false)\\s*\\)\\s*\\.toBe\\s*\\(\\s*(?:true|false)\\s*\\)|assert\\.equal\\s*\\(\\s*true\\s*,\\s*true\\s*\\))'].join(''), 'g'),
    remediation: 'Assert real observable behavior instead of tautological literals.',
  },
  {
    ruleId: 'MANDELA_SWALLOWED_ASSERTION',
    section: 'Rule §9 (Mandela Test-Oracle)',
    skill: 'mandela-guard / anti_slop_mandela_guard',
    scope: 'test',
    scanTarget: 'stripped',
    regex: new RegExp(['try\\s*\\{[\\s\\S]{0,240}?\\bexpect\\s*\\([\\s\\S]{0,240}?\\}\\s*catch(?:\\s*\\([^)]*\\))?\\s*\\{\\s*\\}'].join(''), 'g'),
    remediation: 'Never swallow assertion errors in empty catch blocks.',
  },
];

function countMatches(text: string, regex: RegExp): number {
  const fresh = new RegExp(regex.source, regex.flags);
  let count = 0;
  while (fresh.exec(text) !== null) count += 1;
  return count;
}

function extractCommentOnlyText(text: string, ext: string): string {
  const prefix = ext === '.py' ? '#' : '//';
  return text.split('\n').filter((line) => line.trimStart().startsWith(prefix)).join('\n');
}

function checkPatternRules(input: AntiSlopInput): AntiSlopFinding[] {
  const projectedStripped = stripCodeForRuleScan(input.projectedText, input.ext);
  const existingStripped = input.existingText === null ? '' : stripCodeForRuleScan(input.existingText, input.ext);
  const projectedComments = extractCommentOnlyText(input.projectedText, input.ext);
  const existingComments = input.existingText === null ? '' : extractCommentOnlyText(input.existingText, input.ext);
  const findings: AntiSlopFinding[] = [];

  for (const rule of PATTERN_RULES) {
    if (rule.scope === 'runtime' && input.isTest) continue;
    if (rule.scope === 'test' && !input.isTest) continue;
    const nextText = rule.scanTarget === 'stripped'
      ? projectedStripped
      : rule.scanTarget === 'comment_only'
        ? projectedComments
        : input.projectedText;
    const prevText = rule.scanTarget === 'stripped'
      ? existingStripped
      : rule.scanTarget === 'comment_only'
        ? existingComments
        : (input.existingText ?? '');
    const nextCount = countMatches(nextText, rule.regex);
    const prevCount = input.existingText === null ? 0 : countMatches(prevText, rule.regex);
    if (nextCount > prevCount) {
      findings.push({
        ruleId: rule.ruleId,
        section: rule.section,
        skill: rule.skill,
        message: `${rule.remediation} (count ${prevCount} -> ${nextCount}).`,
      });
    }
  }
  return findings;
}

function checkLongFunctions(input: AntiSlopInput): AntiSlopFinding[] {
  const projectedFns = extractFunctionSpans(input.projectedText, input.ext, input.ext === '.py' ? undefined : stripJsForRuleScan(input.projectedText));
  const existingMaxByName = new Map<string, number>();
  if (input.existingText !== null) {
    for (const fn of extractFunctionSpans(input.existingText, input.ext, input.ext === '.py' ? undefined : stripJsForRuleScan(input.existingText))) {
      const prev = existingMaxByName.get(fn.name) ?? 0;
      if (fn.codeLines > prev) existingMaxByName.set(fn.name, fn.codeLines);
    }
  }
  const findings: AntiSlopFinding[] = [];
  for (const fn of projectedFns) {
    if (fn.codeLines <= FUNCTION_TARGET_LINES) continue;
    const prevLines = existingMaxByName.get(fn.name);
    if (prevLines !== undefined && fn.codeLines <= prevLines) continue;
    findings.push({
      ruleId: 'SRE_KISS_FUNCTION_TOO_LONG',
      section: 'Rule §3 (SRE KISS)',
      skill: 'anti_slop_sre_guard',
      message: `Function '${fn.name}' (line ${fn.startLine}) has ${fn.codeLines} code lines (max ${FUNCTION_TARGET_LINES}). Decompose into single-responsibility helpers.`,
    });
  }
  return findings;
}

function checkCommentBudget(input: AntiSlopInput): AntiSlopFinding[] {
  const projected = scanSourceMetrics(input.projectedText, input.ext);
  if (projected.codeLines < COMMENT_BUDGET_MIN_CODE_LINES) return [];
  const projectedCcr = projected.nonContractCommentLines / projected.codeLines;
  if (projectedCcr <= COMMENT_BUDGET_MAX_CCR) return [];
  if (input.existingText !== null) {
    const existing = scanSourceMetrics(input.existingText, input.ext);
    const existingCcr = existing.codeLines > 0 ? existing.nonContractCommentLines / existing.codeLines : 0;
    if (projectedCcr <= Math.max(COMMENT_BUDGET_MAX_CCR, existingCcr)) return [];
  }
  return [{
    ruleId: 'COMMENT_BUDGET_CCR',
    section: 'Rule §6 (Comment Budget)',
    skill: 'comment-budget-guard / anti_slop_comment_guard',
    message: `Comment-to-Code Ratio is ${projectedCcr.toFixed(2)} (${projected.nonContractCommentLines} non-contract comment lines / ${projected.codeLines} code lines; max ${COMMENT_BUDGET_MAX_CCR.toFixed(2)}). Remove obvious narration comments while keeping SAFETY/JSDoc contracts.`,
  }];
}

export function evaluateAntiSlopRules(input: AntiSlopInput): AntiSlopFinding[] {
  const findings = checkPatternRules(input);
  if (!input.isTest) {
    findings.push(...checkLongFunctions(input));
    findings.push(...checkCommentBudget(input));
  }
  return findings;
}
