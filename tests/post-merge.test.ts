import { describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  auditFailureLessons,
  auditRepositoryHygiene,
  calculateRiskLevel,
  classifyPrType,
  generatePostMergeMarkdown,
  getProjectRoot,
  isBugFixOrIncidentPR,
  matchSensitiveDomains,
  runPostMerge,
  type MergedPullRequest,
  type PRClassification,
} from '../scripts/post-merge';

describe('Post-Merge Guardian & Repository Audit Engine', () => {
  const root = getProjectRoot();

  describe('PR Classification & Incident Detection', () => {
    it('classifies PR types accurately based on titles and labels', () => {
      expect(classifyPrType('fix(auth): prevent session token leak')).toBe('fix');
      expect(classifyPrType('feat: add voice synthesis tool')).toBe('feat');
      expect(classifyPrType('refactor(server): simplify request router')).toBe('refactor');
      expect(classifyPrType('perf(db): add compound index on turns')).toBe('perf');
      expect(classifyPrType('docs: update deployment guidelines')).toBe('docs');
      expect(classifyPrType('test: add unit tests for message splitter')).toBe('test');
      expect(classifyPrType('ci: pin github action shas')).toBe('ci');
      expect(classifyPrType('sec: enforce timing safe comparison')).toBe('security');
      expect(classifyPrType('chore: update dependencies')).toBe('chore');

      // Label overrides
      expect(classifyPrType('random title', ['security', 'audit'])).toBe('security');
      expect(classifyPrType('random title', ['bug'])).toBe('fix');
      expect(classifyPrType('random title', ['enhancement', 'feature'])).toBe('feat');
    });

    it('identifies bugfix and incident pull requests requiring failure lessons', () => {
      expect(isBugFixOrIncidentPR('fix(baileys): handle offline queue overflow', '')).toBe(true);
      expect(isBugFixOrIncidentPR('hotfix: repair sqlite migration crash', '')).toBe(true);
      expect(isBugFixOrIncidentPR('chore(cleanup): general cleanup', 'Fixes #248 and resolves crash')).toBe(true);
      expect(isBugFixOrIncidentPR('Update documentation', '', ['regression'])).toBe(true);

      // Non-bug PRs
      expect(isBugFixOrIncidentPR('feat: add dark mode theme', 'Adds new color palettes')).toBe(false);
      expect(isBugFixOrIncidentPR('chore: bump deps', 'Routine dependency updates')).toBe(false);
    });
  });

  describe('Sensitive Domain Mapping & Risk Level Calculation', () => {
    it('matches auth and credentials security domain (FL-003, FL-018, FL-038)', () => {
      const files = ['src/security/sanitizer.ts', 'src/server/dashboard-auth.ts'];
      const matches = matchSensitiveDomains(files);

      expect(matches.some((m) => m.domain === 'auth_security')).toBe(true);
      const authMatch = matches.find((m) => m.domain === 'auth_security');
      expect(authMatch?.risk).toBe('CRITICAL');
      expect(authMatch?.invariants).toContain('FL-038');
    });

    it('matches Baileys WhatsApp protocol and transport domain (FL-055, FL-057)', () => {
      const files = ['patch-baileys.mjs', 'src/client.ts'];
      const matches = matchSensitiveDomains(files);

      expect(matches.some((m) => m.domain === 'baileys_whatsapp')).toBe(true);
      const baileysMatch = matches.find((m) => m.domain === 'baileys_whatsapp');
      expect(baileysMatch?.risk).toBe('CRITICAL');
      expect(baileysMatch?.invariants).toContain('FL-057');
    });

    it('matches SQLite schema migrations domain (FL-070)', () => {
      const files = ['src/persistence/sqlite/migrations.ts', 'src/domain/schema-migrations.ts'];
      const matches = matchSensitiveDomains(files);

      expect(matches.some((m) => m.domain === 'sqlite_migrations')).toBe(true);
      const sqliteMatch = matches.find((m) => m.domain === 'sqlite_migrations');
      expect(sqliteMatch?.risk).toBe('CRITICAL');
      expect(sqliteMatch?.invariants).toContain('FL-070');
    });

    it('matches Outbound Send Ledger and rate limiting domain (FL-064, FL-067)', () => {
      const files = ['src/domain/send-ledger.ts', 'src/agent/executive-followup.ts'];
      const matches = matchSensitiveDomains(files);

      expect(matches.some((m) => m.domain === 'rate_limiting_sends')).toBe(true);
      const sendMatch = matches.find((m) => m.domain === 'rate_limiting_sends');
      expect(sendMatch?.risk).toBe('HIGH');
      expect(sendMatch?.invariants).toContain('FL-067');
    });

    it('matches Moderator decision and intent domain (FL-061, FL-068, FL-069)', () => {
      const files = ['src/ai/moderator-decision.ts', 'src/agent/group-reply-gate.ts'];
      const matches = matchSensitiveDomains(files);

      expect(matches.some((m) => m.domain === 'intent_moderator')).toBe(true);
      const intentMatch = matches.find((m) => m.domain === 'intent_moderator');
      expect(intentMatch?.risk).toBe('HIGH');
      expect(intentMatch?.invariants).toContain('FL-069');
    });

    it('matches Commercial claims domain (FL-062)', () => {
      const files = ['src/domain/commercial-claims.ts'];
      const matches = matchSensitiveDomains(files);

      expect(matches.some((m) => m.domain === 'commercial_claims')).toBe(true);
      const claimsMatch = matches.find((m) => m.domain === 'commercial_claims');
      expect(claimsMatch?.risk).toBe('HIGH');
      expect(claimsMatch?.invariants).toContain('FL-062');
    });

    it('returns empty matches and LOW risk for non-sensitive documentation files', () => {
      const files = ['docs/README.md', 'README.md'];
      const matches = matchSensitiveDomains(files);
      expect(matches).toHaveLength(0);

      const risk = calculateRiskLevel('docs', matches, files);
      expect(risk).toBe('LOW');
    });

    it('escalates to CRITICAL risk when any critical domain is touched', () => {
      const files = ['src/client.ts'];
      const matches = matchSensitiveDomains(files);
      const risk = calculateRiskLevel('fix', matches, files);
      expect(risk).toBe('CRITICAL');
    });
  });

  describe('Failure Lessons Auditing & Canonical 14-Section Scaffolding', () => {
    it('detects existing documented lesson when PR number is already referenced', () => {
      // PR #374 is referenced in FL-070
      const pr: MergedPullRequest = {
        number: 374,
        title: 'fix(sqlite): enforce versioned migrations and monotonic tracking',
        body: 'Resolves unversioned sqlite evolution',
        author: 'engineer',
        mergedAt: new Date().toISOString(),
        mergedCommitSha: 'abcdef1',
        headRef: 'fix/sqlite-migrations',
        baseRef: 'main',
        labels: ['bug'],
        htmlUrl: 'https://github.com/imMamdouhaboammar/whatsapp-agent/pull/374',
        changedFiles: ['src/domain/schema-migrations.ts'],
      };

      const classification: PRClassification = {
        type: 'fix',
        isBugFixOrIncident: true,
        riskLevel: 'CRITICAL',
        sensitiveDomainsTouched: matchSensitiveDomains(pr.changedFiles),
      };

      const audit = auditFailureLessons(pr, classification, root);
      expect(audit.required).toBe(true);
      expect(audit.found).toBe(true);
      expect(audit.lessonId).toBe('FL-070');
      expect(audit.lessonFilePath).toContain('070-unversioned-sqlite-schema-evolution');
    });

    it('scaffolds canonical 14-section failure lesson template when bugfix PR is undocumented', () => {
      const pr: MergedPullRequest = {
        number: 9999,
        title: 'fix(auth): eliminate race condition during token rotation',
        body: 'Fixed race condition where token refresh overlapped with concurrent request',
        author: 'engineer',
        mergedAt: new Date().toISOString(),
        mergedCommitSha: '9999999',
        headRef: 'fix/token-race',
        baseRef: 'main',
        labels: ['bug'],
        htmlUrl: 'https://github.com/imMamdouhaboammar/whatsapp-agent/pull/9999',
        changedFiles: ['src/server/dashboard-auth.ts', 'tests/auth-race.test.ts'],
      };

      const classification: PRClassification = {
        type: 'fix',
        isBugFixOrIncident: true,
        riskLevel: 'CRITICAL',
        sensitiveDomainsTouched: matchSensitiveDomains(pr.changedFiles),
      };

      const audit = auditFailureLessons(pr, classification, root);
      expect(audit.required).toBe(true);
      expect(audit.found).toBe(false);
      expect(audit.suggestedNextId).toMatch(/^FL-\d{3}$/);
      expect(audit.scaffoldMarkdown).toBeDefined();
      const scaffold = audit.scaffoldMarkdown ?? '';
      // Verify all canonical 14 sections are present
      expect(scaffold).toContain(`# ${audit.suggestedNextId}:`);
      expect(scaffold).toContain('## Context');
      expect(scaffold).toContain('## What happened');
      expect(scaffold).toContain('## Observable symptom');
      expect(scaffold).toContain('## Impact');
      expect(scaffold).toContain('## Incorrect assumption');
      expect(scaffold).toContain('## Root cause');
      expect(scaffold).toContain('## Why the architecture allowed it');
      expect(scaffold).toContain('## Fix');
      expect(scaffold).toContain('## Verification');
      expect(scaffold).toContain('## Prevention rule');
      expect(scaffold).toContain('## Reusable lesson');
      expect(scaffold).toContain('## Related code');
      expect(scaffold).toContain('## Related tests');
      expect(scaffold).toContain('## Status');

      // Verify index and rule snippets
      expect(audit.indexEntrySnippet).toContain(`| ${audit.suggestedNextId} |`);
      expect(audit.agentsRuleSnippet).toContain(`(${audit.suggestedNextId})`);
    });

    it('marks failure lesson audit as not required for feature PRs', () => {
      const pr: MergedPullRequest = {
        number: 8888,
        title: 'feat(ui): add new dark mode toggle component',
        body: 'Implements theme switcher in settings modal',
        author: 'designer',
        mergedAt: new Date().toISOString(),
        mergedCommitSha: '8888888',
        headRef: 'feat/dark-mode',
        baseRef: 'main',
        labels: ['enhancement'],
        htmlUrl: 'https://github.com/imMamdouhaboammar/whatsapp-agent/pull/8888',
        changedFiles: ['ui/src/components/ThemeToggle.tsx'],
      };

      const classification: PRClassification = {
        type: 'feat',
        isBugFixOrIncident: false,
        riskLevel: 'LOW',
        sensitiveDomainsTouched: matchSensitiveDomains(pr.changedFiles),
      };

      const audit = auditFailureLessons(pr, classification, root);
      expect(audit.required).toBe(false);
      expect(audit.found).toBe(false);
      expect(audit.scaffoldMarkdown).toBeUndefined();
    });
  });

  describe('Repository Hygiene Invariants', () => {
    it('enforces AGENTS.md strictly under 24 KB context budget (FL-054)', () => {
      const pr: MergedPullRequest = {
        number: 1,
        title: 'test',
        body: '',
        author: 'bot',
        mergedAt: new Date().toISOString(),
        mergedCommitSha: '000',
        headRef: 'feat/test',
        baseRef: 'main',
        labels: [],
        htmlUrl: '',
        changedFiles: [],
      };

      const hygiene = auditRepositoryHygiene(pr, root);
      expect(hygiene.agentsMd.isUnderBudget).toBe(true);
      expect(hygiene.agentsMd.bytes).toBeLessThan(24000);
      expect(hygiene.agentsMd.bytes).toBeGreaterThan(10000);
      expect(hygiene.agentsMd.maxBytes).toBe(24000);
    });

    it('verifies lessons-index.md completeness with zero unindexed failure lessons', () => {
      const pr: MergedPullRequest = {
        number: 1,
        title: 'test',
        body: '',
        author: 'bot',
        mergedAt: new Date().toISOString(),
        mergedCommitSha: '000',
        headRef: 'feat/test',
        baseRef: 'main',
        labels: [],
        htmlUrl: '',
        changedFiles: [],
      };

      const hygiene = auditRepositoryHygiene(pr, root);
      expect(hygiene.lessonsIndex.valid).toBe(true);
      expect(hygiene.lessonsIndex.missingIndexedFiles).toHaveLength(0);
      expect(hygiene.lessonsIndex.totalIndexed).toBeGreaterThanOrEqual(70);
    });

    it('verifies SQLite migrations monotonicity invariants (FL-070)', () => {
      const pr: MergedPullRequest = {
        number: 1,
        title: 'test',
        body: '',
        author: 'bot',
        mergedAt: new Date().toISOString(),
        mergedCommitSha: '000',
        headRef: 'feat/test',
        baseRef: 'main',
        labels: [],
        htmlUrl: '',
        changedFiles: [],
      };

      const hygiene = auditRepositoryHygiene(pr, root);
      expect(hygiene.sqliteMigrations.valid).toBe(true);
      expect(hygiene.sqliteMigrations.errors).toHaveLength(0);
    });

    it('evaluates branch pruning eligibility', () => {
      const prPrunable: MergedPullRequest = {
        number: 100,
        title: 'feat: add feature',
        body: '',
        author: 'dev',
        mergedAt: new Date().toISOString(),
        mergedCommitSha: '111',
        headRef: 'feat/my-new-feature',
        baseRef: 'main',
        labels: [],
        htmlUrl: '',
        changedFiles: [],
      };
      const hygienePrunable = auditRepositoryHygiene(prPrunable, root);
      expect(hygienePrunable.branchPruning.canPrune).toBe(true);

      const prMain: MergedPullRequest = {
        number: 101,
        title: 'merge main',
        body: '',
        author: 'dev',
        mergedAt: new Date().toISOString(),
        mergedCommitSha: '222',
        headRef: 'main',
        baseRef: 'main',
        labels: [],
        htmlUrl: '',
        changedFiles: [],
      };
      const hygieneMain = auditRepositoryHygiene(prMain, root);
      expect(hygieneMain.branchPruning.canPrune).toBe(false);
    });
  });

  describe('Markdown Generation & Full Pipeline Execution', () => {
    it('generates well-formatted Markdown summary with all sections', () => {
      const pr: MergedPullRequest = {
        number: 380,
        title: 'feat(ci): monitor baileys upstream releases (#380)',
        body: 'Monitors upstream releases',
        author: 'developer',
        mergedAt: '2026-12-12T15:00:00Z',
        mergedCommitSha: '874ee69',
        headRef: 'feat/baileys-upstream-watchdog',
        baseRef: 'main',
        labels: ['enhancement'],
        htmlUrl: 'https://github.com/imMamdouhaboammar/whatsapp-agent/pull/380',
        changedFiles: ['scripts/baileys-watchdog.ts', '.github/workflows/baileys-watchdog.yml'],
      };

      const classification: PRClassification = {
        type: 'feat',
        isBugFixOrIncident: false,
        riskLevel: 'CRITICAL',
        sensitiveDomainsTouched: matchSensitiveDomains(pr.changedFiles),
      };

      const lessonAudit = auditFailureLessons(pr, classification, root);
      const hygiene = auditRepositoryHygiene(pr, root);

      const markdown = generatePostMergeMarkdown(pr, classification, lessonAudit, hygiene);

      expect(markdown).toContain('## 🚀 Post-Merge Guardian: PR #380');
      expect(markdown).toContain('### 🛡️ Risk & Domain Classification');
      expect(markdown).toContain('Baileys WhatsApp Transport & Protocol');
      expect(markdown).toContain('### 📚 Failure Lessons Audit');
      expect(markdown).toContain('### 🏥 Repository Hygiene Invariants');
      expect(markdown).toContain('AGENTS.md Context Budget (FL-054)');
      expect(markdown).toContain('Lessons Index Completeness');
      expect(markdown).toContain('SQLite Migrations Ledger');
      expect(markdown).toContain('Branch Pruning');
    });

    it('executes runPostMerge cleanly in dry-run mode with simulated GITHUB_EVENT_PATH', async () => {
      const testTempDir = mkdtempSync(join(tmpdir(), 'post-merge-test-'));

      const mockEvent = {
        pull_request: {
          number: 777,
          title: 'fix(auth): resolve session reconnect race condition (#777)',
          body: 'Fixes #777 and resolves session token refresh collision',
          user: { login: 'ci-bot' },
          merged: true,
          merged_at: new Date().toISOString(),
          merge_commit_sha: '777aaaa',
          head: { ref: 'fix/auth-reconnect', sha: '777bbbb' },
          base: { ref: 'main', sha: '0000000' },
          labels: [{ name: 'bug' }],
          html_url: 'https://github.com/imMamdouhaboammar/whatsapp-agent/pull/777',
        },
      };

      const eventPath = join(testTempDir, 'event.json');
      writeFileSync(eventPath, JSON.stringify(mockEvent), 'utf8');

      const report = await runPostMerge({
        eventPath,
        dryRun: true,
        projectRoot: root,
      });

      expect(report.pr.number).toBe(777);
      expect(report.pr.title).toContain('fix(auth)');
      expect(report.classification.type).toBe('fix');
      expect(report.classification.isBugFixOrIncident).toBe(true);
      expect(report.hygieneAudit.agentsMd.isUnderBudget).toBe(true);
      expect(report.summaryMarkdown).toContain('PR #777');

      // Cleanup
      rmSync(testTempDir, { recursive: true, force: true });
    });
  });
});
