import type { AntiSlopFinding } from './anti-slop-rules';
import { countCodeLines, detectMinificationEvasion, evaluateAntiSlopRules } from './anti-slop-rules';
import {
  FILE_MAX_LINES,
  FILE_TARGET_LINES,
  getExemptionReason,
  getExtension,
  hasGeneratedMarker,
  isGuardedSourcePath,
  normalizePosixPath,
} from './scanner';
import type { SplitHint } from './structure';
import { extractModularSplitHints } from './structure';

export type ViolationKind = 'exceeds_max_lines' | 'minification_evasion' | 'fake_generated_marker' | 'anti_slop_violation';

export interface EvaluationInput {
  readonly relPath: string;
  readonly existingText: string | null;
  readonly projectedText: string;
  readonly maxLines?: number;
  readonly targetLines?: number;
}

export interface EvaluationResult {
  readonly allowed: boolean;
  readonly violation?: ViolationKind;
  readonly currentCodeLines: number;
  readonly projectedCodeLines: number;
  readonly maxLines: number;
  readonly reason?: string;
  readonly splitHints: readonly SplitHint[];
  readonly findings: readonly AntiSlopFinding[];
}

function formatSplitReason(
  relPath: string,
  currentCodeLines: number,
  projectedCodeLines: number,
  maxLines: number,
  targetLines: number,
  hints: readonly SplitHint[],
): string {
  const hintBlock = hints.length > 0
    ? ['Largest declarations to extract:', ...hints.map((h) => `  - ${h.name} (line ${h.startLine}, ~${h.lines} lines)`)]
    : ['Split cohesive responsibilities into sibling modules.'];
  return [
    `[MODULAR CODE GUARD] BLOCKED edit on '${relPath}' (${currentCodeLines} -> ${projectedCodeLines} code lines; max ${maxLines}, target ${targetLines}).`,
    'Policy: anti-slop-engineering Rule §3 (KISS/DRY modularity) & docs/architecture/file-size-policy.md',
    ...hintBlock,
    'Required action:',
    `  1. Extract cohesive logic into new sibling module(s) staying <= ${targetLines} code lines each.`,
    '  2. Keep public exports working in the original file (re-export or delegate).',
    '  3. Verify with `bun run check:file-size` and `bun run guard:modular`.',
  ].join('\n');
}

function formatAntiSlopReason(relPath: string, findings: readonly AntiSlopFinding[]): string {
  const lines = findings.map((f) => `  - [${f.ruleId}] (${f.section} | ${f.skill}): ${f.message}`);
  return [
    `[MODULAR CODE GUARD | ANTI-SLOP] BLOCKED edit on '${relPath}' (${findings.length} violation(s)):`,
    ...lines,
    'Fix all reported anti-slop-engineering violations and retry.',
  ].join('\n');
}

export function evaluateProposedChange(input: EvaluationInput): EvaluationResult {
  const maxLines = input.maxLines ?? FILE_MAX_LINES;
  const targetLines = input.targetLines ?? FILE_TARGET_LINES;
  const relPath = normalizePosixPath(input.relPath);
  const ext = getExtension(relPath);

  if (!isGuardedSourcePath(relPath)) {
    return { allowed: true, currentCodeLines: 0, projectedCodeLines: 0, maxLines, splitHints: [], findings: [] };
  }

  const projectedCodeLines = countCodeLines(input.projectedText, ext);
  const currentCodeLines = input.existingText === null ? 0 : countCodeLines(input.existingText, ext);
  const exemption = getExemptionReason(relPath, input.projectedText);

  if (exemption === 'test') {
    const testFindings = evaluateAntiSlopRules({
      relPath, ext, isTest: true, existingText: input.existingText, projectedText: input.projectedText,
    });
    if (testFindings.length > 0) {
      return {
        allowed: false, violation: 'anti_slop_violation', currentCodeLines, projectedCodeLines, maxLines,
        splitHints: [], findings: testFindings, reason: formatAntiSlopReason(relPath, testFindings),
      };
    }
    return { allowed: true, currentCodeLines, projectedCodeLines, maxLines, splitHints: [], findings: [] };
  }

  if (input.existingText !== null && !hasGeneratedMarker(input.existingText) && hasGeneratedMarker(input.projectedText) && projectedCodeLines > maxLines) {
    return {
      allowed: false, violation: 'fake_generated_marker', currentCodeLines, projectedCodeLines, maxLines,
      splitHints: extractModularSplitHints(input.projectedText, ext), findings: [],
      reason: `[MODULAR CODE GUARD] BLOCKED edit on '${relPath}': cannot add a generated-file marker to bypass the ${maxLines}-line limit (${projectedCodeLines} code lines). Split the module instead.`,
    };
  }

  if (exemption !== undefined) {
    return { allowed: true, currentCodeLines, projectedCodeLines, maxLines, splitHints: [], findings: [] };
  }

  const minificationIssue = detectMinificationEvasion(input.projectedText, ext);
  const alreadyMinified = input.existingText !== null && detectMinificationEvasion(input.existingText, ext) !== undefined;
  if (minificationIssue && !alreadyMinified) {
    return {
      allowed: false, violation: 'minification_evasion', currentCodeLines, projectedCodeLines, maxLines,
      splitHints: extractModularSplitHints(input.projectedText, ext), findings: [],
      reason: `[MODULAR CODE GUARD] BLOCKED edit on '${relPath}': ${minificationIssue}`,
    };
  }

  const shrinkingLegacy = input.existingText !== null && currentCodeLines > maxLines && projectedCodeLines < currentCodeLines;
  if (projectedCodeLines > maxLines && !shrinkingLegacy) {
    const splitHints = extractModularSplitHints(input.projectedText, ext);
    return {
      allowed: false, violation: 'exceeds_max_lines', currentCodeLines, projectedCodeLines, maxLines,
      splitHints, findings: [],
      reason: formatSplitReason(relPath, currentCodeLines, projectedCodeLines, maxLines, targetLines, splitHints),
    };
  }

  const runtimeFindings = evaluateAntiSlopRules({
    relPath, ext, isTest: false, existingText: input.existingText, projectedText: input.projectedText,
  });
  if (runtimeFindings.length > 0) {
    return {
      allowed: false, violation: 'anti_slop_violation', currentCodeLines, projectedCodeLines, maxLines,
      splitHints: [], findings: runtimeFindings, reason: formatAntiSlopReason(relPath, runtimeFindings),
    };
  }

  return { allowed: true, currentCodeLines, projectedCodeLines, maxLines, splitHints: [], findings: [] };
}
