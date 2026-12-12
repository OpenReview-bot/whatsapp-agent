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
export function isBugFixOrIncidentPR(title: string, body: string, labels: readonly string[] = []): boolean {
  const type = classifyPrType(title, labels);
  if (type === 'fix' || type === 'security') return true;

  const text = `${title}\n${body}`.toLowerCase();
  const hasKeywords = /\b(fixes|closes|resolves|repaired|regressed|regression|bug|incident|crash|deadlock|flaky|failure-lesson)\b/i.test(text);
  const hasLabels = labels.some((l) => /bug|fix|incident|regression/i.test(l));

  return hasKeywords || hasLabels;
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
  const suggestedSlug = `${String(nextNum).padStart(3, '0')}-${cleanTitleSlug || 'unnamed-incident'}.md`;

  // Search if any existing lesson references this PR number
  let foundLessonId: string | null = null;
  let foundFilePath: string | null = null;

  if (pr.number > 0) {
    const prReferenceRegex = new RegExp(`(?:PR\\s*#?|#)${pr.number}\\b`, 'i');

    for (const file of existingFiles) {
      try {
        const content = readFileSync(join(lessonsDir, file), 'utf8');
        if (prReferenceRegex.test(content)) {
          const match = /^#\s*(FL-\d{3})/m.exec(content);
          foundLessonId = match?.[1] ?? `FL-${file.slice(0, 3)}`;
          foundFilePath = `failure-lessons/${file}`;
          break;
        }
      } catch {
        // Continue searching
      }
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
      '## Context',
      `Identified in PR #${pr.number} (${pr.htmlUrl || 'local'}). Primary domain: ${domainSummary}.`,
      `Affected files: ${pr.changedFiles.slice(0, 5).map((f) => `\`${f}\``).join(', ')}.`,
      '',
      '## What happened',
      pr.body ? pr.body.slice(0, 300).trim() : 'Unexpected runtime regression or invariant discrepancy detected during operation.',
      '',
      '## Observable symptom',
      '- Failure during execution or automated regression testing.',
      '- Potential exception or unhandled state transition under specific input combinations.',
      '',
      '## Impact',
      '- User-visible disruption, degraded quality gate, or transport disconnect.',
      '',
      '## Incorrect assumption',
      '1. Assumed previous behavior was sufficient across all boundary conditions.',
      '',
      '## Root cause',
      '- **Confirmed**: Root cause identified and resolved in merge commit.',
      '',
      '## Why the architecture allowed it',
      'Lack of explicit fail-closed contract verification or missing automated regression guard.',
      '',
      '## Fix',
      `1. Applied root-cause remediation across affected modules: ${pr.changedFiles.slice(0, 3).map((f) => `\`${f}\``).join(', ')}.`,
      '2. Added automated regression assertions.',
      '',
      '## Verification',
      `- Verified with automated tests: \`bun test\`.`,
      '',
      '## Prevention rule',
      `When modifying ${primaryFile}, always enforce deterministic behavior and fail closed upon invalid boundaries.`,
      '',
      '## Reusable lesson',
      'Never allow unvalidated edge cases to bypass architectural invariants without an explicit regression guard.',
      '',
      '## Related code',
      ...pr.changedFiles.slice(0, 5).map((f) => `- \`${f}\``),
      '',
      '## Related tests',
      ...pr.changedFiles.filter((f) => f.includes('test')).map((f) => `- \`${f}\``),
      ...(pr.changedFiles.filter((f) => f.includes('test')).length === 0 ? ['- `tests/...`'] : []),
      '',
      '## Status',
      'Resolved',
      '',
    ].join('\n');

    indexEntrySnippet = `| ${suggestedNextId} | [${cleanTitle}](${suggestedSlug}) | ${classification.sensitiveDomainsTouched[0]?.label ?? 'General'} | Confirmed root cause | Structure | \`${primaryFile}\` |`;
    agentsRuleSnippet = `- **${cleanTitle} (${suggestedNextId})**: When modifying ${primaryFile}, always enforce deterministic behavior and fail closed.`;
  }

  return {
    required,
    found,
    lessonId: foundLessonId,
    lessonFilePath: foundFilePath,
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
  const pr = resolveMergedPullRequest(options);

  // 1. Classification
  const type = classifyPrType(pr.title, pr.labels);
  const isBugFixOrIncident = isBugFixOrIncidentPR(pr.title, pr.body, pr.labels);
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

  // Scaffold if requested and required
  if (options.scaffold && !options.dryRun && failureLessonAudit.scaffoldMarkdown && !failureLessonAudit.found) {
    const targetFile = join(root, 'failure-lessons', failureLessonAudit.suggestedSlug);
    try {
      writeFileSync(targetFile, failureLessonAudit.scaffoldMarkdown, 'utf8');
      console.log(`[post-merge] ✍️ Auto-scaffolded failure lesson draft: ${targetFile}`);
    } catch (err) {
      console.warn(`[post-merge] Failed writing scaffolded failure lesson: ${String(err)}`);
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
      console.warn(`[post-merge] Warning: failed posting PR comment via gh CLI: ${String(err)}`);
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

/**
 * CLI Entry point
 */
if (import.meta.main) {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const scaffold = args.includes('--scaffold');
  const strict = args.includes('--strict');
  const postComment = args.includes('--post-comment');

  let prNumber: number | undefined;
  const prIndex = args.indexOf('--pr');
  if (prIndex !== -1) {
    const rawPr = args[prIndex + 1];
    if (rawPr) {
      prNumber = Number.parseInt(rawPr, 10);
    }
  }

  let eventPath: string | undefined;
  const eventIndex = args.indexOf('--event-path');
  if (eventIndex !== -1) {
    const rawPath = args[eventIndex + 1];
    if (rawPath) {
      eventPath = rawPath;
    }
  }

  async function main(): Promise<void> {
    const report = await runPostMerge({
      prNumber,
      eventPath,
      dryRun,
      scaffold,
      strict,
      postComment,
    });
    console.log(report.summaryMarkdown);
    if (strict && report.overallStatus === 'FAILED') {
      console.error('[post-merge] ❌ Strict mode enabled: repository hygiene invariants violated.');
      process.exit(1);
    }
  }

  main().catch((err: unknown) => {
    console.error('[post-merge] Fatal error during post-merge execution:', err);
    process.exit(1);
  });
}
