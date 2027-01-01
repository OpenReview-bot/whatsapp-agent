/**
 * Automated Post-Merge Guardian & Repository Audit Engine
 *
 * Runs automatically after every successful pull request merge (via GitHub Actions
 * and on-demand via CLI) to:
 * 1. Analyze merged PR metadata (title, body, author, commit, changed files).
 * 2. Classify PR type and evaluate risk level against sensitive repository domains:
 *    - auth_security (FL-003, FL-015, FL-018, FL-029, FL-038, FL-056)
 *    - baileys_whatsapp (FL-008, FL-038, FL-055, FL-057)
 *    - sqlite_migrations (FL-048, FL-070)
 *    - rate_limiting_sends (FL-051, FL-064, FL-067)
 *    - intent_moderator (FL-061, FL-066, FL-068, FL-069)
 *    - commercial_claims (FL-062)
 * 3. Audit failure lessons: detects if a bugfix/incident PR is missing a failure lesson
 *    in failure-lessons/ and optionally scaffolds a canonical 14-section draft.
 * 4. Audit repository hygiene invariants:
 *    - AGENTS.md strictly < 24 KB context budget (FL-054)
 *    - failure-lessons/lessons-index.md completeness & indexing
 *    - SQLite schema migration monotonicity (FL-070)
 *    - Merged branch pruning eligibility
 * 5. Output structured Markdown to GITHUB_STEP_SUMMARY, console, and PR comments.
 */

import { execFileSync } from 'node:child_process';
import { appendFileSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
}

export type PRType = 'fix' | 'feat' | 'refactor' | 'perf' | 'docs' | 'chore' | 'test' | 'ci' | 'security';
export type RiskLevel = 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW';

export type SensitiveDomainKey =
  | 'auth_security'
  | 'baileys_whatsapp'
  | 'sqlite_migrations'
  | 'rate_limiting_sends'
  | 'intent_moderator'
  | 'commercial_claims'
  | 'lifecycle_server';

export interface SensitiveDomainDefinition {
  readonly key: SensitiveDomainKey;
  readonly label: string;
  readonly risk: RiskLevel;
  readonly patterns: readonly (string | RegExp)[];
  readonly invariants: readonly string[];
  readonly description: string;
}

export const SENSITIVE_DOMAINS: readonly SensitiveDomainDefinition[] = [
  {
    key: 'auth_security',
    label: 'Authentication & Credentials Security',
    risk: 'CRITICAL',
    patterns: [
      /src\/security\//,
      /src\/auth\//,
      /src\/server\/dashboard-auth\.ts/,
      /src\/server\/supabase\.ts/,
      /ui\/src\/utils\/supabase\.ts/,
      /ui\/src\/components\/OwnerAccessGate\.tsx/,
    ],
    invariants: ['FL-003', 'FL-015', 'FL-018', 'FL-029', 'FL-038', 'FL-056'],
    description: 'Credential screening, session auth, Supabase tokens, and route access gates.',
  },
  {
    key: 'baileys_whatsapp',
    label: 'Baileys WhatsApp Transport & Protocol',
    risk: 'CRITICAL',
    patterns: [
      /patch-baileys\.mjs/,
      /src\/client\.ts/,
      /src\/transport\/whatsapp-socket\.ts/,
      /src\/baileys\//,
      /scripts\/baileys-watchdog\.ts/,
    ],
    invariants: ['FL-008', 'FL-038', 'FL-055', 'FL-057'],
    description: 'Socket lifecycle, offline batch message draining, session pairing, and protocol patches.',
  },
  {
    key: 'sqlite_migrations',
    label: 'SQLite Schema & Migrations Versioning',
    risk: 'CRITICAL',
    patterns: [
      /src\/persistence\/sqlite\//,
      /src\/domain\/schema-migrations\.ts/,
      /src\/domain\/db\.ts/,
      /src\/persistence\/sqlite\/migrations\.ts/,
    ],
    invariants: ['FL-048', 'FL-070'],
    description: 'Embedded SQLite persistence, schema migrations ledger, and DDL integrity.',
  },
  {
    key: 'rate_limiting_sends',
    label: 'Outbound Send Ledger & Rate Limiting',
    risk: 'HIGH',
    patterns: [
      /src\/domain\/send-ledger\.ts/,
      /src\/services\/send-ledger\.ts/,
      /src\/agent\/execution-queue\.ts/,
      /src\/agent\/executive-followup\.ts/,
      /src\/domain\/inbound-job-ledger\.ts/,
    ],
    invariants: ['FL-051', 'FL-064', 'FL-067'],
    description: 'Outbound message deduplication, rate-limit fencing (20/min), and deterministic logical IDs.',
  },
  {
    key: 'intent_moderator',
    label: 'Moderator Decision & Intent Classification',
    risk: 'HIGH',
    patterns: [
      /src\/router\//,
      /src\/moderator\//,
      /src\/ai\/moderator-.*\.ts/,
      /src\/ai\/policy-evaluator\.ts/,
      /src\/agent\/group-reply-gate\.ts/,
      /src\/agent\/conversation-coordinator\.ts/,
      /src\/agent\/conflict-mediator\.ts/,
    ],
    invariants: ['FL-061', 'FL-066', 'FL-068', 'FL-069'],
    description: 'Fail-closed intent decision contract, group chat pre-ingress gates, and staff domain isolation.',
  },
  {
    key: 'commercial_claims',
    label: 'Commercial Claims Verification & Pricing',
    risk: 'HIGH',
    patterns: [
      /src\/domain\/commercial-claims\.ts/,
      /src\/agent\/sales-agent\.ts/,
      /src\/domain\/catalog\.ts/,
    ],
    invariants: ['FL-062'],
    description: 'Deterministic customer pricing, discount verification, and unanchored claim prevention.',
  },
  {
    key: 'lifecycle_server',
    label: 'Server Lifecycle, Readiness & Transport',
    risk: 'MEDIUM',
    patterns: [
      /src\/server\/lifecycle\.ts/,
      /src\/server\/api\.ts/,
      /src\/server\/sse\.ts/,
      /src\/doctor\.ts/,
    ],
    invariants: ['FL-005', 'FL-052'],
    description: 'Graceful shutdown coalescence, readiness probes, and SSE subscriber boundaries.',
  },
];

export interface MergedPullRequest {
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly author: string;
  readonly mergedAt: string;
  readonly mergedCommitSha: string;
  readonly headRef: string;
  readonly baseRef: string;
  readonly labels: readonly string[];
  readonly htmlUrl: string;
  readonly changedFiles: readonly string[];
}

export interface SensitiveDomainMatch {
  readonly domain: SensitiveDomainKey;
  readonly label: string;
  readonly risk: RiskLevel;
  readonly matchedFiles: readonly string[];
  readonly invariants: readonly string[];
  readonly description: string;
}

export interface PRClassification {
  readonly type: PRType;
  readonly isBugFixOrIncident: boolean;
  readonly riskLevel: RiskLevel;
  readonly sensitiveDomainsTouched: readonly SensitiveDomainMatch[];
}

export interface FailureLessonAudit {
  readonly required: boolean;
  readonly found: boolean;
  readonly lessonId: string | null;
  readonly lessonFilePath: string | null;
  /** How the lesson was matched: the structured Origin PR field, or a legacy "PR #N" mention. */
  readonly foundDedupe?: 'origin' | 'legacy';
  readonly suggestedNextId: string;
  readonly suggestedSlug: string;
  readonly scaffoldMarkdown?: string;
  readonly indexEntrySnippet?: string;
  readonly agentsRuleSnippet?: string;
}

export interface AgentsMdAudit {
  readonly bytes: number;
  readonly maxBytes: number;
  readonly isUnderBudget: boolean;
  readonly percentageOfBudget: number;
  readonly warning: boolean;
}

export interface LessonsIndexAudit {
  readonly totalIndexed: number;
  readonly totalFiles: number;
  readonly missingIndexedFiles: readonly string[];
  readonly valid: boolean;
}

export interface SqliteMigrationsAudit {
  readonly valid: boolean;
  readonly errors: readonly string[];
}

export interface BranchPruningAudit {
  readonly headRef: string;
  readonly canPrune: boolean;
  readonly reason: string;
}

export interface RepositoryHygieneAudit {
  readonly agentsMd: AgentsMdAudit;
  readonly lessonsIndex: LessonsIndexAudit;
  readonly sqliteMigrations: SqliteMigrationsAudit;
  readonly branchPruning: BranchPruningAudit;
  readonly overallHealthy: boolean;
}

export interface PostMergeReport {
  readonly pr: MergedPullRequest;
  readonly classification: PRClassification;
  readonly failureLessonAudit: FailureLessonAudit;
  readonly hygieneAudit: RepositoryHygieneAudit;
  readonly summaryMarkdown: string;
  readonly overallStatus: 'SUCCESS' | 'WARNING' | 'FAILED';
}

export interface PostMergeOptions {
  readonly prNumber?: number;
  readonly eventPath?: string;
  readonly dryRun?: boolean;
  readonly scaffold?: boolean;
  readonly strict?: boolean;
  readonly postComment?: boolean;
  readonly projectRoot?: string;
  /** Read the named pull request from the API instead of auditing the checked-out commit. */
  readonly resolveFromApi?: boolean;
  readonly repo?: string;
  readonly token?: string;
  readonly fetchImpl?: ApiPullRequestOptions['fetchImpl'];
  /** Publish a scaffolded lesson as a pull request. Default true; `--no-pr` writes it only. */
  readonly openPr?: boolean;
}

/**
 * Returns project root directory.
 */
export function getProjectRoot(override?: string): string {
  return override ?? join(import.meta.dir, '..');
}

/**
 * Classifies PR type from title, body, and labels.
 */
export function classifyPrType(title: string, labels: readonly string[] = []): PRType {
  const lowerTitle = title.toLowerCase();
  const lowerLabels = labels.map((l) => l.toLowerCase());

  if (lowerLabels.some((l) => l.includes('security')) || lowerTitle.startsWith('sec:') || lowerTitle.startsWith('security:')) {
    return 'security';
  }
  if (lowerLabels.some((l) => l.includes('bug') || l.includes('fix')) || /^fix(\(.*\))?:|^hotfix(\(.*\))?:/i.test(title)) {
    return 'fix';
  }
  if (lowerLabels.some((l) => l.includes('feat') || l.includes('feature')) || /^feat(\(.*\))?:/i.test(title)) {
    return 'feat';
  }
  if (lowerLabels.some((l) => l.includes('perf') || l.includes('performance')) || /^perf(\(.*\))?:/i.test(title)) {
    return 'perf';
  }
  if (lowerLabels.some((l) => l.includes('refactor')) || /^refactor(\(.*\))?:/i.test(title)) {
    return 'refactor';
  }
  if (lowerLabels.some((l) => l.includes('docs') || l.includes('documentation')) || /^docs(\(.*\))?:/i.test(title)) {
    return 'docs';
  }
  if (lowerLabels.some((l) => l.includes('test')) || /^test(\(.*\))?:/i.test(title)) {
    return 'test';
  }
  if (lowerLabels.some((l) => l.includes('ci')) || /^ci(\(.*\))?:/i.test(title)) {
    return 'ci';
  }
  return 'chore';
}

/**
 * Detects whether the pull request addresses a bugfix, regression, or incident.
 */
/**
 * Noise PRs never require a lesson: release-please bumps, dependency-only
 * bumps, and the automation's own lesson PRs (which would loop forever).
 */
export function isExcludedFromLessonRequirement(
  title: string,
  labels: readonly string[] = [],
  headRef = ''
): boolean {
  if (headRef.startsWith('release-please--') || headRef.startsWith('chore/failure-lesson-')) return true;
  if (/^chore\(main\): release\b/i.test(title)) return true;
  if (/^(fix|chore|build)\(deps(-dev)?\):/i.test(title)) return true;
  return labels.some((l) => /^dependencies$/i.test(l.trim()));
}

export function isBugFixOrIncidentPR(
  title: string,
  body: string,
  labels: readonly string[] = [],
  headRef = ''
): boolean {
  if (isExcludedFromLessonRequirement(title, labels, headRef)) return false;
  const type = classifyPrType(title, labels);
  if (type === 'fix' || type === 'security') return true;

  // A label is the owner saying this is a bug or an incident; it outranks the title.
  if (labels.some((l) => /bug|fix|incident|regression|hotfix/i.test(l))) return true;

  // "Closes #123" / "Fixes #123" is the standard issue-closing line every pull request carries, so
  // it is not evidence of an incident. Removing it first is what keeps a feature out of the queue:
  // before this, 79 of 143 queued pull requests were `feat:` with no incident in them.
  const stripped = `${title}\n${body}`.toLowerCase()
    .replace(/\b(fixes|closes|resolves|fixed|closed|resolved)\s+#\d+/g, ' ');
  return /\b(regression|regressed|incident|outage|deadlock|crash|crash(ed|es)|flaky|data loss|silent failure|root cause|broke|broken)\b/.test(stripped);
}

/**
 * Evaluates touched files against known sensitive repository domains.
 */
export function matchSensitiveDomains(changedFiles: readonly string[]): SensitiveDomainMatch[] {
  const matches: SensitiveDomainMatch[] = [];

  for (const domain of SENSITIVE_DOMAINS) {
    const matchedFiles = changedFiles.filter((file) =>
      domain.patterns.some((pattern) => (typeof pattern === 'string' ? file.includes(pattern) : pattern.test(file)))
    );

    if (matchedFiles.length > 0) {
      matches.push({
        domain: domain.key,
        label: domain.label,
        risk: domain.risk,
        matchedFiles,
        invariants: domain.invariants,
        description: domain.description,
      });
    }
  }

  return matches;
}

/**
 * Calculates overall risk level from matched domains and PR classification.
 */
export function calculateRiskLevel(
  type: PRType,
  domainMatches: readonly SensitiveDomainMatch[],
  changedFiles: readonly string[]
): RiskLevel {
  if (domainMatches.some((m) => m.risk === 'CRITICAL')) return 'CRITICAL';
  if (domainMatches.some((m) => m.risk === 'HIGH')) return 'HIGH';

  if (type === 'fix' || type === 'feat' || type === 'refactor') {
    if (changedFiles.length > 15) return 'HIGH';
    return 'MEDIUM';
  }

  if (domainMatches.some((m) => m.risk === 'MEDIUM')) return 'MEDIUM';
  return 'LOW';
}

/**
 * Scans failure-lessons/ directory to check for an existing lesson matching the PR
 * or computes the next sequential ID and canonical 14-section draft.
 */
export function auditFailureLessons(
  pr: MergedPullRequest,
  classification: PRClassification,
  rootPath: string
): FailureLessonAudit {
  const lessonsDir = join(rootPath, 'failure-lessons');
  const required = classification.isBugFixOrIncident;

  let existingFiles: string[] = [];
  try {
    existingFiles = readdirSync(lessonsDir).filter((file) => /^\d{3}-.*\.md$/.test(file));
  } catch {
    existingFiles = [];
  }

  // Determine highest existing index
  let maxId = 0;
  for (const file of existingFiles) {
    const prefix = file.slice(0, 3);
    const num = Number.parseInt(prefix, 10);
    if (!Number.isNaN(num) && num > maxId) {
      maxId = num;
    }
  }

  const nextNum = maxId + 1;
  const suggestedNextId = `FL-${String(nextNum).padStart(3, '0')}`;
  const cleanTitleSlug = pr.title
    .toLowerCase()
    .replace(/^fix(\([^)]+\))?:\s*/, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 50);
  let suggestedSlug = `${String(nextNum).padStart(3, '0')}-${cleanTitleSlug || 'unnamed-incident'}.md`;
  // A slug collision must never overwrite an existing lesson.
  for (let suffix = 2; existingFiles.includes(suggestedSlug); suffix++) {
    suggestedSlug = `${String(nextNum).padStart(3, '0')}-${cleanTitleSlug || 'unnamed-incident'}-${suffix}.md`;
  }

  // Search if any existing lesson references this PR number
  let foundLessonId: string | null = null;
  let foundFilePath: string | null = null;
  let foundDedupe: 'origin' | 'legacy' | undefined;

  if (pr.number > 0) {
    // #385 follow-up: the origin PR is a structured field now. The old check matched any `#N` in a
    // lesson's prose, which cannot tell an issue number from a pull request number, so a lesson that
    // merely mentions "closes #1157" was read as covering PR 1157. The bare-number form is gone; a
    // legacy lesson that names the pull request as "PR #1157" still counts.
    const legacyRegex = new RegExp(`\\bPR\\s*#${pr.number}\\b`, 'i');
    let legacyMatch: { id: string; path: string } | undefined;

    for (const file of existingFiles) {
      try {
        const content = readFileSync(join(lessonsDir, file), 'utf8');
        const id = /^#\s*(FL-\d{3})/m.exec(content)?.[1] ?? `FL-${file.slice(0, 3)}`;
        const origin = /^-\s*\*\*Origin PR:\*\*\s*#(\d+)\s*$/m.exec(content);
        if (origin && Number(origin[1]) === pr.number) {
          foundLessonId = id;
          foundFilePath = `failure-lessons/${file}`;
          foundDedupe = 'origin';
          break;
        }
        if (!legacyMatch && legacyRegex.test(content)) {
          legacyMatch = { id, path: `failure-lessons/${file}` };
        }
      } catch {
        // Continue searching
      }
    }
    if (!foundLessonId && legacyMatch) {
      foundLessonId = legacyMatch.id;
      foundFilePath = legacyMatch.path;
      foundDedupe = 'legacy';
    }
  }

  const found = foundLessonId !== null;

  // If not found and required, build canonical 14-section template
  let scaffoldMarkdown: string | undefined;
  let indexEntrySnippet: string | undefined;
  let agentsRuleSnippet: string | undefined;

  if (!found && required) {
    const primaryFile = pr.changedFiles[0] ?? 'src/index.ts';
    const domainSummary = classification.sensitiveDomainsTouched.map((d) => d.label).join(', ') || 'Application Domain';
    const cleanTitle = pr.title.replace(/^(fix|hotfix|feat|chore|refactor)(\([^)]+\))?:\s*/i, '').trim();

    scaffoldMarkdown = [
      `# ${suggestedNextId}: ${cleanTitle}`,
      '',
      `- **Origin PR:** #${pr.number}`,
      `- **Merged commit:** \`${pr.mergedCommitSha || 'unknown'}\``,
      '',
      '## Context',
      `Identified in PR #${pr.number} (${pr.htmlUrl || 'local'}). Primary domain: ${domainSummary}.`,
      `Affected files: ${pr.changedFiles.slice(0, 5).map((f) => `\`${f}\``).join(', ')}.`,
      '',
      '## What happened',
      pr.body ? pr.body.slice(0, 1000).trim() : 'TODO(maintainer): describe the failure from the PR diff and review comments.',
      '',
      '## Observable symptom',
      'TODO(maintainer): the exact observable symptom, grounded in the PR evidence.',
      '',
      '## Impact',
      'TODO(maintainer): user/operator impact actually evidenced, not speculated.',
      '',
      '## Incorrect assumption',
      'TODO(maintainer): the assumption the old code made that turned out false.',
      '',
      '## Root cause',
      'TODO(maintainer): confirmed root cause with real file paths/symbols from the diff.',
      '',
      '## Why the architecture allowed it',
      'TODO(maintainer): which guard, contract, or test was missing.',
      '',
      '## Fix',
      `PR #${pr.number} changed: ${pr.changedFiles.slice(0, 5).map((f) => `\`${f}\``).join(', ') || 'no files recorded'}.`,
      'TODO(maintainer): what the change does to fix/prevent the failure.',
      '',
      '## Verification',
      ...pr.changedFiles.filter((f) => f.includes('test')).map((f) => `- \`${f}\``),
      ...(pr.changedFiles.filter((f) => f.includes('test')).length === 0
        ? ['TODO(maintainer): name the regression test added, or why none exists.'] : []),
      '',
      '## Prevention rule',
      'TODO(maintainer): one concrete rule a future change must obey.',
      '',
      '## Reusable lesson',
      'TODO(maintainer): the transferable invariant, in one or two sentences.',
      '',
      '## Related code',
      ...pr.changedFiles.slice(0, 5).map((f) => `- \`${f}\``),
      '',
      '## Related tests',
      ...pr.changedFiles.filter((f) => f.includes('test')).map((f) => `- \`${f}\``),
      ...(pr.changedFiles.filter((f) => f.includes('test')).length === 0 ? ['- TODO(maintainer): link the regression test.'] : []),
      '',
      '## Status',
      'Draft — scaffolded automatically on merge; root-cause sections await maintainer review.',
      '',
    ].join('\n');

    indexEntrySnippet = `| ${suggestedNextId} | [${cleanTitle}](${suggestedSlug}) | ${classification.sensitiveDomainsTouched[0]?.label ?? 'General'} | Draft — needs review | Check | \`${primaryFile}\` |`;
    agentsRuleSnippet = `- **${cleanTitle} (${suggestedNextId})**: When modifying ${primaryFile}, always enforce deterministic behavior and fail closed.`;
  }

  return {
    required,
    found,
    lessonId: foundLessonId,
    lessonFilePath: foundFilePath,
    ...(foundDedupe ? { foundDedupe } : {}),
    suggestedNextId,
    suggestedSlug,
    scaffoldMarkdown,
    indexEntrySnippet,
    agentsRuleSnippet,
  };
}

/**
 * Audits repository hygiene invariants:
 * - AGENTS.md size limit < 24 KB (FL-054)
 * - lessons-index.md table completeness
 * - SQLite schema migrations monotonicity (FL-070)
 * - Merged branch pruning eligibility
 */
export function auditRepositoryHygiene(pr: MergedPullRequest, rootPath: string): RepositoryHygieneAudit {
  // 1. AGENTS.md Budget Audit (FL-054)
  const agentsMdPath = join(rootPath, 'AGENTS.md');
  let agentsBytes = 0;
  try {
    const content = readFileSync(agentsMdPath);
    agentsBytes = content.byteLength;
  } catch {
    agentsBytes = 0;
  }

  const maxBytes = 24000;
  const isUnderBudget = agentsBytes < maxBytes;
  const percentageOfBudget = Number(((agentsBytes / maxBytes) * 100).toFixed(1));
  const warning = agentsBytes >= 23000;

  const agentsMd: AgentsMdAudit = {
    bytes: agentsBytes,
    maxBytes,
    isUnderBudget,
    percentageOfBudget,
    warning,
  };

  // 2. Lessons Index Audit
  const lessonsDir = join(rootPath, 'failure-lessons');
  const indexFilePath = join(lessonsDir, 'lessons-index.md');
  let totalIndexed = 0;
  let totalFiles = 0;
  const missingIndexedFiles: string[] = [];

  try {
    const lessonFiles = readdirSync(lessonsDir).filter((file) => /^\d{3}-.*\.md$/.test(file));
    totalFiles = lessonFiles.length;

    try {
      const indexContent = readFileSync(indexFilePath, 'utf8');
      for (const file of lessonFiles) {
        if (indexContent.includes(file)) {
          totalIndexed++;
        } else {
          missingIndexedFiles.push(file);
        }
      }
    } catch {
      // Ignore read errors
    }
  } catch {
    // failure-lessons dir doesn't exist
  }

  const lessonsIndex: LessonsIndexAudit = {
    totalIndexed,
    totalFiles,
    missingIndexedFiles,
    valid: missingIndexedFiles.length === 0,
  };

  // 3. SQLite Migrations Audit (FL-070)
  const sqliteMigrationErrors: string[] = [];
  const migrationsFilePath = join(rootPath, 'src/persistence/sqlite/migrations.ts');

  try {
    const migrationsCode = readFileSync(migrationsFilePath, 'utf8');
    if (!migrationsCode.includes('CREATE TABLE IF NOT EXISTS schema_migrations')) {
      sqliteMigrationErrors.push('src/persistence/sqlite/migrations.ts lacks canonical schema_migrations table definition');
    }
    if (!migrationsCode.includes('migration.version !== index + 1')) {
      sqliteMigrationErrors.push('src/persistence/sqlite/migrations.ts lacks strict consecutive monotonic validation');
    }
  } catch (err: unknown) {
    if (errorCode(err) !== 'ENOENT') {
      sqliteMigrationErrors.push(`Failed reading migrations file: ${String(err)}`);
    }
  }

  const sqliteMigrations: SqliteMigrationsAudit = {
    valid: sqliteMigrationErrors.length === 0,
    errors: sqliteMigrationErrors,
  };

  // 4. Branch Pruning Audit
  const canPrune = Boolean(pr.headRef && pr.headRef !== 'main' && pr.headRef !== 'master');
  const branchPruning: BranchPruningAudit = {
    headRef: pr.headRef,
    canPrune,
    reason: canPrune
      ? `Branch '${pr.headRef}' has been merged into '${pr.baseRef || 'main'}' and is eligible for deletion.`
      : `Branch '${pr.headRef || 'HEAD'}' cannot or should not be pruned.`,
  };

  const overallHealthy = isUnderBudget && lessonsIndex.valid && sqliteMigrations.valid;

  return {
    agentsMd,
    lessonsIndex,
    sqliteMigrations,
    branchPruning,
    overallHealthy,
  };
}

/**
 * Generates structured Markdown report for Step Summary, PR comment, and console output.
 */
export function generatePostMergeMarkdown(
  pr: MergedPullRequest,
  classification: PRClassification,
  lessonAudit: FailureLessonAudit,
  hygiene: RepositoryHygieneAudit
): string {
  const lines: string[] = [];

  const riskBadge =
    classification.riskLevel === 'CRITICAL'
      ? '🔴 **CRITICAL**'
      : classification.riskLevel === 'HIGH'
        ? '🟠 **HIGH**'
        : classification.riskLevel === 'MEDIUM'
          ? '🟡 **MEDIUM**'
          : '🟢 **LOW**';

  const prTypeLabel = classification.type.toUpperCase();

  lines.push(`## 🚀 Post-Merge Guardian: PR #${pr.number || 'N/A'}`);
  lines.push('');
  lines.push(`**Title:** ${pr.title}`);
  lines.push(
    `**Author:** @${pr.author || 'unknown'} | **Base:** \`${pr.baseRef || 'main'}\` ← **Head:** \`${pr.headRef || 'unknown'}\` | **Commit:** \`${pr.mergedCommitSha ? pr.mergedCommitSha.slice(0, 7) : 'HEAD'}\``
  );
  lines.push('');

  // 1. Classification Table
  lines.push('### 🛡️ Risk & Domain Classification');
  lines.push('');
  lines.push('| Dimension | Assessment | Details |');
  lines.push('|---|---|---|');
  lines.push(`| **PR Type** | \`${prTypeLabel}\` | ${classification.isBugFixOrIncident ? 'Identified as Bug Fix / Incident' : 'Standard Delivery'} |`);
  lines.push(`| **Risk Level** | ${riskBadge} | Evaluated across touched files & sensitive domains |`);

  if (classification.sensitiveDomainsTouched.length > 0) {
    const domainsList = classification.sensitiveDomainsTouched.map((d) => `**${d.label}** (${d.invariants.join(', ')})`).join('<br>');
    lines.push(`| **Sensitive Domains** | ${classification.sensitiveDomainsTouched.length} touched | ${domainsList} |`);
  } else {
    lines.push('| **Sensitive Domains** | 0 touched | No critical core paths modified |');
  }

  lines.push(`| **Changed Files** | \`${pr.changedFiles.length}\` files | ${pr.changedFiles.slice(0, 3).map((f) => `\`${f}\``).join(', ')}${pr.changedFiles.length > 3 ? '...' : ''} |`);
  lines.push('');

  // 2. Failure Lessons Audit
  lines.push('### 📚 Failure Lessons Audit');
  lines.push('');
  if (lessonAudit.found) {
    lines.push(`- ✅ **Documented:** Matching lesson \`${lessonAudit.lessonId}\` found at [${lessonAudit.lessonFilePath}](${lessonAudit.lessonFilePath}).`);
  } else if (!lessonAudit.required) {
    lines.push('- ℹ️ **Not Required:** This PR is not classified as a bugfix or incident (no failure lesson required).');
  } else {
    lines.push(`- ⚠️ **Missing Failure Lesson:** This PR addresses a bugfix/incident, but no corresponding file in \`failure-lessons/\` references PR #${pr.number}.`);
    lines.push(`- 💡 **Recommended Next Lesson:** \`${lessonAudit.suggestedNextId}\` (\`${lessonAudit.suggestedSlug}\`).`);
    if (lessonAudit.indexEntrySnippet) {
      lines.push('');
      lines.push('<details><summary><b>📋 Suggested failure-lessons/lessons-index.md entry</b></summary>');
      lines.push('');
      lines.push('```markdown');
      lines.push(lessonAudit.indexEntrySnippet);
      lines.push('```');
      lines.push('</details>');
    }
    if (lessonAudit.agentsRuleSnippet) {
      lines.push('');
      lines.push('<details><summary><b>📝 Suggested AGENTS.md 1-sentence prevention rule</b></summary>');
      lines.push('');
      lines.push('```markdown');
      lines.push(lessonAudit.agentsRuleSnippet);
      lines.push('```');
      lines.push('</details>');
    }
  }
  lines.push('');

  // 3. Repository Hygiene Audit
  lines.push('### 🏥 Repository Hygiene Invariants');
  lines.push('');
  lines.push('| Hygiene Invariant | Status | Budget / Details |');
  lines.push('|---|---|---|');

  // AGENTS.md Budget
  const agentsStatus = hygiene.agentsMd.isUnderBudget
    ? (hygiene.agentsMd.warning ? '⚠️ Approaching' : '✅ Pass')
    : '❌ EXCEEDED';
  lines.push(
    `| **AGENTS.md Context Budget (FL-054)** | ${agentsStatus} | ${hygiene.agentsMd.bytes.toLocaleString()} / ${hygiene.agentsMd.maxBytes.toLocaleString()} bytes (${hygiene.agentsMd.percentageOfBudget}%) |`
  );

  // Lessons Index Completeness
  const indexStatus = hygiene.lessonsIndex.valid ? '✅ Pass' : '❌ Incomplete';
  const indexDetails = hygiene.lessonsIndex.valid
    ? `All ${hygiene.lessonsIndex.totalFiles} lessons indexed`
    : `${hygiene.lessonsIndex.missingIndexedFiles.length} unindexed: ${hygiene.lessonsIndex.missingIndexedFiles.join(', ')}`;
  lines.push(`| **Lessons Index Completeness** | ${indexStatus} | ${indexDetails} |`);

  // SQLite Migrations
  const sqliteStatus = hygiene.sqliteMigrations.valid ? '✅ Pass' : '❌ Broken';
  const sqliteDetails = hygiene.sqliteMigrations.valid
    ? 'Monotonic integer versioning verified (FL-070)'
    : hygiene.sqliteMigrations.errors.join('; ');
  lines.push(`| **SQLite Migrations Ledger** | ${sqliteStatus} | ${sqliteDetails} |`);

  // Branch Pruning
  const pruneStatus = hygiene.branchPruning.canPrune ? '✂️ Eligible' : 'ℹ️ Retained';
  lines.push(`| **Branch Pruning** | ${pruneStatus} | ${hygiene.branchPruning.reason} |`);
  lines.push('');

  if (hygiene.branchPruning.canPrune) {
    lines.push('```bash');
    lines.push(`# Cleanup local and remote tracking branches`);
    lines.push(`git branch -d ${hygiene.branchPruning.headRef}`);
    lines.push(`git push origin --delete ${hygiene.branchPruning.headRef}`);
    lines.push('```');
    lines.push('');
  }

  return lines.join('\n');
}

/**
 * Reads merged pull request metadata from GitHub Actions event JSON or local git log.
 */
export function resolveMergedPullRequest(options: PostMergeOptions = {}): MergedPullRequest {
  const root = getProjectRoot(options.projectRoot);
  let resolvedPrNumber = options.prNumber;

  // 1. Check if event path provided or in process.env
  const eventPath = options.eventPath || process.env.GITHUB_EVENT_PATH;
  if (eventPath) {
    try {
      const eventJson = JSON.parse(readFileSync(eventPath, 'utf8'));

      if (eventJson.pull_request) {
        const pr = eventJson.pull_request;
        const labels = Array.isArray(pr.labels)
          ? pr.labels.map((l: unknown) => (typeof l === 'object' && l !== null && 'name' in l ? String(l.name) : String(l)))
          : [];

        // Attempt resolving changed files from git or event
        const changedFiles = resolveChangedFiles(root, pr.base?.ref, pr.head?.sha || pr.merge_commit_sha);

        return {
          number: Number(pr.number) || 0,
          title: String(pr.title || ''),
          body: String(pr.body || ''),
          author: String(pr.user?.login || 'unknown'),
          mergedAt: String(pr.merged_at || new Date().toISOString()),
          mergedCommitSha: String(pr.merge_commit_sha || pr.head?.sha || ''),
          headRef: String(pr.head?.ref || ''),
          baseRef: String(pr.base?.ref || 'main'),
          labels,
          htmlUrl: String(pr.html_url || ''),
          changedFiles,
        };
      }

      // If workflow_dispatch with pr_number input
      if (eventJson.inputs?.pr_number) {
        resolvedPrNumber = Number(eventJson.inputs.pr_number);
      }
    } catch (err) {
      console.warn(`[post-merge] Warning: could not parse GITHUB_EVENT_PATH: ${String(err)}`);
    }
  }

  // 2. Fallback to local git commit inspection
  try {
    const commitSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
    const commitSubject = execFileSync('git', ['log', '-1', '--pretty=format:%s'], { cwd: root, encoding: 'utf8' }).trim();
    const commitBody = execFileSync('git', ['log', '-1', '--pretty=format:%b'], { cwd: root, encoding: 'utf8' }).trim();

    // Extract PR number from merge commit message like:
    // "Merge pull request #380 from..." or "fix(auth): fix token leak (#380)"
    let prNumber = resolvedPrNumber ?? 0;
    if (!prNumber) {
      const match = /(?:Merge pull request #|#|\(#)(\d+)\)?/i.exec(`${commitSubject} ${commitBody}`);
      if (match?.[1]) {
        prNumber = Number.parseInt(match[1], 10);
      }
    }

    let headRef = '';
    try {
      headRef = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
    } catch {
      headRef = 'unknown';
    }

    const changedFiles = resolveChangedFiles(root, 'HEAD~1', 'HEAD');

    return {
      number: prNumber,
      title: commitSubject,
      body: commitBody,
      author: process.env.GITHUB_ACTOR || 'local-developer',
      mergedAt: new Date().toISOString(),
      mergedCommitSha: commitSha,
      headRef,
      baseRef: 'main',
      labels: [],
      htmlUrl: prNumber > 0 && process.env.GITHUB_REPOSITORY ? `https://github.com/${process.env.GITHUB_REPOSITORY}/pull/${prNumber}` : '',
      changedFiles,
    };
  } catch {
    // Return empty mock PR if git is not available
    return {
      number: options.prNumber ?? 0,
      title: 'Manual post-merge audit run',
      body: '',
      author: 'system',
      mergedAt: new Date().toISOString(),
      mergedCommitSha: '0000000',
      headRef: 'unknown',
      baseRef: 'main',
      labels: [],
      htmlUrl: '',
      changedFiles: [],
    };
  }
}

export interface LessonPublishPlan {
  readonly branch: string;
  readonly file: string;
  readonly files: readonly string[];
  readonly title: string;
  readonly body: string;
  readonly commitMessage: string;
}

/** The branch, commit and pull request body for one scaffolded lesson. Pure, so it can be asserted. */
export function planLessonPublish(pr: MergedPullRequest, lessonFile: string): LessonPublishPlan {
  const branch = `chore/failure-lesson-pr-${pr.number}`;
  return {
    branch,
    file: lessonFile,
    files: [lessonFile, 'failure-lessons/README.md', 'failure-lessons/lessons-index.md'],
    title: `docs(failure-lessons): add lesson for PR #${pr.number}`,
    commitMessage: `docs(failure-lessons): add lesson for PR #${pr.number}`,
    body: [
      `Adds the failure lesson drafted by the Post-Merge Guardian for PR #${pr.number}.`,
      '',
      `- Origin PR: #${pr.number}`,
      `- Merge commit: \`${pr.mergedCommitSha || 'unknown'}\``,
      `- File: \`${lessonFile}\``,
      '',
      'The draft is a scaffold: the root cause, the fix and the verification still need a human or a',
      'follow-up backfill pass before this is merged. Nothing here was pushed to `main`.',
    ].join('\n'),
  };
}

async function createPullRequest(
  input: { repo: string; token: string; title: string; body: string; head: string; base: string },
  fetchImpl?: ApiPullRequestOptions['fetchImpl'],
): Promise<string> {
  const doFetch = fetchImpl ?? ((url: string, init: { method?: string; headers: Record<string, string>; body?: string }) => fetch(url, init));
  // Creating a pull request is a POST with a JSON body; a bare GET on this
  // endpoint lists pull requests and creates nothing.
  const response = await doFetch(`${GITHUB_API}/repos/${input.repo}/pulls`, {
    method: 'POST',
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${input.token}`,
      'content-type': 'application/json',
      'user-agent': 'whatsapp-agent-post-merge',
    },
    body: JSON.stringify({ title: input.title, body: input.body, head: input.head, base: input.base }),
  });
  if (!response.ok) {
    throw new Error(`post-merge: GitHub returned ${response.status} opening the lesson pull request`);
  }
  return textOf(recordOf(await response.json()).html_url);
}

export interface PublishDeps {
  readonly run: (command: string, args: readonly string[]) => void;
  readonly openPullRequest: (input: { repo: string; token: string; title: string; body: string; head: string; base: string }) => Promise<string>;
}

/**
 * #385 follow-up: the scaffold is a real artifact now.
 *
 * The old path wrote the draft into the runner's checkout and threw it away when the job ended, so
 * 601 runs produced zero lessons. This commits it to a branch and opens a pull request from it. It
 * never pushes to `main`; a failure at any step throws, so the job goes red instead of quietly
 * discarding the draft.
 */
export async function publishScaffoldedLesson(
  plan: LessonPublishPlan,
  deps: PublishDeps,
  options: { repo: string; token: string; base?: string },
): Promise<string> {
  deps.run('git', ['checkout', '-b', plan.branch]);
  deps.run('git', ['add', ...plan.files]);
  deps.run('git', ['-c', 'user.name=github-actions[bot]', '-c', 'user.email=41898282+github-actions[bot]@users.noreply.github.com', 'commit', '-m', plan.commitMessage]);
  deps.run('git', ['push', 'origin', `HEAD:refs/heads/${plan.branch}`]);
  return deps.openPullRequest({
    repo: options.repo,
    token: options.token,
    title: plan.title,
    body: plan.body,
    head: plan.branch,
    base: options.base ?? 'main',
  });
}

/** Copies an unknown object into a plain record without an `any` assertion. */
function recordOf(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) out[key] = entry;
  return out;
}

const textOf = (value: unknown): string => (typeof value === 'string' ? value : '');
const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

export interface ApiPullRequestOptions {
  readonly number: number;
  /** `owner/name`; defaults to GITHUB_REPOSITORY. */
  readonly repo?: string;
  /** Defaults to GITHUB_TOKEN, then GH_TOKEN. */
  readonly token?: string;
  readonly fetchImpl?: (url: string, init: { method?: string; headers: Record<string, string>; body?: string }) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;
}

const GITHUB_API = 'https://api.github.com';
const FILES_PAGE_SIZE = 100;
const FILES_MAX_PAGES = 3;

/**
 * #385 follow-up: the pull request a run names, read from the API.
 *
 * The dispatch path used to keep the number and then audit `HEAD~1..HEAD`, so `--pr 1157` reported
 * whatever the checked-out commit happened to be. This resolves the real title, body, labels,
 * merge commit and changed files, and it fails loudly rather than guessing when it cannot.
 */
export async function resolvePullRequestFromApi(options: ApiPullRequestOptions): Promise<MergedPullRequest> {
  if (!Number.isInteger(options.number) || options.number <= 0) {
    throw new Error('post-merge: --pr needs a positive pull request number');
  }
  const repo = options.repo ?? process.env.GITHUB_REPOSITORY ?? '';
  if (!repo.includes('/')) {
    throw new Error('post-merge: --pr needs GITHUB_REPOSITORY (owner/name) to read the pull request');
  }
  const token = options.token ?? process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN ?? '';
  if (!token) {
    throw new Error('post-merge: --pr needs GITHUB_TOKEN; refusing to audit whatever commit is checked out instead');
  }
  const doFetch = options.fetchImpl ?? ((url: string, init: { method?: string; headers: Record<string, string>; body?: string }) => fetch(url, init));
  const headers = { accept: 'application/vnd.github+json', authorization: `Bearer ${token}`, 'user-agent': 'whatsapp-agent-post-merge' };

  const pullResponse = await doFetch(`${GITHUB_API}/repos/${repo}/pulls/${options.number}`, { headers });
  if (!pullResponse.ok) {
    throw new Error(`post-merge: GitHub returned ${pullResponse.status} reading ${repo}#${options.number}`);
  }
  const pull = recordOf(await pullResponse.json());

  const changedFiles: string[] = [];
  for (let page = 1; page <= FILES_MAX_PAGES; page += 1) {
    const filesResponse = await doFetch(`${GITHUB_API}/repos/${repo}/pulls/${options.number}/files?per_page=${FILES_PAGE_SIZE}&page=${page}`, { headers });
    if (!filesResponse.ok) {
      throw new Error(`post-merge: GitHub returned ${filesResponse.status} listing the files of ${repo}#${options.number}`);
    }
    const batch = listOf(await filesResponse.json()).map((entry) => textOf(recordOf(entry).filename)).filter(Boolean);
    changedFiles.push(...batch);
    if (batch.length < FILES_PAGE_SIZE) break;
  }

  return {
    number: Number(pull.number) || options.number,
    title: textOf(pull.title),
    body: textOf(pull.body),
    author: textOf(recordOf(pull.user).login) || 'unknown',
    mergedAt: textOf(pull.merged_at),
    mergedCommitSha: textOf(pull.merge_commit_sha),
    headRef: textOf(recordOf(pull.head).ref),
    baseRef: textOf(recordOf(pull.base).ref) || 'main',
    labels: listOf(pull.labels).map((label) => textOf(recordOf(label).name)).filter(Boolean),
    htmlUrl: textOf(pull.html_url),
    changedFiles,
  };
}

/**
 * Resolves list of changed files between base and head or from last commit.
 */
export function resolveChangedFiles(root: string, base?: string, head?: string): string[] {
  try {
    if (base && head) {
      const output = execFileSync('git', ['diff', '--name-only', `${base}...${head}`], {
        cwd: root,
        encoding: 'utf8',
      }).trim();
      if (output) return output.split('\n').map((f) => f.trim()).filter(Boolean);
    }
  } catch {
    // Fallback to diff against HEAD~1
  }

  try {
    const output = execFileSync('git', ['diff', '--name-only', 'HEAD~1', 'HEAD'], {
      cwd: root,
      encoding: 'utf8',
    }).trim();
    if (output) return output.split('\n').map((f) => f.trim()).filter(Boolean);
  } catch {
    // Fallback to empty list
  }

  return [];
}

/**
 * Main execution entry point for post-merge script.
 */
export async function runPostMerge(options: PostMergeOptions = {}): Promise<PostMergeReport> {
  const root = getProjectRoot(options.projectRoot);
  // A run that names a pull request audits that pull request, or fails. It never falls back to the
  // checked-out commit, which is what made `--pr 1157` report an unrelated diff.
  const pr = options.resolveFromApi && options.prNumber
    ? await resolvePullRequestFromApi({
        number: options.prNumber,
        ...(options.repo ? { repo: options.repo } : {}),
        ...(options.token ? { token: options.token } : {}),
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      })
    : resolveMergedPullRequest(options);

  // 1. Classification
  const type = classifyPrType(pr.title, pr.labels);
  const isBugFixOrIncident = isBugFixOrIncidentPR(pr.title, pr.body, pr.labels, pr.headRef);
  const sensitiveDomainsTouched = matchSensitiveDomains(pr.changedFiles);
  const riskLevel = calculateRiskLevel(type, sensitiveDomainsTouched, pr.changedFiles);

  const classification: PRClassification = {
    type,
    isBugFixOrIncident,
    riskLevel,
    sensitiveDomainsTouched,
  };

  // 2. Failure Lesson Audit
  const failureLessonAudit = auditFailureLessons(pr, classification, root);

  // Scaffold if requested and required. The draft is written, then published on a branch as a pull
  // request; a run that cannot publish fails loudly instead of writing into a checkout that dies with
  // the job.
  if (options.scaffold && !options.dryRun && failureLessonAudit.scaffoldMarkdown && !failureLessonAudit.found) {
    const lessonFile = `failure-lessons/${failureLessonAudit.suggestedSlug}`;
    writeFileSync(join(root, lessonFile), failureLessonAudit.scaffoldMarkdown, { encoding: 'utf8', flag: 'wx' });
    console.log(`[post-merge] ✍️ Wrote failure lesson draft: ${lessonFile}`);
    const cleanTitle = pr.title.replace(/^(fix|hotfix|feat|chore|refactor)(\([^)]+\))?:\s*/i, '').trim();
    const readmePath = join(root, 'failure-lessons', 'README.md');
    try { if (!readFileSync(readmePath, 'utf8').includes(failureLessonAudit.suggestedSlug)) appendFileSync(readmePath, `- [${failureLessonAudit.suggestedSlug}](${failureLessonAudit.suggestedSlug}) - ${cleanTitle}.\n`, 'utf8'); } catch (err: unknown) { if (errorCode(err) !== 'ENOENT') throw err; }
    const indexPath = join(root, 'failure-lessons', 'lessons-index.md');
    if (failureLessonAudit.indexEntrySnippet) {
      try {
        const indexContent = readFileSync(indexPath, 'utf8');
        if (!indexContent.includes(failureLessonAudit.suggestedSlug)) {
          const lines = indexContent.split('\n');
          let lastRow = -1; lines.forEach((line, i) => { if (/^\| FL-\d{3} \|/.test(line)) lastRow = i; });
          if (lastRow >= 0) { lines.splice(lastRow + 1, 0, failureLessonAudit.indexEntrySnippet); writeFileSync(indexPath, lines.join('\n'), 'utf8'); }
        }
      } catch (err: unknown) { if (errorCode(err) !== 'ENOENT') throw err; }
    }
    if (options.openPr !== false) {
      const repo = options.repo ?? process.env.GITHUB_REPOSITORY ?? '';
      const token = options.token ?? process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN ?? '';
      if (!repo.includes('/') || !token) {
        throw new Error('post-merge: --scaffold needs GITHUB_REPOSITORY and GITHUB_TOKEN to open the lesson pull request; the draft was written and nothing was pushed');
      }
      const url = await publishScaffoldedLesson(planLessonPublish(pr, lessonFile), {
        run: (command, args) => { execFileSync(command, [...args], { cwd: root, stdio: 'pipe' }); },
        openPullRequest: (input) => createPullRequest(input, options.fetchImpl),
      }, { repo, token });
      console.log(`[post-merge] 🔗 Opened the lesson pull request: ${url}`);
    }
  }

  // 3. Repository Hygiene Audit
  const hygieneAudit = auditRepositoryHygiene(pr, root);

  // 4. Generate Markdown
  const summaryMarkdown = generatePostMergeMarkdown(pr, classification, failureLessonAudit, hygieneAudit);

  // Determine overall status
  let overallStatus: 'SUCCESS' | 'WARNING' | 'FAILED' = 'SUCCESS';
  if (!hygieneAudit.overallHealthy) {
    overallStatus = 'FAILED';
  } else if (!failureLessonAudit.found && failureLessonAudit.required) {
    overallStatus = 'WARNING';
  } else if (hygieneAudit.agentsMd.warning) {
    overallStatus = 'WARNING';
  }

  // 5. Output to GITHUB_STEP_SUMMARY if available
  const stepSummaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (stepSummaryPath) {
    try {
      appendFileSync(stepSummaryPath, `\n\n${summaryMarkdown}\n`, 'utf8');
      console.log('[post-merge] ✅ Appended report to GITHUB_STEP_SUMMARY.');
    } catch (err: unknown) {
      if (errorCode(err) !== 'ENOENT') {
        console.warn(`[post-merge] Warning: failed appending to GITHUB_STEP_SUMMARY: ${String(err)}`);
      }
    }
  }

  // 6. Optional: Post PR comment via GitHub CLI
  if (
    options.postComment &&
    !options.dryRun &&
    (process.env.GITHUB_TOKEN || process.env.GH_TOKEN) &&
    process.env.GITHUB_REPOSITORY &&
    pr.number > 0
  ) {
    try {
      execFileSync(
        'gh',
        [
          'pr',
          'comment',
          String(pr.number),
          '--repo',
          process.env.GITHUB_REPOSITORY,
          '--body',
          summaryMarkdown,
        ],
        {
          env: {
            ...process.env,
            GH_TOKEN: process.env.GH_TOKEN || process.env.GITHUB_TOKEN,
          },
          stdio: 'pipe',
        }
      );
      console.log(`[post-merge] 💬 Successfully posted report comment to PR #${pr.number} via gh CLI.`);
    } catch (err) {
      throw new Error(`[post-merge] failed posting PR comment to #${pr.number}`, { cause: err });
    }
  }

  return {
    pr,
    classification,
    failureLessonAudit,
    hygieneAudit,
    summaryMarkdown,
    overallStatus,
  };
}

export interface CliArgs extends PostMergeOptions {
  readonly backfill: readonly number[];
}

const CLI_USAGE =
  'Usage: bun run scripts/post-merge.ts [--pr <number>] [--backfill <n,n,...>] [--scaffold] [--no-pr] [--dry-run] [--strict] [--post-comment] [--event-path <path>]';

/** Parses CLI args; unknown flags or bad numbers are a hard error, never ignored. */
export function parseCliArgs(args: readonly string[]): CliArgs {
  const parsed: { -readonly [K in keyof CliArgs]: CliArgs[K] } = { backfill: [] };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    switch (arg) {
      case '--dry-run': parsed.dryRun = true; break;
      case '--scaffold': parsed.scaffold = true; break;
      case '--strict': parsed.strict = true; break;
      case '--post-comment': parsed.postComment = true; break;
      case '--no-pr': parsed.openPr = false; break;
      case '--pr': {
        const raw = args[++i];
        const n = raw === undefined ? Number.NaN : Number.parseInt(raw, 10);
        if (!Number.isInteger(n) || n <= 0 || String(n) !== raw) {
          throw new Error(`[post-merge] invalid --pr value: ${String(raw)}\n${CLI_USAGE}`);
        }
        parsed.prNumber = n;
        break;
      }
      case '--backfill': {
        const raw = args[++i];
        const numbers = (raw ?? '').split(',').map((part) => Number.parseInt(part.trim(), 10));
        if (!raw || numbers.some((n) => !Number.isInteger(n) || n <= 0)) {
          throw new Error(`[post-merge] invalid --backfill value: ${String(raw)}\n${CLI_USAGE}`);
        }
        parsed.backfill = numbers;
        break;
      }
      case '--event-path': {
        const raw = args[++i];
        if (!raw) throw new Error(`[post-merge] --event-path needs a value\n${CLI_USAGE}`);
        parsed.eventPath = raw;
        break;
      }
      default:
        throw new Error(`[post-merge] unknown argument: ${String(arg)}\n${CLI_USAGE}`);
    }
  }
  return parsed;
}

/**
 * CLI Entry point
 */
if (import.meta.main) {
  async function main(): Promise<void> {
    const { backfill, ...options } = parseCliArgs(process.argv.slice(2));
    const targets = backfill.length > 0 ? backfill : [options.prNumber];
    let exitCode = 0;
    for (const prNumber of targets) {
      const report = await runPostMerge({
        ...options,
        prNumber,
        scaffold: options.scaffold || backfill.length > 0,
        // Naming a pull request means auditing that pull request; the resolver
        // throws rather than falling back to the checked-out commit.
        ...(prNumber !== undefined ? { resolveFromApi: true } : {}),
      });
      console.log(report.summaryMarkdown);
      if (options.strict && report.overallStatus !== 'SUCCESS') {
        console.error(`[post-merge] ❌ Strict mode: PR #${report.pr.number} status ${report.overallStatus}.`);
        exitCode = 1;
      }
    }
    if (exitCode !== 0) process.exit(exitCode);
  }

  main().catch((err: unknown) => {
    console.error('[post-merge] Fatal error during post-merge execution:', err);
    process.exit(1);
  });
}
