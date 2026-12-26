/**
 * Operator environment coverage contract (#908).
 *
 * `.env.example` is what we hand the operator who installs the product for a customer, so every
 * variable it publishes and the code reads must be named somewhere in `docs/` or `README.md`.
 * Names that are published and read today but not yet documented are recorded in
 * `docs/architecture/env-contract-baseline.json`, which may only shrink: a name leaves it when it is
 * documented, and a published name that is in neither the docs nor the baseline fails the check.
 *
 * The contract covers supported operator knobs only: a published name the code reads. A template
 * entry no code reads is reported as unconsumed for cleanup and never fails the check, and a name
 * the source reads but the template does not publish is internal and out of scope.
 *
 *   bun scripts/env-contract.ts                    check; exits 1 on a new gap
 *   bun scripts/env-contract.ts --update-baseline  record today's gaps, or shrink the baseline
 */
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const ENV_TEMPLATE_PATH = '.env.example';
export const ENV_CONTRACT_BASELINE_PATH = 'docs/architecture/env-contract-baseline.json';
export const DOCS_ENTRY_FILE = 'README.md';
export const DOCS_DIR = 'docs';
export const CODE_ROOTS = ['src', 'ui/src'] as const;

/** An assignment line, commented out or not. Prose that mentions a name without assigning it is not published. */
const ASSIGNMENT_LINE = /^\s*#?\s*([A-Z][A-Z0-9_]*)\s*=/;
const CODE_FILE = /\.(ts|tsx)$/;

export interface EnvContractBaseline {
  /** Published variables the code reads that no document names yet, in template order. */
  readonly undocumented: string[];
}

export interface EnvContractReport {
  /** Every name the template publishes, in template order. */
  readonly published: string[];
  /** Published names the code reads: the supported operator knobs the contract covers. */
  readonly consumed: string[];
  /** Published names no code reads. Advice only: dead template entries, never a failure. */
  readonly unconsumed: string[];
  readonly documented: string[];
  readonly undocumented: string[];
  /** Recorded in the baseline and still undocumented. */
  readonly recorded: string[];
  /** Published, read, undocumented and not in the baseline: the check fails on these. */
  readonly newGaps: string[];
  /** Baselined but now documented: the baseline must shrink. */
  readonly closedGaps: string[];
  /** Baselined but no longer published or no longer read: the entry is dead and must go. */
  readonly staleBaseline: string[];
}

export function parsePublishedNames(template: string): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  for (const line of template.split(/\r?\n/)) {
    const match = ASSIGNMENT_LINE.exec(line);
    const name = match?.[1];
    if (!name) continue;
    if (seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }
  return names;
}

/** True when the text names this variable as a whole word, so a longer identifier cannot satisfy it. */
export function isNamedInDocs(name: string, corpus: string): boolean {
  return new RegExp(`(?<![A-Za-z0-9_])${name}(?![A-Za-z0-9_])`).test(corpus);
}

function collectFiles(dir: string, accept: (file: string) => boolean, into: string[]): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      collectFiles(full, accept, into);
    } else if (entry.isFile() && accept(entry.name)) {
      into.push(full);
    }
  }
}

/** Every document an operator or a maintainer would read: the README plus every markdown file under docs/. */
export function readDocsCorpus(rootDir: string): string {
  const files: string[] = [];
  const readme = join(rootDir, DOCS_ENTRY_FILE);
  if (existsSync(readme) && statSync(readme).isFile()) files.push(readme);
  collectFiles(join(rootDir, DOCS_DIR), (file) => file.endsWith('.md'), files);
  return files.map((file) => readFileSync(file, 'utf8')).join('\n');
}

/** The runtime and cockpit sources that consume environment variables. */
export function readCodeCorpus(rootDir: string): string {
  const files: string[] = [];
  for (const root of CODE_ROOTS) collectFiles(join(rootDir, root), (file) => CODE_FILE.test(file), files);
  return files.map((file) => readFileSync(file, 'utf8')).join('\n');
}

export function readBaseline(rootDir: string): string[] {
  const path = join(rootDir, ENV_CONTRACT_BASELINE_PATH);
  if (!existsSync(path)) return [];
  return baselineNames(JSON.parse(readFileSync(path, 'utf8')));
}

/** Read `undocumented` out of the parsed baseline without asserting a type over untrusted JSON. */
function baselineNames(value: unknown): string[] {
  if (typeof value !== 'object' || value === null) return [];
  for (const [key, entry] of Object.entries(value)) {
    if (key !== 'undocumented') continue;
    if (!Array.isArray(entry)) return [];
    return entry.filter((item): item is string => typeof item === 'string');
  }
  return [];
}

export function checkEnvContract(rootDir: string): EnvContractReport {
  const templatePath = join(rootDir, ENV_TEMPLATE_PATH);
  if (!existsSync(templatePath)) throw new Error(`${ENV_TEMPLATE_PATH} is missing; the contract has no surface to check`);
  const published = parsePublishedNames(readFileSync(templatePath, 'utf8'));
  const docs = readDocsCorpus(rootDir);
  const code = readCodeCorpus(rootDir);
  const consumed = published.filter((name) => isNamedInDocs(name, code));
  const unconsumed = published.filter((name) => !consumed.includes(name));
  const documented = consumed.filter((name) => isNamedInDocs(name, docs));
  const undocumented = consumed.filter((name) => !documented.includes(name));
  const baseline = readBaseline(rootDir);
  const inScope = new Set(consumed);
  return {
    published,
    consumed,
    unconsumed,
    documented,
    undocumented,
    recorded: baseline.filter((name) => undocumented.includes(name)),
    newGaps: undocumented.filter((name) => !baseline.includes(name)),
    closedGaps: baseline.filter((name) => documented.includes(name)),
    staleBaseline: baseline.filter((name) => !inScope.has(name)),
  };
}

export function formatEnvContractReport(report: EnvContractReport): string {
  const lines = [
    `published ${report.published.length}, read by the code ${report.consumed.length}, `
      + `documented ${report.documented.length}, `
      + `${report.recorded.length} recorded gap${report.recorded.length === 1 ? '' : 's'}`,
  ];
  const section = (title: string, names: string[], hint: string) => {
    if (names.length === 0) return;
    lines.push('', `${title} (${names.length}): ${hint}`, ...names.map((name) => `  - ${name}`));
  };
  section('New gaps', report.newGaps, `name each in docs/ or README.md (${ENV_TEMPLATE_PATH} publishes them and the code reads them)`);
  section('Documented but still baselined', report.closedGaps, `run --update-baseline to drop them from ${ENV_CONTRACT_BASELINE_PATH}`);
  section('Baselined but no longer published or read', report.staleBaseline, 'run --update-baseline to drop the dead entries');
  return lines.join('\n');
}

export function writeBaseline(rootDir: string, undocumented: string[]): void {
  const body = `${JSON.stringify({ undocumented: [...undocumented] }, null, 2)}\n`;
  writeFileSync(join(rootDir, ENV_CONTRACT_BASELINE_PATH), body);
}

function main(argv: string[]): number {
  const rootDir = process.cwd();
  const report = checkEnvContract(rootDir);
  if (argv.includes('--update-baseline')) {
    if (report.newGaps.length > 0) {
      console.error(formatEnvContractReport(report));
      console.error(`\nRefusing to update ${ENV_CONTRACT_BASELINE_PATH}: it may only shrink, never accept new gaps.`);
      return 1;
    }
    writeBaseline(rootDir, report.recorded);
    console.log(`Recorded ${report.recorded.length} gap(s) in ${ENV_CONTRACT_BASELINE_PATH}.`);
    return 0;
  }
  console.log(formatEnvContractReport(report));
  if (report.unconsumed.length > 0) {
    console.log(
      `\nAdvice: ${report.unconsumed.length} published name(s) have no static reference in src or ui/src.`
      + ' Check for a dynamic read such as WA_RETENTION_<TABLE>_DELETE_DAYS before deleting the entry.',
    );
  }
  const failed = report.newGaps.length + report.closedGaps.length + report.staleBaseline.length;
  return failed === 0 ? 0 : 1;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
