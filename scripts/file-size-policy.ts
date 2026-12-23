/**
 * File size policy (#270): runtime source files aim for 400 code lines and may not pass 600.
 *
 * A code line is a line that is not blank and not only a comment: oxlint's max-lines with
 * skipBlankLines and skipComments does the counting, so the check matches the linter exactly.
 * Tests, declaration files, migrations, generated files and type-only files are exempt. Files that were already over the
 * maximum when the policy landed are listed in a baseline with their count at that time: they may
 * shrink but not grow, until #270 splits them. Functions over 80 code lines are reported as advice.
 *
 *   bun scripts/file-size-policy.ts                    check; exits 1 on a violation
 *   bun scripts/file-size-policy.ts --update-baseline  lower or drop baseline entries that shrank
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const FILE_TARGET_LINES = 400;
export const FILE_MAX_LINES = 600;
export const FUNCTION_TARGET_LINES = 80;
export const SOURCE_ROOTS = ['src', 'ui/src'] as const;
export const BASELINE_PATH = 'scripts/file-size-baseline.json';

export interface FileSizeBaseline {
  /** Code lines per file, recorded when the file was already over FILE_MAX_LINES. */
  readonly files: Record<string, number>;
}

export interface FileMeasurement {
  readonly path: string;
  readonly codeLines: number;
  /** Functions over FUNCTION_TARGET_LINES, as oxlint describes them, with their line. */
  readonly longFunctions: ReadonlyArray<{ readonly line: number; readonly message: string }>;
}

export interface PolicyReport {
  readonly errors: string[];
  readonly warnings: string[];
  readonly advice: string[];
  /** Baseline entries whose file is now smaller (or gone, or back under the maximum). */
  readonly shrunk: Record<string, number | null>;
}

const TOP_LEVEL_RUNTIME = /^(export\s+)?(default\s+)?(declare\s+)?(async\s+)?(const|let|var|function|class|enum|abstract\s+class)\b|^export\s+default\b|^export\s+\*|^export\s+\{(?!\s*type\b)|^import\s+(?!type\b)/;

/**
 * True when the file declares only types: every top-level statement is an interface, a type alias,
 * or a type-only import or export. Read from the text: lines inside comments are skipped.
 */
export function isTypeOnlyFile(text: string): boolean {
  let inBlockComment = false;
  let sawDeclaration = false;
  for (const raw of text.split('\n')) {
    let line = raw;
    if (inBlockComment) {
      const end = line.indexOf('*/');
      if (end === -1) continue;
      line = line.slice(end + 2);
      inBlockComment = false;
    }
    if (line.startsWith('/*') && !line.includes('*/')) { inBlockComment = true; continue; }
    if (!line || line.startsWith(' ') || line.startsWith('\t') || line.startsWith('//') || line.startsWith('/*') || line.startsWith('}') || line.startsWith(')')) continue;
    if (TOP_LEVEL_RUNTIME.test(line)) return false;
    if (/^(export\s+)?(declare\s+)?(interface|type)\b|^import\s+type\b|^export\s+type\b/.test(line)) sawDeclaration = true;
  }
  return sawDeclaration;
}

const GENERATED_MARKER = /@generated\b|auto-generated|do not edit/i;

export function exemptionReason(path: string, text: string): string | undefined {
  const posix = path.split(sep).join('/');
  if (posix.endsWith('.d.ts')) return 'declaration file';
  if (/(^|\/)(tests?|__tests__)\//.test(posix) || /\.(test|spec)\.tsx?$/.test(posix)) return 'test';
  if (/(^|\/)migrations\//.test(posix)) return 'migration';
  if (GENERATED_MARKER.test(text.split('\n', 5).join('\n'))) return 'generated';
  if (isTypeOnlyFile(text)) return 'type-only';
  return undefined;
}

/** Applies the limits and the baseline to a set of measured files. */
export function evaluate(measurements: readonly FileMeasurement[], baseline: FileSizeBaseline): PolicyReport {
  const errors: string[] = [];
  const warnings: string[] = [];
  const advice: string[] = [];
  const shrunk: Record<string, number | null> = {};
  const seen = new Set<string>();
  for (const file of measurements) {
    seen.add(file.path);
    const recorded = baseline.files[file.path];
    if (recorded !== undefined) {
      if (file.codeLines > recorded) {
        errors.push(`${file.path}: ${file.codeLines} code lines, above its baseline of ${recorded}. Files over ${FILE_MAX_LINES} may only shrink until #270 splits them.`);
      } else if (file.codeLines < recorded) {
        shrunk[file.path] = file.codeLines > FILE_MAX_LINES ? file.codeLines : null;
      }
    } else if (file.codeLines > FILE_MAX_LINES) {
      errors.push(`${file.path}: ${file.codeLines} code lines, above the ${FILE_MAX_LINES}-line maximum. Split it by responsibility.`);
    } else if (file.codeLines > FILE_TARGET_LINES) {
      warnings.push(`${file.path}: ${file.codeLines} code lines, above the ${FILE_TARGET_LINES}-line target.`);
    }
    for (const fn of file.longFunctions) advice.push(`${file.path}:${fn.line} ${fn.message}`);
  }
  for (const path of Object.keys(baseline.files)) if (!seen.has(path)) shrunk[path] = null;
  return { errors, warnings, advice, shrunk };
}

/** The baseline with shrunk entries lowered and finished ones dropped. It never raises an entry. */
export function lowerBaseline(baseline: FileSizeBaseline, shrunk: PolicyReport['shrunk']): FileSizeBaseline {
  const files: Record<string, number> = {};
  for (const [path, count] of Object.entries(baseline.files)) {
    if (!(path in shrunk)) files[path] = count;
    else if (shrunk[path] !== null) files[path] = Math.min(count, shrunk[path] ?? count);
  }
  return { files };
}

function listSources(root: string, dir: string, out: string[]): void {
  for (const name of readdirSync(join(root, dir))) {
    if (name === 'node_modules' || name.startsWith('.')) continue;
    const rel = join(dir, name);
    if (statSync(join(root, rel)).isDirectory()) listSources(root, rel, out);
    else if (/\.tsx?$/.test(name)) out.push(rel.split(sep).join('/'));
  }
}

interface OxlintDiagnostic {
  readonly code?: string;
  readonly message?: string;
  readonly filename?: string;
  readonly labels?: ReadonlyArray<{ readonly span?: { readonly line?: number } }>;
}

/**
 * Reads oxlint's JSON report for a run with max-lines at 0 (every file reports its code line count)
 * and max-lines-per-function at the function target.
 */
export function parseOxlintReport(json: string, paths: readonly string[]): FileMeasurement[] {
  const raw: unknown = JSON.parse(json);
  const diagnostics: OxlintDiagnostic[] = typeof raw === 'object' && raw !== null && 'diagnostics' in raw && Array.isArray(raw.diagnostics)
    ? raw.diagnostics.filter((entry: unknown): entry is OxlintDiagnostic => typeof entry === 'object' && entry !== null)
    : [];
  const counts = new Map<string, number>();
  const functions = new Map<string, Array<{ line: number; message: string }>>();
  for (const diagnostic of diagnostics) {
    const file = diagnostic.filename?.split(sep).join('/');
    if (!file) continue;
    if (diagnostic.code === 'eslint(max-lines)') {
      const match = /\((\d+)\)/.exec(diagnostic.message ?? '');
      if (match) counts.set(file, Number(match[1]));
    } else if (diagnostic.code === 'eslint(max-lines-per-function)') {
      const list = functions.get(file) ?? [];
      list.push({ line: diagnostic.labels?.[0]?.span?.line ?? 0, message: diagnostic.message ?? '' });
      functions.set(file, list);
    }
  }
  return paths.map((path) => ({ path, codeLines: counts.get(path) ?? 0, longFunctions: functions.get(path) ?? [] }));
}

const OXLINT_CONFIG = {
  categories: { correctness: 'off', suspicious: 'off', pedantic: 'off', style: 'off', nursery: 'off', perf: 'off', restriction: 'off' },
  rules: {
    'max-lines': ['error', { max: 0, skipBlankLines: true, skipComments: true }],
    'max-lines-per-function': ['warn', { max: FUNCTION_TARGET_LINES, skipBlankLines: true, skipComments: true }],
  },
};

export function measureRepository(root: string): FileMeasurement[] {
  const paths: string[] = [];
  for (const dir of SOURCE_ROOTS) if (existsSync(join(root, dir))) listSources(root, dir, paths);
  const inScope = paths.toSorted().filter((path) => exemptionReason(path, readFileSync(join(root, path), 'utf8')) === undefined);
  if (inScope.length === 0) return [];
  const configDir = mkdtempSync(join(tmpdir(), 'file-size-policy-'));
  try {
    const configPath = join(configDir, 'oxlintrc.json');
    writeFileSync(configPath, JSON.stringify(OXLINT_CONFIG));
    const oxlint = fileURLToPath(new URL('../node_modules/.bin/oxlint', import.meta.url));
    const run = spawnSync(oxlint, ['--disable-nested-config', '-c', configPath, '--format', 'json', ...inScope], {
      cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
    });
    if (run.error) throw run.error;
    return parseOxlintReport(run.stdout, inScope);
  } finally {
    rmSync(configDir, { recursive: true, force: true });
  }
}

export function readBaseline(root: string): FileSizeBaseline {
  const file = join(root, BASELINE_PATH);
  if (!existsSync(file)) return { files: {} };
  const raw: unknown = JSON.parse(readFileSync(file, 'utf8'));
  if (typeof raw !== 'object' || raw === null || !('files' in raw) || typeof raw.files !== 'object' || raw.files === null) {
    throw new Error(`${BASELINE_PATH} must be an object with a "files" map`);
  }
  const files: Record<string, number> = {};
  for (const [path, count] of Object.entries(raw.files)) {
    if (typeof count !== 'number' || !Number.isInteger(count) || count <= 0) throw new Error(`${BASELINE_PATH}: bad count for ${path}`);
    files[path] = count;
  }
  return { files };
}

export function writeBaseline(root: string, baseline: FileSizeBaseline): void {
  const files = Object.fromEntries(Object.entries(baseline.files).toSorted(([a], [b]) => a.localeCompare(b)));
  writeFileSync(join(root, BASELINE_PATH), JSON.stringify({ files }, null, 2) + '\n');
}

function main(): void {
  const root = process.cwd();
  const baseline = readBaseline(root);
  const report = evaluate(measureRepository(root), baseline);
  if (process.argv.includes('--update-baseline')) {
    writeBaseline(root, lowerBaseline(baseline, report.shrunk));
    console.log(`Updated ${BASELINE_PATH}: ${Object.keys(report.shrunk).length} entries lowered or removed.`);
    return;
  }
  if (process.argv.includes('--verbose')) {
    for (const line of report.advice) console.log(`advice  ${line}`);
  }
  for (const line of report.warnings) console.log(`warning ${line}`);
  const shrunkCount = Object.keys(report.shrunk).length;
  if (shrunkCount > 0) {
    console.log(`${shrunkCount} baseline entries shrank; run \`bun run check:file-size -- --update-baseline\` to lock in the gain.`);
  }
  console.log(`File size policy: ${report.errors.length} errors, ${report.warnings.length} files over the ${FILE_TARGET_LINES}-line target, ${report.advice.length} functions over ${FUNCTION_TARGET_LINES} lines.`);
  for (const line of report.errors) console.error(`error   ${line}`);
  if (report.errors.length > 0) process.exit(1);
}

if (import.meta.main) main();

