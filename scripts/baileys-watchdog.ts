/**
 * Baileys Upstream Watchdog & Update Monitor
 *
 * Runs 3 times daily via GitHub Actions (and on-demand locally) to:
 * 1. Track @whiskeysockets/baileys npm releases, dist-tags, and GitHub master commits.
 * 2. Evaluate impact on whatsapp-agent patches (patch-baileys.mjs) and repo invariants (FL-055, FL-057).
 * 3. Consolidate findings into a single GitHub tracking issue with actionable AI agent directives.
 * 4. Ensure idempotency: avoids spamming duplicate issues when state is unchanged.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface BaileysNpmMetadata {
  readonly distTags: Record<string, string>;
  readonly latestVersion: string;
  readonly modifiedAt: string;
  readonly versions: string[];
}

export interface BaileysGitHubRelease {
  readonly tagName: string;
  readonly name: string;
  readonly publishedAt: string;
  readonly body: string;
  readonly htmlUrl: string;
}

export interface BaileysGitHubCommit {
  readonly sha: string;
  readonly shortSha: string;
  readonly message: string;
  readonly date: string;
  readonly author: string;
  readonly htmlUrl: string;
}

export type UpdateKind = 'major' | 'minor' | 'patch' | 'commits_ahead' | 'none';
export type RiskLevel = 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW';

export interface PatchCompatibilityAssessment {
  readonly familyMatch: boolean;
  readonly pinnedFamily: string;
  readonly riskLevel: RiskLevel;
  readonly passiveStatus: string;
  readonly lidStatus: string;
  readonly offlineBatchStatus: string;
  readonly affectedAreas: string[];
}

export interface WatchdogState {
  readonly pinnedVersion: string;
  readonly latestVersion: string;
  readonly latestCommitSha: string;
  readonly lastCheckedAt: string;
  readonly issueNumber?: number;
}

export interface WatchdogReport {
  readonly localVersion: string;
  readonly upstreamLatestVersion: string;
  readonly upstreamDistTags: Record<string, string>;
  readonly updateKind: UpdateKind;
  readonly isAhead: boolean;
  readonly recentReleases: BaileysGitHubRelease[];
  readonly recentCommits: BaileysGitHubCommit[];
  readonly assessment: PatchCompatibilityAssessment;
  readonly state: WatchdogState;
  readonly issueTitle: string;
  readonly issueBodyMarkdown: string;
  readonly agentDirectiveMarkdown: string;
}

export interface GitHubReconcileResult {
  readonly action: 'created' | 'updated' | 'skipped' | 'dry_run';
  readonly issueNumber?: number;
  readonly reason?: string;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const STATE_MARKER_REGEX = /<!--\s*BAILEYS_WATCHDOG_STATE:\s*({[\s\S]*?})\s*-->/;

/**
 * Parses and normalizes semver strings (strips ^, ~, v, and prerelease tags).
 */
export function parseSemver(raw: string): { major: number; minor: number; patch: number; clean: string } {
  const clean = raw.trim().replace(/^[\^~v]/, '');
  const [core] = clean.split('-');
  const parts = (core ?? '0.0.0').split('.').map((p) => Number.parseInt(p, 10) || 0);
  return {
    major: parts[0] ?? 0,
    minor: parts[1] ?? 0,
    patch: parts[2] ?? 0,
    clean
  };
}

/**
 * Returns -1 if v1 < v2, 0 if equal, 1 if v1 > v2.
 */
export function compareSemver(v1: string, v2: string): number {
  const p1 = parseSemver(v1);
  const p2 = parseSemver(v2);

  if (p1.major !== p2.major) return p1.major < p2.major ? -1 : 1;
  if (p1.minor !== p2.minor) return p1.minor < p2.minor ? -1 : 1;
  if (p1.patch !== p2.patch) return p1.patch < p2.patch ? -1 : 1;
  return 0;
}

export function determineUpdateKind(localVer: string, upstreamVer: string, commitsAheadCount: number): UpdateKind {
  const loc = parseSemver(localVer);
  const ups = parseSemver(upstreamVer);

  if (ups.major > loc.major) return 'major';
  if (ups.minor > loc.minor) return 'minor';
  if (ups.patch > loc.patch) return 'patch';
  if (compareSemver(localVer, upstreamVer) < 0) return 'patch';
  if (commitsAheadCount > 0) return 'commits_ahead';
  return 'none';
}

/**
 * Extracts currently pinned Baileys version and patch family from local repo.
 */
export function readLocalRepoConfig(repoRoot: string): { pinnedVersion: string; pinnedFamilyRegex: string } {
  const pkgPath = join(repoRoot, 'package.json');
  let pinnedVersion = '7.3.0';
  try {
    const raw: unknown = JSON.parse(readFileSync(pkgPath, 'utf8'));
    if (isRecord(raw) && isRecord(raw.dependencies) && typeof raw.dependencies['@whiskeysockets/baileys'] === 'string') {
      pinnedVersion = raw.dependencies['@whiskeysockets/baileys'].replace(/^[\^~]/, '');
    }
  } catch {
    // fallback to default
  }

  const patchScriptPath = join(repoRoot, 'patch-baileys.mjs');
  let pinnedFamilyRegex = '^7\\.';
  try {
    const patchContent = readFileSync(patchScriptPath, 'utf8');
    const familyMatch = patchContent.match(/PINNED_FAMILY\s*=\s*\/([^/]+)\//);
    if (familyMatch && familyMatch[1]) {
      pinnedFamilyRegex = familyMatch[1];
    }
  } catch {
    // fallback to default
  }

  return { pinnedVersion, pinnedFamilyRegex };
}

/**
 * Queries the npm registry for @whiskeysockets/baileys metadata.
 */
export async function fetchNpmMetadata(): Promise<BaileysNpmMetadata> {
  const url = 'https://registry.npmjs.org/@whiskeysockets/baileys';
  const res = await fetch(url, {
    headers: {
      Accept: 'application/json',
      'User-Agent': 'BaileysWatchdog/1.0 (whatsapp-agent)'
    }
  });

  if (!res.ok) {
    throw new Error(`Failed to fetch npm metadata for @whiskeysockets/baileys (HTTP ${res.status}): ${await res.text()}`);
  }

  const raw: unknown = await res.json();
  const data = isRecord(raw) ? raw : {};

  const rawDistTags = isRecord(data['dist-tags']) ? data['dist-tags'] : {};
  const distTags: Record<string, string> = {};
  for (const [key, val] of Object.entries(rawDistTags)) {
    if (typeof val === 'string') distTags[key] = val;
  }

  const latestVersion = distTags.latest ?? '7.3.0';
  const modifiedAt = isRecord(data.time) && typeof data.time.modified === 'string'
    ? data.time.modified
    : new Date().toISOString();
  const versions = isRecord(data.versions) ? Object.keys(data.versions) : [];

  return {
    distTags,
    latestVersion,
    modifiedAt,
    versions
  };
}

/**
 * Queries GitHub for recent releases and commits from WhiskeySockets/Baileys.
 */
export async function fetchGitHubBaileysData(token?: string): Promise<{
  releases: BaileysGitHubRelease[];
  commits: BaileysGitHubCommit[];
}> {
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github.v3+json',
    'User-Agent': 'BaileysWatchdog/1.0 (whatsapp-agent)'
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  let releases: BaileysGitHubRelease[] = [];
  try {
    const relRes = await fetch('https://api.github.com/repos/WhiskeySockets/Baileys/releases?per_page=5', { headers });
    if (relRes.ok) {
      const rawRel: unknown = await relRes.json();
      if (Array.isArray(rawRel)) {
        releases = rawRel
          .filter(isRecord)
          .map((r) => ({
            tagName: typeof r.tag_name === 'string' ? r.tag_name : '',
            name: typeof r.name === 'string' ? r.name : (typeof r.tag_name === 'string' ? r.tag_name : ''),
            publishedAt: typeof r.published_at === 'string' ? r.published_at : '',
            body: typeof r.body === 'string' ? r.body : '',
            htmlUrl: typeof r.html_url === 'string' ? r.html_url : ''
          }));
      }
    }
  } catch (err) {
    console.warn('[Baileys Watchdog] Warning: failed to fetch GitHub releases:', err);
  }

  let commits: BaileysGitHubCommit[] = [];
  try {
    const comRes = await fetch('https://api.github.com/repos/WhiskeySockets/Baileys/commits?per_page=10', { headers });
    if (comRes.ok) {
      const rawCom: unknown = await comRes.json();
      if (Array.isArray(rawCom)) {
        commits = rawCom
          .filter(isRecord)
          .map((c) => {
            const fullSha = typeof c.sha === 'string' ? c.sha : '';
            const commitObj = isRecord(c.commit) ? c.commit : {};
            const committerObj = isRecord(commitObj.committer) ? commitObj.committer : {};
            const authorObj = isRecord(commitObj.author) ? commitObj.author : {};

            return {
              sha: fullSha,
              shortSha: fullSha.slice(0, 7),
              message: typeof commitObj.message === 'string' ? commitObj.message : '',
              date: typeof committerObj.date === 'string' ? committerObj.date : '',
              author: typeof authorObj.name === 'string' ? authorObj.name : 'Unknown',
              htmlUrl: typeof c.html_url === 'string' ? c.html_url : ''
            };
          });
      }
    }
  } catch (err) {
    console.warn('[Baileys Watchdog] Warning: failed to fetch GitHub commits:', err);
  }

  return { releases, commits };
}

/**
 * Assesses risk and patch compatibility against local whatsapp-agent invariants.
 */
export function assessPatchCompatibility(
  localVersion: string,
  upstreamVersion: string,
  pinnedFamilyRegex: string,
  commits: BaileysGitHubCommit[],
  releases: BaileysGitHubRelease[]
): PatchCompatibilityAssessment {
  const familyRegex = new RegExp(pinnedFamilyRegex);
  const familyMatch = familyRegex.test(upstreamVersion);

  const corpus = [
    ...commits.map((c) => c.message.toLowerCase()),
    ...releases.map((r) => `${r.name} ${r.body}`.toLowerCase())
  ].join(' ');

  const affectedAreas: string[] = [];

  const passiveMention = corpus.includes('passive') || corpus.includes('validate-connection');
  const lidMention = corpus.includes('lid') || corpus.includes('liddbmigrated');
  const offlineBatchMention = corpus.includes('offline_batch') || corpus.includes('offline_preview');
  const authMention = corpus.includes('auth') || corpus.includes('creds') || corpus.includes('registered') || corpus.includes('pairing');
  const protoMention = corpus.includes('proto') || corpus.includes('waproto') || corpus.includes('sticker') || corpus.includes('metadata');
  const disconnectMention = corpus.includes('disconnect') || corpus.includes('reconnect') || corpus.includes('479');

  if (passiveMention) affectedAreas.push('Connection validation (passive flag)');
  if (lidMention) affectedAreas.push('LID database migration & LID JID handling');
  if (offlineBatchMention) affectedAreas.push('Offline batch delivery queue (FL-057)');
  if (authMention) affectedAreas.push('Authentication credentials & pairing state (FL-055)');
  if (protoMention) affectedAreas.push('Protobuf definitions & message encoding');
  if (disconnectMention) affectedAreas.push('Disconnect handling & reconnection backoff');

  let riskLevel: RiskLevel = 'LOW';
  if (!familyMatch) {
    riskLevel = 'CRITICAL';
  } else if (passiveMention || lidMention || offlineBatchMention || authMention) {
    riskLevel = 'HIGH';
  } else if (compareSemver(localVersion, upstreamVersion) < 0) {
    riskLevel = 'MEDIUM';
  }

  return {
    familyMatch,
    pinnedFamily: pinnedFamilyRegex,
    riskLevel,
    passiveStatus: passiveMention ? '⚠️ Upstream modified connection validator' : '✅ No recent passive changes detected',
    lidStatus: lidMention ? '⚠️ Upstream touched LID handling' : '✅ Stable',
    offlineBatchStatus: offlineBatchMention ? '⚠️ Upstream touched offline queues' : '✅ Stable',
    affectedAreas
  };
}

/**
 * Builds the AI Agent Directive and Step-by-Step Runbook.
 */
export function generateAgentDirective(
  localVersion: string,
  upstreamVersion: string,
  riskLevel: RiskLevel,
  assessment: PatchCompatibilityAssessment
): string {
  return `### 🤖 Copilot / AI Agent Execution Directive (أكشن فوري مطلوب)

> **MANDATORY FOR AGENT**: An upstream update to \`@whiskeysockets/baileys\` (\`v${upstreamVersion}\`) is available (Current local: \`v${localVersion}\`).
> **Priority**: **${riskLevel}** | **Family Match**: ${assessment.familyMatch ? 'MATCHES (`7.x`)' : 'BREAKING MISMATCH (`PINNED_FAMILY` check will block)'}
> Follow this execution plan step-by-step to safely upgrade our WhatsApp transport:

\`\`\`bash
# 1. Create a dedicated branch from latest main
git checkout main && git pull --rebase origin main
git checkout -b deps/baileys-v${upstreamVersion}

# 2. Update package.json to the new Baileys version
# Update "@whiskeysockets/baileys": "^${upstreamVersion}" in package.json
bun install

# 3. Verify that postinstall patch succeeded
bun patch-baileys.mjs
bun test tests/patch-baileys.test.ts

# 4. Verify project invariants (FL-055 & FL-057)
# - FL-055: Keep creds.me & creds.registered post-pairing invariant in src/transport/whatsapp-socket.ts
# - FL-057: Keep offline_preview full drain and Pino log level at 'warn'

# 5. Execute full test pyramid
bun test
cd ui && bun test:ui && bun run build

# 6. Run linters and typechecks
bun run lint
bun run typecheck

# 7. Commit with conventional commit and open PR referencing this issue
git commit -am "fix(transport): upgrade @whiskeysockets/baileys to ${upstreamVersion} and verify protocol patches"
git push origin deps/baileys-v${upstreamVersion}
\`\`\`

#### Verification & Safety Checklist
- [ ] Pinned family check in \`patch-baileys.mjs\` passes with \`${upstreamVersion}\`.
- [ ] \`patch-baileys.mjs\` cleanly applies passive and lidDbMigrated replacements and the FL-057 offline drain guard passes.
- [ ] Unit & regression tests pass: \`bun test\`.
- [ ] UI SSR & Vite build pass: \`cd ui && bun test:ui && bun run build\`.
- [ ] No regression on credentials auto-flush loop (FL-055).
- [ ] Baileys logger remains at \`warn\` (never \`silent\`) (FL-057).
`;
}

/**
 * Generates the complete consolidated Markdown report for GitHub Issue.
 */
export function buildIssueReport(
  localVersion: string,
  npmData: BaileysNpmMetadata,
  releases: BaileysGitHubRelease[],
  commits: BaileysGitHubCommit[],
  assessment: PatchCompatibilityAssessment
): WatchdogReport {
  const latestVersion = npmData.latestVersion;
  const latestCommitSha = commits[0]?.sha ?? '';
  const updateKind = determineUpdateKind(localVersion, latestVersion, commits.length);
  // Only a newer npm release is something to act on: the pinned version can be upgraded to it.
  // Commits on master after the pinned release are listed in the report but are not installable,
  // and master almost always has some, so they never open an Action Required issue by themselves.
  const isAhead = updateKind === 'major' || updateKind === 'minor' || updateKind === 'patch';

  const nowIso = new Date().toISOString();
  const state: WatchdogState = {
    pinnedVersion: localVersion,
    latestVersion,
    latestCommitSha,
    lastCheckedAt: nowIso
  };

  const riskBadge =
    assessment.riskLevel === 'CRITICAL'
      ? '🔴 **CRITICAL**'
      : assessment.riskLevel === 'HIGH'
        ? '🟠 **HIGH**'
        : assessment.riskLevel === 'MEDIUM'
          ? '🟡 **MEDIUM**'
          : '🟢 **LOW**';

  const agentDirective = generateAgentDirective(localVersion, latestVersion, assessment.riskLevel, assessment);

  const releaseSection =
    releases.length > 0
      ? releases
          .map((r) => {
            const firstLines = r.body
              .split('\n')
              .slice(0, 8)
              .join('\n')
              .trim();
            return `#### [${r.name || r.tagName}](${r.htmlUrl}) - ${r.publishedAt.slice(0, 10)}\n${firstLines ? `\n> ${firstLines.replace(/\n/g, '\n> ')}\n` : ''}`;
          })
          .join('\n')
      : '_No recent GitHub releases fetched._';

  const commitSection =
    commits.length > 0
      ? commits
          .slice(0, 5)
          .map((c) => `- [\`${c.shortSha}\`](${c.htmlUrl}) ${c.message.split('\n')[0]} (${c.author}, ${c.date.slice(0, 10)})`)
          .join('\n')
      : '_No recent commits fetched._';

  const affectedSection =
    assessment.affectedAreas.length > 0
      ? assessment.affectedAreas.map((area) => `- 🔍 **${area}**`).join('\n')
      : '- ✅ No sensitive patch areas directly targeted in recent commit headlines.';

  const issueTitle = `[Baileys Upstream Watchdog] Upstream update detected: v${latestVersion} (Action Required)`;

  const issueBodyMarkdown = `<!-- BAILEYS_WATCHDOG_STATE: ${JSON.stringify(state)} -->
# 📡 Baileys Upstream Watchdog Report (تقرير متابعة وتحديثات Baileys)

**Status**: Updates detected in upstream \`@whiskeysockets/baileys\`!  
**Risk Level**: ${riskBadge}  
**Last Checked**: \`${nowIso}\`

---

## 📊 Version & Transport Comparison

| Metric | Repository Value | Upstream Latest (\`@whiskeysockets/baileys\`) |
| :--- | :--- | :--- |
| **Installed / Pinned** | \`v${localVersion}\` | \`v${latestVersion}\` |
| **Dist-Tag (latest)** | - | \`${npmData.distTags.latest ?? latestVersion}\` |
| **Patch Family** | Pinned to \`${assessment.pinnedFamily}\` | ${assessment.familyMatch ? '✅ Compatible with 7.x' : '❌ BREAKING: Major Version Change'} |
| **Latest Git Commit** | - | [\`${commits[0]?.shortSha ?? 'unknown'}\`](${commits[0]?.htmlUrl ?? '#'}) |

---

## 🔍 Patch Compatibility & Invariant Impact Analysis

Our project relies on critical patches and protocol guards in \`patch-baileys.mjs\` and \`src/transport/whatsapp-socket.ts\`:
- **Passive Connection Flag**: ${assessment.passiveStatus}
- **LID Database Migration**: ${assessment.lidStatus}
- **Offline Batch Sizing (FL-057)**: ${assessment.offlineBatchStatus}
- **Session Auth Resilience (FL-055)**: Preserves \`creds.me\` & \`creds.registered\` logic across reconnects.

### Areas Potentially Impacted:
${affectedSection}

---

## 📋 Upstream Releases & Recent Commits

### Releases
${releaseSection}

### Top Recent Commits (master)
${commitSection}

---

${agentDirective}
`;

  return {
    localVersion,
    upstreamLatestVersion: latestVersion,
    upstreamDistTags: npmData.distTags,
    updateKind,
    isAhead,
    recentReleases: releases,
    recentCommits: commits,
    assessment,
    state,
    issueTitle,
    issueBodyMarkdown,
    agentDirectiveMarkdown: agentDirective
  };
}

/**
 * Reconciles the report with GitHub Issues API.
 * Ensures a single consolidated tracking issue exists and updates it without duplicate spam.
 */
export async function reconcileWithGitHub(
  report: WatchdogReport,
  options: {
    token?: string;
    repoSlug?: string;
    dryRun?: boolean;
    force?: boolean;
  }
): Promise<GitHubReconcileResult> {
  const { token, repoSlug, dryRun, force } = options;

  if (dryRun || !token || !repoSlug) {
    return {
      action: 'dry_run',
      reason: dryRun ? 'Dry run mode specified' : 'Missing GITHUB_TOKEN or repository slug'
    };
  }

  const [owner, repo] = repoSlug.split('/');
  if (!owner || !repo) {
    throw new Error(`Invalid GITHUB_REPOSITORY slug: ${repoSlug}`);
  }

  const headers = {
    Accept: 'application/vnd.github.v3+json',
    Authorization: `Bearer ${token}`,
    'User-Agent': 'BaileysWatchdog/1.0 (whatsapp-agent)',
    'Content-Type': 'application/json'
  };

  // 1. Search for existing open issues with our label
  const label = 'baileys-upstream-sync';
  const listUrl = `https://api.github.com/repos/${owner}/${repo}/issues?state=open&labels=${encodeURIComponent(label)}`;
  const listRes = await fetch(listUrl, { headers });

  if (!listRes.ok) {
    throw new Error(`Failed to list issues on ${repoSlug} (HTTP ${listRes.status}): ${await listRes.text()}`);
  }

  const rawIssues: unknown = await listRes.json();
  const openIssues = Array.isArray(rawIssues)
    ? rawIssues
        .filter(isRecord)
        .map((iss) => ({
          number: typeof iss.number === 'number' ? iss.number : 0,
          title: typeof iss.title === 'string' ? iss.title : '',
          body: typeof iss.body === 'string' ? iss.body : '',
          htmlUrl: typeof iss.html_url === 'string' ? iss.html_url : ''
        }))
    : [];

  const existingIssue = openIssues.find((iss) => iss.title.includes('[Baileys Upstream Watchdog]'));

  if (existingIssue) {
    // Check if state is identical to avoid redundant writes
    const match = existingIssue.body.match(STATE_MARKER_REGEX);
    if (match && match[1] && !force) {
      try {
        const parsedJson: unknown = JSON.parse(match[1]);
        if (isRecord(parsedJson)) {
          const recLatestVersion = typeof parsedJson.latestVersion === 'string' ? parsedJson.latestVersion : '';
          const recCommitSha = typeof parsedJson.latestCommitSha === 'string' ? parsedJson.latestCommitSha : '';

          if (recLatestVersion === report.upstreamLatestVersion && recCommitSha === report.state.latestCommitSha) {
            return {
              action: 'skipped',
              issueNumber: existingIssue.number,
              reason: `Existing issue #${existingIssue.number} is already up to date with version v${report.upstreamLatestVersion} (commit ${report.state.latestCommitSha.slice(0, 7)})`
            };
          }
        }
      } catch {
        // fallback to update
      }
    }

    // Update existing issue body
    const patchUrl = `https://api.github.com/repos/${owner}/${repo}/issues/${existingIssue.number}`;
    const patchRes = await fetch(patchUrl, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({
        title: report.issueTitle,
        body: report.issueBodyMarkdown
      })
    });

    if (!patchRes.ok) {
      throw new Error(`Failed to update issue #${existingIssue.number} (HTTP ${patchRes.status}): ${await patchRes.text()}`);
    }

    // Add a comment noting the newly detected incremental updates
    const commentUrl = `https://api.github.com/repos/${owner}/${repo}/issues/${existingIssue.number}/comments`;
    await fetch(commentUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        body: `🔄 **Watchdog Refresh (${new Date().toISOString()})**:\nNew upstream state detected for \`@whiskeysockets/baileys\`:\n- Version: \`v${report.upstreamLatestVersion}\`\n- Latest Commit: [\`${report.state.latestCommitSha.slice(0, 7)}\`](https://github.com/WhiskeySockets/Baileys/commit/${report.state.latestCommitSha})\n\nIssue payload and agent directive have been consolidated above.`
      })
    });

    return {
      action: 'updated',
      issueNumber: existingIssue.number
    };
  }

  // 2. If no open issue exists and an update is detected, create one
  if (!report.isAhead && !force) {
    return {
      action: 'skipped',
      reason: `Local version (${report.localVersion}) is up to date with upstream (${report.upstreamLatestVersion})`
    };
  }

  const createUrl = `https://api.github.com/repos/${owner}/${repo}/issues`;
  const createRes = await fetch(createUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      title: report.issueTitle,
      body: report.issueBodyMarkdown,
      labels: [label, 'dependencies', 'action-required']
    })
  });

  if (!createRes.ok) {
    throw new Error(`Failed to create issue on ${repoSlug} (HTTP ${createRes.status}): ${await createRes.text()}`);
  }

  const rawNewIssue: unknown = await createRes.json();
  const createdNumber = isRecord(rawNewIssue) && typeof rawNewIssue.number === 'number' ? rawNewIssue.number : 0;

  return {
    action: 'created',
    issueNumber: createdNumber
  };
}

/**
 * Main script runner
 */
export async function runWatchdog(argv: string[] = process.argv.slice(2)): Promise<WatchdogReport> {
  const dryRun = argv.includes('--dry-run');
  const force = argv.includes('--force');
  const jsonOutput = argv.includes('--json');
  const outputIdx = argv.indexOf('--output');
  const outputFile = outputIdx !== -1 && argv[outputIdx + 1] ? argv[outputIdx + 1] : null;

  const repoRoot = process.cwd();
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  const repoSlug = process.env.GITHUB_REPOSITORY;

  console.log('[Baileys Watchdog] Fetching upstream npm and GitHub state...');
  const { pinnedVersion, pinnedFamilyRegex } = readLocalRepoConfig(repoRoot);
  const npmData = await fetchNpmMetadata();
  const { releases, commits } = await fetchGitHubBaileysData(token);

  const assessment = assessPatchCompatibility(
    pinnedVersion,
    npmData.latestVersion,
    pinnedFamilyRegex,
    commits,
    releases
  );

  const report = buildIssueReport(pinnedVersion, npmData, releases, commits, assessment);

  if (jsonOutput) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`[Baileys Watchdog] Local: v${report.localVersion} | Upstream Latest: v${report.upstreamLatestVersion}`);
    console.log(`[Baileys Watchdog] Update Kind: ${report.updateKind} | Risk: ${report.assessment.riskLevel}`);
  }

  if (outputFile) {
    writeFileSync(outputFile, report.issueBodyMarkdown, 'utf8');
    console.log(`[Baileys Watchdog] Report written to ${outputFile}`);
  }

  // GitHub Step Summary integration
  const stepSummaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (stepSummaryPath) {
    try {
      const summaryMd = `### 📡 Baileys Watchdog Status
- **Local Pinned Version**: \`v${report.localVersion}\`
- **Upstream Latest**: \`v${report.upstreamLatestVersion}\`
- **Update Status**: **${report.updateKind.toUpperCase()}**
- **Risk Level**: **${report.assessment.riskLevel}**
- **Is Ahead**: ${report.isAhead ? '⚠️ **Action Needed**' : '✅ Up to Date'}
`;
      writeFileSync(stepSummaryPath, summaryMd, { flag: 'a', encoding: 'utf8' });
    } catch {
      // ignore
    }
  }

  const reconcileResult = await reconcileWithGitHub(report, {
    token,
    repoSlug,
    dryRun,
    force
  });

  console.log(`[Baileys Watchdog] Reconcile result: ${reconcileResult.action}${reconcileResult.issueNumber ? ` (Issue #${reconcileResult.issueNumber})` : ''} ${reconcileResult.reason ? `(${reconcileResult.reason})` : ''}`);

  return report;
}

// Auto-run if executed directly
if (import.meta.main) {
  runWatchdog().catch((err) => {
    console.error('[Baileys Watchdog] Uncaught error:', err);
    process.exit(1);
  });
}
