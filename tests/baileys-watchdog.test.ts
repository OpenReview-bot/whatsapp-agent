import { describe, expect, it } from 'bun:test';
import {
  parseSemver,
  compareSemver,
  determineUpdateKind,
  assessPatchCompatibility,
  generateAgentDirective,
  buildIssueReport,
  reconcileWithGitHub,
  readLocalRepoConfig,
  isRecord,
  type BaileysNpmMetadata,
  type BaileysGitHubRelease,
  type BaileysGitHubCommit
} from '../scripts/baileys-watchdog';

function resolveUrlString(url: string | URL | Request): string {
  if (typeof url === 'string') return url;
  if (url instanceof URL) return url.href;
  return url.url;
}

const mockEmptyIssuesFetch = async (input: RequestInfo | URL): Promise<Response> => {
  const urlStr = resolveUrlString(input);
  if (urlStr.includes('/issues?state=open')) {
    return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  return new Response('{}', { status: 200 });
};

describe('Baileys Watchdog - Semver & Update Classification', () => {
  it('parses semver with various prefixes and prereleases', () => {
    expect(parseSemver('^7.1.1')).toEqual({ major: 7, minor: 1, patch: 1, clean: '7.1.1' });
    expect(parseSemver('~7.2.0')).toEqual({ major: 7, minor: 2, patch: 0, clean: '7.2.0' });
    expect(parseSemver('v8.0.0-rc1')).toEqual({ major: 8, minor: 0, patch: 0, clean: '8.0.0-rc1' });
    expect(parseSemver('invalid')).toEqual({ major: 0, minor: 0, patch: 0, clean: 'invalid' });
  });

  it('correctly compares semantic versions', () => {
    expect(compareSemver('7.1.1', '7.2.1')).toBe(-1);
    expect(compareSemver('7.2.1', '7.1.1')).toBe(1);
    expect(compareSemver('7.1.1', '7.1.1')).toBe(0);
    expect(compareSemver('7.1.1', '8.0.0')).toBe(-1);
    expect(compareSemver('7.10.0', '7.2.0')).toBe(1);
  });

  it('determines the correct update kind', () => {
    expect(determineUpdateKind('7.1.1', '8.0.0', 0)).toBe('major');
    expect(determineUpdateKind('7.1.1', '7.2.0', 0)).toBe('minor');
    expect(determineUpdateKind('7.1.1', '7.1.2', 0)).toBe('patch');
    expect(determineUpdateKind('7.1.1', '7.1.1', 5)).toBe('commits_ahead');
    expect(determineUpdateKind('7.1.1', '7.1.1', 0)).toBe('none');
  });
});

describe('Baileys Watchdog - Patch Compatibility & Invariant Assessment', () => {
  const pinnedRegex = '^7\\.';

  it('flags CRITICAL risk on major version bump breaking PINNED_FAMILY', () => {
    const commits: BaileysGitHubCommit[] = [];
    const releases: BaileysGitHubRelease[] = [];
    const assessment = assessPatchCompatibility('7.1.1', '8.0.0', pinnedRegex, commits, releases);

    expect(assessment.familyMatch).toBe(false);
    expect(assessment.riskLevel).toBe('CRITICAL');
  });

  it('detects high-risk keywords in commits and flags HIGH risk', () => {
    const commits: BaileysGitHubCommit[] = [
      {
        sha: 'abc123456789',
        shortSha: 'abc1234',
        message: 'fix(connection): adjust validate-connection passive handling',
        date: '2026-12-12T00:00:00Z',
        author: 'Dev',
        htmlUrl: 'https://github.com'
      },
      {
        sha: 'def123456789',
        shortSha: 'def1234',
        message: 'fix(lid): resolve lidDbMigrated crash on reconnect',
        date: '2026-12-12T01:00:00Z',
        author: 'Dev',
        htmlUrl: 'https://github.com'
      }
    ];
    const assessment = assessPatchCompatibility('7.1.1', '7.2.1', pinnedRegex, commits, []);

    expect(assessment.familyMatch).toBe(true);
    expect(assessment.riskLevel).toBe('HIGH');
    expect(assessment.affectedAreas).toContain('Connection validation (passive flag)');
    expect(assessment.affectedAreas).toContain('LID database migration & LID JID handling');
    expect(assessment.passiveStatus).toContain('⚠️');
    expect(assessment.lidStatus).toContain('⚠️');
  });

  it('detects offline_batch queue impact (FL-057)', () => {
    const commits: BaileysGitHubCommit[] = [
      {
        sha: 'ghi123456789',
        shortSha: 'ghi1234',
        message: 'perf(socket): handle offline_preview count during offline_batch processing',
        date: '2026-12-12T02:00:00Z',
        author: 'Dev',
        htmlUrl: 'https://github.com'
      }
    ];
    const assessment = assessPatchCompatibility('7.1.1', '7.2.1', pinnedRegex, commits, []);

    expect(assessment.riskLevel).toBe('HIGH');
    expect(assessment.affectedAreas).toContain('Offline batch delivery queue (FL-057)');
    expect(assessment.offlineBatchStatus).toContain('⚠️');
  });

  it('assigns MEDIUM risk for routine minor bump without sensitive keywords', () => {
    const commits: BaileysGitHubCommit[] = [
      {
        sha: 'jkl123456789',
        shortSha: 'jkl1234',
        message: 'docs: update readme examples',
        date: '2026-12-12T03:00:00Z',
        author: 'Dev',
        htmlUrl: 'https://github.com'
      }
    ];
    const assessment = assessPatchCompatibility('7.1.1', '7.2.0', pinnedRegex, commits, []);
    expect(assessment.riskLevel).toBe('MEDIUM');
    expect(assessment.affectedAreas.length).toBe(0);
  });
});

describe('Baileys Watchdog - Agent Directive & Issue Payload Generation', () => {
  it('generates an actionable agent directive with failure lessons FL-055 and FL-057', () => {
    const assessment = assessPatchCompatibility('7.1.1', '7.2.1', '^7\\.', [], []);
    const directive = generateAgentDirective('7.1.1', '7.2.1', 'HIGH', assessment);

    expect(directive).toContain('أكشن فوري مطلوب');
    expect(directive).toContain('deps/baileys-v7.2.1');
    expect(directive).toContain('bun patch-baileys.mjs');
    expect(directive).toContain('bun test tests/patch-baileys.test.ts');
    expect(directive).toContain('FL-055');
    expect(directive).toContain('FL-057');
    expect(directive).toContain('bun test');
    expect(directive).toContain('cd ui && bun test:ui && bun run build');
    expect(directive).toContain('Verification & Safety Checklist');
  });

  it('builds a full consolidated issue report with embedded parseable state', () => {
    const npmData: BaileysNpmMetadata = {
      distTags: { latest: '7.2.1' },
      latestVersion: '7.2.1',
      modifiedAt: '2026-12-11T12:00:00Z',
      versions: ['7.1.1', '7.2.0', '7.2.1']
    };
    const releases: BaileysGitHubRelease[] = [
      {
        tagName: 'v7.2.1',
        name: 'v7.2.1',
        publishedAt: '2026-12-11T11:00:00Z',
        body: 'Bug fixes and LID improvements',
        htmlUrl: 'https://github.com/WhiskeySockets/Baileys/releases/tag/v7.2.1'
      }
    ];
    const commits: BaileysGitHubCommit[] = [
      {
        sha: '9841cdb24ef34a6ffcb6da665e18c631a3794b7f',
        shortSha: '9841cdb',
        message: 'Merge pull request #3105 from sound-stickers',
        date: '2026-12-12T04:00:00Z',
        author: 'Maintainer',
        htmlUrl: 'https://github.com/WhiskeySockets/Baileys/commit/9841cdb'
      }
    ];
    const assessment = assessPatchCompatibility('7.1.1', '7.2.1', '^7\\.', commits, releases);
    const report = buildIssueReport('7.1.1', npmData, releases, commits, assessment);

    expect(report.isAhead).toBe(true);
    expect(report.updateKind).toBe('minor');
    expect(report.issueTitle).toContain('v7.2.1');
    expect(report.issueBodyMarkdown).toContain('<!-- BAILEYS_WATCHDOG_STATE:');
    expect(report.issueBodyMarkdown).toContain('تقرير متابعة وتحديثات Baileys');
    expect(report.issueBodyMarkdown).toContain('v7.2.1');
    expect(report.issueBodyMarkdown).toContain('9841cdb');

    // Verify embedded state is parseable JSON
    const match = report.issueBodyMarkdown.match(/<!--\s*BAILEYS_WATCHDOG_STATE:\s*({[\s\S]*?})\s*-->/);
    expect(match).not.toBeNull();
    const rawJson = match?.[1] ?? '{}';
    const parsedState: unknown = JSON.parse(rawJson);
    expect(isRecord(parsedState)).toBe(true);
    if (isRecord(parsedState)) {
      expect(parsedState.latestVersion).toBe('7.2.1');
      expect(parsedState.pinnedVersion).toBe('7.1.1');
      expect(parsedState.latestCommitSha).toBe('9841cdb24ef34a6ffcb6da665e18c631a3794b7f');
    }
  });

  it('does not ask for action when only unreleased master commits are newer than the pinned release', () => {
    // #830: pinned 7.3.0 was the latest npm release, master had three docs commits after it, and the
    // watchdog opened an Action Required issue on every run after the previous one was closed.
    const npmData: BaileysNpmMetadata = {
      distTags: { latest: '7.3.0' },
      latestVersion: '7.3.0',
      modifiedAt: '2026-12-22T12:00:00Z',
      versions: ['7.2.4', '7.3.0']
    };
    const commits: BaileysGitHubCommit[] = [
      {
        sha: '1ac84f8d6bde119ad38c6e151583ecaa27ff1919',
        shortSha: '1ac84f8',
        message: 'Merge pull request #3331 from WhiskeySockets/docs/comment-style',
        date: '2026-12-23T04:00:00Z',
        author: 'Maintainer',
        htmlUrl: 'https://github.com/WhiskeySockets/Baileys/commit/1ac84f8'
      }
    ];
    const assessment = assessPatchCompatibility('7.3.0', '7.3.0', '^7\\.', commits, []);
    const report = buildIssueReport('7.3.0', npmData, [], commits, assessment);

    expect(report.updateKind).toBe('commits_ahead');
    expect(report.isAhead).toBe(false);
  });

  it('asks for action for a newer patch, minor or major release', () => {
    const commits: BaileysGitHubCommit[] = [];
    for (const [pinned, latest] of [['7.3.0', '7.3.1'], ['7.3.0', '7.4.0'], ['7.3.0', '8.0.0']] as const) {
      const npmData: BaileysNpmMetadata = { distTags: { latest }, latestVersion: latest, modifiedAt: '2026-12-23T00:00:00Z', versions: [pinned, latest] };
      const report = buildIssueReport(pinned, npmData, [], commits, assessPatchCompatibility(pinned, latest, '^7\\.', commits, []));
      expect(report.isAhead).toBe(true);
    }
  });
});

describe('Baileys Watchdog - Local Config Reader & GitHub Reconciler', () => {
  it('reads pinned version and family regex from workspace root', () => {
    const config = readLocalRepoConfig(process.cwd());
    expect(config.pinnedVersion).toBeDefined();
    expect(config.pinnedVersion.length).toBeGreaterThan(0);
    expect(config.pinnedFamilyRegex).toBe('^7\\.');
  });

  it('safely handles dryRun mode without making API calls', async () => {
    const npmData: BaileysNpmMetadata = {
      distTags: { latest: '7.2.1' },
      latestVersion: '7.2.1',
      modifiedAt: '2026-12-11T12:00:00Z',
      versions: ['7.1.1', '7.2.1']
    };
    const assessment = assessPatchCompatibility('7.1.1', '7.2.1', '^7\\.', [], []);
    const report = buildIssueReport('7.1.1', npmData, [], [], assessment);

    const result = await reconcileWithGitHub(report, {
      dryRun: true,
      repoSlug: 'test/repo',
      token: 'fake-token'
    });

    expect(result.action).toBe('dry_run');
  });

  it('returns skipped when state is not ahead and force is false', async () => {
    const npmData: BaileysNpmMetadata = {
      distTags: { latest: '7.1.1' },
      latestVersion: '7.1.1',
      modifiedAt: '2026-12-11T12:00:00Z',
      versions: ['7.1.1']
    };
    const assessment = assessPatchCompatibility('7.1.1', '7.1.1', '^7\\.', [], []);
    const report = buildIssueReport('7.1.1', npmData, [], [], assessment);

    const originalFetch = globalThis.fetch;
    globalThis.fetch = mockEmptyIssuesFetch;

    try {
      const result = await reconcileWithGitHub(report, {
        dryRun: false,
        repoSlug: 'owner/test-repo',
        token: 'test-token',
        force: false
      });
      expect(result.action).toBe('skipped');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('skips duplicate updates when existing issue has identical state', async () => {
    const existingState = {
      pinnedVersion: '7.1.1',
      latestVersion: '7.2.1',
      latestCommitSha: 'sha123',
      lastCheckedAt: '2026-12-11T12:00:00Z'
    };

    const npmData: BaileysNpmMetadata = {
      distTags: { latest: '7.2.1' },
      latestVersion: '7.2.1',
      modifiedAt: '2026-12-11T12:00:00Z',
      versions: ['7.1.1', '7.2.1']
    };
    const commits: BaileysGitHubCommit[] = [
      {
        sha: 'sha123',
        shortSha: 'sha123',
        message: 'fix',
        date: '2026-12-12',
        author: 'A',
        htmlUrl: 'url'
      }
    ];
    const assessment = assessPatchCompatibility('7.1.1', '7.2.1', '^7\\.', commits, []);
    const report = buildIssueReport('7.1.1', npmData, [], commits, assessment);

    const originalFetch = globalThis.fetch;
    const mockFetch = async (input: RequestInfo | URL): Promise<Response> => {
      const urlStr = resolveUrlString(input);
      if (urlStr.includes('/issues?state=open')) {
        const issues = [
          {
            number: 42,
            title: '[Baileys Upstream Watchdog] Upstream update detected: v7.2.1',
            body: `<!-- BAILEYS_WATCHDOG_STATE: ${JSON.stringify(existingState)} -->\nBody text`,
            html_url: 'https://github.com/owner/test-repo/issues/42'
          }
        ];
        return new Response(JSON.stringify(issues), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('{}', { status: 200 });
    };

    globalThis.fetch = mockFetch;

    try {
      const result = await reconcileWithGitHub(report, {
        dryRun: false,
        repoSlug: 'owner/test-repo',
        token: 'test-token',
        force: false
      });
      expect(result.action).toBe('skipped');
      expect(result.issueNumber).toBe(42);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('updates existing issue and posts comment when new commit or version arrives', async () => {
    const existingState = {
      pinnedVersion: '7.1.1',
      latestVersion: '7.2.0',
      latestCommitSha: 'oldsha',
      lastCheckedAt: '2026-12-10T12:00:00Z'
    };

    const npmData: BaileysNpmMetadata = {
      distTags: { latest: '7.2.1' },
      latestVersion: '7.2.1',
      modifiedAt: '2026-12-11T12:00:00Z',
      versions: ['7.1.1', '7.2.0', '7.2.1']
    };
    const commits: BaileysGitHubCommit[] = [
      {
        sha: 'newsha456',
        shortSha: 'newsha4',
        message: 'fix(connection)',
        date: '2026-12-12',
        author: 'A',
        htmlUrl: 'url'
      }
    ];
    const assessment = assessPatchCompatibility('7.1.1', '7.2.1', '^7\\.', commits, []);
    const report = buildIssueReport('7.1.1', npmData, [], commits, assessment);

    let patchedBody: string | null = null;
    let commentBody: string | null = null;

    const originalFetch = globalThis.fetch;
    const mockFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const urlStr = resolveUrlString(input);
      if (urlStr.includes('/issues?state=open')) {
        const issues = [
          {
            number: 42,
            title: '[Baileys Upstream Watchdog] Upstream update detected: v7.2.0',
            body: `<!-- BAILEYS_WATCHDOG_STATE: ${JSON.stringify(existingState)} -->\nBody text`,
            html_url: 'https://github.com/owner/test-repo/issues/42'
          }
        ];
        return new Response(JSON.stringify(issues), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (init?.method === 'PATCH' && urlStr.includes('/issues/42')) {
        const rawBody: unknown = typeof init.body === 'string' ? JSON.parse(init.body) : null;
        patchedBody = isRecord(rawBody) && typeof rawBody.body === 'string' ? rawBody.body : null;
        return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (init?.method === 'POST' && urlStr.includes('/issues/42/comments')) {
        const rawBody: unknown = typeof init.body === 'string' ? JSON.parse(init.body) : null;
        commentBody = isRecord(rawBody) && typeof rawBody.body === 'string' ? rawBody.body : null;
        return new Response('{}', { status: 201, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('{}', { status: 200 });
    };

    globalThis.fetch = mockFetch;

    try {
      const result = await reconcileWithGitHub(report, {
        dryRun: false,
        repoSlug: 'owner/test-repo',
        token: 'test-token',
        force: false
      });
      expect(result.action).toBe('updated');
      expect(result.issueNumber).toBe(42);
      expect(patchedBody).toContain('7.2.1');
      expect(commentBody).toContain('newsha4');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
