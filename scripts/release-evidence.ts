// #229 (AC-34): the release-evidence generator. It binds evidence to one exact commit: the required
// checks on that commit, every open issue and pull request with its blocker bucket, whether the
// status facts are fresh, the rollback artifacts, and the pilot scope. It fails closed: an open item
// with no bucket, a required check that is not green, stale status facts, a missing rollback
// artifact, or a live claim without an approved pilot each make the bundle invalid. It never cuts a
// release and never signs off: the owner signs off by approving and merging the evidence PR.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { collectStatusFacts } from './status-facts';
import { verifyDocs } from './docs-verify';

export const BUCKETS = ['release-blocking', 'release-note-risk', 'deferred'] as const;
export type Bucket = (typeof BUCKETS)[number];

export interface OpenItem {
  number: number;
  kind: 'issue' | 'pr';
  title: string;
}

export interface ClassificationEntry {
  bucket: Bucket;
  reason: string;
}

export interface CheckResult {
  name: string;
  conclusion: string | null;
}

export interface ReleaseConfig {
  requiredChecks: string[];
  rollbackArtifacts: string[];
  /** Claims about live WhatsApp or provider behaviour. Each needs an approved pilot. */
  liveClaims: string[];
  pilot: { approved: boolean; evidence: string | null; scope: string };
}

export interface EvidenceInput {
  sha: string;
  generatedAt: string;
  openItems: OpenItem[];
  classification: Record<string, ClassificationEntry>;
  checks: CheckResult[];
  config: ReleaseConfig;
  statusFacts: { fresh: boolean; detail: string };
  artifactExists: (path: string) => boolean;
}

export interface EvidenceBundle {
  sha: string;
  generatedAt: string;
  items: Array<OpenItem & { bucket: Bucket | 'unclassified'; reason: string }>;
  checks: Array<{ name: string; conclusion: string }>;
  statusFacts: { fresh: boolean; detail: string };
  rollback: Array<{ path: string; present: boolean }>;
  pilot: ReleaseConfig['pilot'];
  liveClaims: string[];
  /** Entries for items that are no longer open: kept out of the bundle, listed for cleanup. */
  staleClassifications: number[];
  problems: string[];
  /** Valid evidence with no release-blocking item open. */
  releasable: boolean;
  signoff: string;
}

const SHA = /^[0-9a-f]{40}$/;

export function isClassificationEntry(value: unknown): value is ClassificationEntry {
  if (typeof value !== 'object' || value === null) return false;
  const bucket: unknown = Reflect.get(value, 'bucket');
  const reason: unknown = Reflect.get(value, 'reason');
  return typeof bucket === 'string' && (BUCKETS as readonly string[]).includes(bucket) && typeof reason === 'string' && reason.trim().length > 0;
}

export function buildEvidence(input: EvidenceInput): EvidenceBundle {
  const problems: string[] = [];
  if (!SHA.test(input.sha)) problems.push(`the candidate is not an exact 40-character commit: ${input.sha}`);

  const items = input.openItems
    .toSorted((a, b) => a.number - b.number)
    .map((item) => {
      const entry = input.classification[String(item.number)];
      if (!entry) problems.push(`#${item.number} (${item.kind}) is open and unclassified`);
      const bucket: Bucket | 'unclassified' = entry ? entry.bucket : 'unclassified';
      return { number: item.number, kind: item.kind, title: item.title, bucket, reason: entry ? entry.reason : '' };
    });
  const open = new Set(input.openItems.map((item) => String(item.number)));
  const staleClassifications = Object.keys(input.classification).filter((key) => !open.has(key)).map(Number).toSorted((a, b) => a - b);

  const checks = input.config.requiredChecks.map((name) => {
    const found = input.checks.filter((check) => check.name === name);
    const conclusion = found.length === 0 ? 'missing' : found.every((check) => check.conclusion === 'success') ? 'success' : (found.find((check) => check.conclusion !== 'success')?.conclusion ?? 'pending');
    if (conclusion !== 'success') problems.push(`required check "${name}" is ${conclusion} on ${input.sha}`);
    return { name, conclusion };
  });

  if (!input.statusFacts.fresh) problems.push(`status facts are stale: ${input.statusFacts.detail}`);

  const rollback = input.config.rollbackArtifacts.map((path) => ({ path, present: input.artifactExists(path) }));
  for (const artifact of rollback) if (!artifact.present) problems.push(`rollback artifact missing: ${artifact.path}`);

  if (input.config.liveClaims.length > 0 && !(input.config.pilot.approved && input.config.pilot.evidence)) {
    problems.push(`${input.config.liveClaims.length} live claim(s) need an approved live pilot with evidence`);
  }

  const blocking = items.filter((item) => item.bucket === 'release-blocking');
  return {
    sha: input.sha,
    generatedAt: input.generatedAt,
    items,
    checks,
    statusFacts: input.statusFacts,
    rollback,
    pilot: input.config.pilot,
    liveClaims: input.config.liveClaims,
    staleClassifications,
    problems,
    releasable: problems.length === 0 && blocking.length === 0,
    signoff: 'Pending: the owner signs off by approving and merging the pull request that carries this bundle. This generator never signs off and never releases.',
  };
}

// Titles and reasons come from GitHub: escape what markdown would read as table syntax or HTML.
function cell(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('|', '\\|').replaceAll('\n', ' ');
}

export function renderEvidenceMarkdown(bundle: EvidenceBundle): string {
  const verdict = bundle.problems.length > 0
    ? `Invalid evidence: ${bundle.problems.length} problem(s) below.`
    : bundle.releasable ? 'Valid evidence and no release-blocking item open.' : 'Valid evidence, but release-blocking items are open.';
  const lines = [
    `# Release evidence at ${bundle.sha.slice(0, 12)}`,
    '',
    `Commit \`${bundle.sha}\`, generated ${bundle.generatedAt} by \`bun run release:evidence\`.`,
    '',
    `**${verdict}**`,
    '',
    '## Problems',
    '',
    ...(bundle.problems.length > 0 ? bundle.problems.map((problem) => `- ${problem}`) : ['None.']),
    '',
    '## Required checks on this commit',
    '',
    '| Check | Result |',
    '| --- | --- |',
    ...bundle.checks.map((check) => `| ${cell(check.name)} | ${check.conclusion} |`),
    '',
    '## Open issues and pull requests',
    '',
    '| Item | Kind | Bucket | Reason |',
    '| --- | --- | --- | --- |',
    ...bundle.items.map((item) => `| #${item.number} ${cell(item.title)} | ${item.kind} | ${item.bucket} | ${cell(item.reason)} |`),
    '',
    '## Status facts',
    '',
    `${bundle.statusFacts.fresh ? 'Fresh' : 'Stale'}: ${bundle.statusFacts.detail}`,
    '',
    '## Rollback',
    '',
    ...bundle.rollback.map((artifact) => `- \`${artifact.path}\`: ${artifact.present ? 'present' : 'missing'}`),
    '',
    '## Pilot scope and live claims',
    '',
    `Pilot: ${bundle.pilot.scope} Approved: ${bundle.pilot.approved ? 'yes' : 'no'}.`,
    '',
    ...(bundle.liveClaims.length > 0 ? bundle.liveClaims.map((claim) => `- ${claim}`) : ['No live claims: this bundle is synthetic evidence only.']),
    '',
    '## Sign-off',
    '',
    bundle.signoff,
    '',
  ];
  if (bundle.staleClassifications.length > 0) {
    lines.push('## Classification entries for closed items', '', bundle.staleClassifications.map((number) => `#${number}`).join(', '), '');
  }
  return lines.join('\n');
}

// --- CLI ------------------------------------------------------------------

function gh(path: string): unknown {
  const result = spawnSync('gh', ['api', path], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`gh api ${path} failed: ${result.stderr.trim()}`);
  return JSON.parse(result.stdout);
}

function arrayOf(value: unknown, key?: string): unknown[] {
  const list: unknown = key && typeof value === 'object' && value !== null ? Reflect.get(value, key) : value;
  return Array.isArray(list) ? list : [];
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function parseConfig(value: unknown): ReleaseConfig {
  if (typeof value !== 'object' || value === null) throw new Error('release config is not an object');
  const strings = (key: string): string[] => arrayOf(value, key).filter((entry): entry is string => typeof entry === 'string');
  const pilot: unknown = Reflect.get(value, 'pilot');
  const approved = typeof pilot === 'object' && pilot !== null && Reflect.get(pilot, 'approved') === true;
  const evidence: unknown = typeof pilot === 'object' && pilot !== null ? Reflect.get(pilot, 'evidence') : null;
  const scope: unknown = typeof pilot === 'object' && pilot !== null ? Reflect.get(pilot, 'scope') : '';
  return {
    requiredChecks: strings('requiredChecks'),
    rollbackArtifacts: strings('rollbackArtifacts'),
    liveClaims: strings('liveClaims'),
    pilot: { approved, evidence: typeof evidence === 'string' ? evidence : null, scope: typeof scope === 'string' ? scope : '' },
  };
}

function main(argv: string[]): number {
  const root = resolve(import.meta.dir, '..');
  const flag = (name: string): string | undefined => {
    const index = argv.indexOf(name);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  const repo = process.env.GITHUB_REPOSITORY ?? 'imMamdouhaboammar/whatsapp-agent';
  const sha = flag('--sha') ?? spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', cwd: root }).stdout.trim();
  const out = resolve(flag('--out') ?? join(root, 'release-evidence'));

  const config = parseConfig(readJson(join(root, 'docs/release/release-config.json')));
  const rawClassification = readJson(join(root, 'docs/release/blocker-classification.json'));
  const classification: Record<string, ClassificationEntry> = {};
  const items: unknown = typeof rawClassification === 'object' && rawClassification !== null ? Reflect.get(rawClassification, 'items') : undefined;
  if (typeof items === 'object' && items !== null) {
    for (const [key, entry] of Object.entries(items)) if (isClassificationEntry(entry)) classification[key] = entry;
  }

  const openItems: OpenItem[] = [];
  for (let page = 1; page <= 10; page += 1) {
    const batch = arrayOf(gh(`repos/${repo}/issues?state=open&per_page=100&page=${page}`));
    for (const raw of batch) {
      if (typeof raw !== 'object' || raw === null) continue;
      const number: unknown = Reflect.get(raw, 'number');
      const title: unknown = Reflect.get(raw, 'title');
      if (typeof number !== 'number' || typeof title !== 'string') continue;
      openItems.push({ number, title, kind: Reflect.get(raw, 'pull_request') ? 'pr' : 'issue' });
    }
    if (batch.length < 100) break;
  }
  const checks = arrayOf(gh(`repos/${repo}/commits/${sha}/check-runs?per_page=100`), 'check_runs').flatMap((raw): CheckResult[] => {
    if (typeof raw !== 'object' || raw === null) return [];
    const name: unknown = Reflect.get(raw, 'name');
    const conclusion: unknown = Reflect.get(raw, 'conclusion');
    return typeof name === 'string' ? [{ name, conclusion: typeof conclusion === 'string' ? conclusion : null }] : [];
  });

  const report = verifyDocs(root, { facts: collectStatusFacts() });
  const stale = report.issues.filter((issue) => issue.kind === 'stale-status-facts' || issue.kind === 'missing-status-block');
  const statusFacts = { fresh: stale.length === 0, detail: stale.length === 0 ? 'docs/IMPLEMENTATION_STATUS.md matches the facts collected at this commit' : stale.map((issue) => issue.message).join('; ') };

  const bundle = buildEvidence({
    sha, generatedAt: new Date().toISOString(), openItems, classification, checks, config, statusFacts,
    artifactExists: (path) => existsSync(join(root, path)),
  });
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, `evidence-${sha.slice(0, 12)}.json`), `${JSON.stringify(bundle, null, 2)}\n`);
  writeFileSync(join(out, `evidence-${sha.slice(0, 12)}.md`), renderEvidenceMarkdown(bundle));
  console.log(renderEvidenceMarkdown(bundle).split('\n').slice(0, 5).join('\n'));
  console.log(`Written to ${out}`);
  return bundle.problems.length === 0 ? 0 : 1;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
