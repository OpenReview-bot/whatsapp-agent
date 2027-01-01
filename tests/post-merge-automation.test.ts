import { describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  auditFailureLessons,
  isBugFixOrIncidentPR,
  isExcludedFromLessonRequirement,
  parseCliArgs,
  planLessonPublish,
  publishScaffoldedLesson,
  resolvePullRequestFromApi,
  runPostMerge,
  type MergedPullRequest,
  type PRClassification,
} from '../scripts/post-merge';

const pr = (overrides: Partial<MergedPullRequest> = {}): MergedPullRequest => ({
  number: 1157, title: 'fix(domain): record each in-chat order once', body: '', author: 'imMamdouhaboammar',
  mergedAt: '2026-12-31T00:00:00Z', mergedCommitSha: 'abc1234', headRef: 'fix/orders', baseRef: 'main',
  labels: [], htmlUrl: 'https://github.com/x/y/pull/1157', changedFiles: ['src/domain/orders.ts'],
  ...overrides,
});

const lesson = (header: string): string => `# FL-097: an incident\n\n${header}\n\n## Context\nSomething.\n`;

const fetchStub = (pull: Record<string, unknown>, files: Array<Record<string, unknown>>) =>
  async (url: string) => ({
    ok: true,
    status: 200,
    json: async () => (url.includes('/files') ? files : pull),
  });

/** Awaits a promise that must reject, so the assertion reads without `expect().rejects` typing games. */
async function expectRejects(promise: Promise<unknown>, pattern: RegExp): Promise<void> {
  try {
    await promise;
  } catch (error) {
    expect(String(error)).toMatch(pattern);
    return;
  }
  throw new Error(`expected a rejection matching ${pattern}`);
}

const classification = (isBugFixOrIncident: boolean): PRClassification => ({
  type: isBugFixOrIncident ? 'fix' : 'feat', isBugFixOrIncident, riskLevel: 'LOW', sensitiveDomainsTouched: [],
});

/** A repository with a failure-lessons directory holding the given files. */
function withLessons(files: Record<string, string>, run: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), 'post-merge-'));
  mkdirSync(join(root, 'failure-lessons'), { recursive: true });
  for (const [name, body] of Object.entries(files)) writeFileSync(join(root, 'failure-lessons', name), body, 'utf8');
  try {
    run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe('post-merge automation (#385 follow-up)', () => {
  describe('who belongs in the failure-lesson queue', () => {
    it('does not treat a feature that closes an issue as an incident', () => {
      expect(isBugFixOrIncidentPR('feat(ui): connect a Meta Cloud number', 'Adds the page.\n\nCloses #1150', [])).toBe(false);
      expect(isBugFixOrIncidentPR('feat(ui): connect a Meta Cloud number', 'Fixes #1150', [])).toBe(false);
    });

    it('takes a fix, a security change, a bug label, or a body that names a real failure', () => {
      expect(isBugFixOrIncidentPR('fix(cli): refuse exports inside the data directory', '', [])).toBe(true);
      expect(isBugFixOrIncidentPR('sec: timing safe compare', '', [])).toBe(true);
      expect(isBugFixOrIncidentPR('feat(ui): connect a number', '', ['bug'])).toBe(true);
      expect(isBugFixOrIncidentPR('feat(domain): record orders once', 'The retry path was a regression on crash', [])).toBe(true);
    });
  });

  describe('dedupe', () => {

    it('matches the structured origin pull request', () => {
      withLessons({ '097-an-incident.md': lesson('- **Origin PR:** #1157') }, (root) => {
        const audit = auditFailureLessons(pr(), classification(true), root);
        expect(audit.found).toBe(true);
        expect(audit.foundDedupe).toBe('origin');
        expect(audit.lessonFilePath).toBe('failure-lessons/097-an-incident.md');
      });
    });

    it('does not match a bare number, which is how an issue is cited', () => {
      withLessons({ '097-an-incident.md': lesson('- **Origin PR:** #999\n\nCloses #1157') }, (root) => {
        const audit = auditFailureLessons(pr(), classification(true), root);
        expect(audit.found).toBe(false);
        expect(audit.scaffoldMarkdown).toBeDefined();
      });
    });

    it('still matches a lesson that names the pull request as PR #N', () => {
      withLessons({ '097-an-incident.md': lesson('- **Primary Source:** `src/x.ts`\n\nSee PR #1157 for the fix.') }, (root) => {
        const audit = auditFailureLessons(pr(), classification(true), root);
        expect(audit.found).toBe(true);
        expect(audit.foundDedupe).toBe('legacy');
      });
    });

    it('writes the origin pull request into the draft it scaffolds', () => {
      withLessons({}, (root) => {
        const audit = auditFailureLessons(pr(), classification(true), root);
        expect(audit.scaffoldMarkdown).toContain('- **Origin PR:** #1157');
        expect(audit.scaffoldMarkdown).toContain('- **Merged commit:** `abc1234`');
      });
    });
  });

  describe('reading the pull request the run names', () => {

    it('maps the API pull request and its files', async () => {
      const resolved = await resolvePullRequestFromApi({
        number: 1157,
        repo: 'imMamdouhaboammar/whatsapp-agent',
        token: 'test-token',
        fetchImpl: fetchStub(
          { number: 1157, title: 'fix(domain): record each in-chat order once', body: 'body', user: { login: 'imMamdouhaboammar' }, merged_at: '2026-12-31T00:00:00Z', merge_commit_sha: 'abc1234', head: { ref: 'fix/orders' }, base: { ref: 'main' }, labels: [{ name: 'bug' }], html_url: 'https://github.com/x/y/pull/1157' },
          [{ filename: 'src/domain/orders.ts' }, { filename: 'tests/orders.test.ts' }],
        ),
      });
      expect(resolved.number).toBe(1157);
      expect(resolved.title).toContain('record each in-chat order once');
      expect(resolved.author).toBe('imMamdouhaboammar');
      expect(resolved.labels).toEqual(['bug']);
      expect(resolved.changedFiles).toEqual(['src/domain/orders.ts', 'tests/orders.test.ts']);
      expect(resolved.mergedCommitSha).toBe('abc1234');
    });

    it('refuses to guess when there is no token, and when GitHub answers with an error', async () => {
      await expectRejects(resolvePullRequestFromApi({ number: 1157, repo: 'x/y', token: '' }), /GITHUB_TOKEN/);
      await expectRejects(resolvePullRequestFromApi({
        number: 1157, repo: 'x/y', token: 't',
        fetchImpl: async () => ({ ok: false, status: 404, json: async () => ({}) }),
      }), /404/);
    });

    it('a named pull request is audited through the API, not through the checked-out commit', async () => {
      const report = await runPostMerge({
        prNumber: 1157,
        resolveFromApi: true,
        repo: 'imMamdouhaboammar/whatsapp-agent',
        token: 'test-token',
        dryRun: true,
        fetchImpl: fetchStub(
          { number: 1157, title: 'fix(domain): record each in-chat order once', body: '', user: { login: 'x' }, merged_at: '2026-12-31T00:00:00Z', merge_commit_sha: 'abc1234', head: { ref: 'f' }, base: { ref: 'main' }, labels: [], html_url: 'https://github.com/x/y/pull/1157' },
          [{ filename: 'src/domain/orders.ts' }],
        ),
      });
      expect(report.pr.number).toBe(1157);
      expect(report.pr.title).toContain('record each in-chat order once');
      expect(report.pr.changedFiles).toEqual(['src/domain/orders.ts']);
    });
  });

  describe('publishing the scaffold', () => {
    it('plans a branch, a commit and a pull request that never targets main directly', () => {
      const plan = planLessonPublish(pr(), 'failure-lessons/097-an-incident.md');
      expect(plan.branch).toBe('chore/failure-lesson-pr-1157');
      expect(plan.commitMessage).toBe('docs(failure-lessons): add lesson for PR #1157');
      expect(plan.title).toBe('docs(failure-lessons): add lesson for PR #1157');
      expect(plan.body).toContain('- Origin PR: #1157');
      expect(plan.body).toContain('`failure-lessons/097-an-incident.md`');
    });

    it('commits to the branch and opens the pull request from it', async () => {
      const calls: string[] = [];
      const url = await publishScaffoldedLesson(planLessonPublish(pr(), 'failure-lessons/097-an-incident.md'), {
        run: (command, args) => { calls.push(`${command} ${args.join(' ')}`); },
        openPullRequest: async (input) => { calls.push(`pr ${input.head} -> ${input.base}`); return 'https://github.com/x/y/pull/1'; },
      }, { repo: 'x/y', token: 't' });
      expect(url).toBe('https://github.com/x/y/pull/1');
      expect(calls[0]).toContain('git checkout -b chore/failure-lesson-pr-1157');
      expect(calls.some((call) => call.includes('git add failure-lessons/097-an-incident.md'))).toBe(true);
      expect(calls.some((call) => call.includes('commit -m docs(failure-lessons): add lesson for PR #1157'))).toBe(true);
      expect(calls.some((call) => call.includes('push origin HEAD:refs/heads/chore/failure-lesson-pr-1157'))).toBe(true);
      expect(calls.at(-1)).toBe('pr chore/failure-lesson-pr-1157 -> main');
      expect(calls.some((call) => call.includes('push origin main'))).toBe(false);
    });

    it('stops loudly when the push fails, instead of discarding the draft quietly', async () => {
      await expectRejects(publishScaffoldedLesson(planLessonPublish(pr(), 'failure-lessons/097.md'), {
        run: (command) => { throw new Error(`${command} failed`); },
        openPullRequest: async () => 'https://github.com/x/y/pull/1',
      }, { repo: 'x/y', token: 't' }), /failed/);
    });

    it('refuses to scaffold without a token to publish with, and says the draft was written', async () => {
      const root = mkdtempSync(join(tmpdir(), 'post-merge-'));
      mkdirSync(join(root, 'failure-lessons'), { recursive: true });
      const eventPath = join(root, 'event.json');
      writeFileSync(eventPath, JSON.stringify({
        pull_request: {
          number: 1157, title: 'fix(domain): record each in-chat order once', body: '', merged: true,
          merged_at: '2026-12-31T00:00:00Z', merge_commit_sha: 'abc1234',
          head: { ref: 'fix/orders', sha: 'abc1234' }, base: { ref: 'main' },
          labels: [], html_url: 'https://github.com/x/y/pull/1157', user: { login: 'x' },
        },
      }), 'utf8');
      const previousRepo = process.env.GITHUB_REPOSITORY;
      const previousToken = process.env.GITHUB_TOKEN;
      delete process.env.GITHUB_REPOSITORY;
      delete process.env.GITHUB_TOKEN;
      try {
        await expectRejects(runPostMerge({ projectRoot: root, scaffold: true, eventPath }), /GITHUB_REPOSITORY and GITHUB_TOKEN/);
      } finally {
        if (previousRepo !== undefined) process.env.GITHUB_REPOSITORY = previousRepo;
        if (previousToken !== undefined) process.env.GITHUB_TOKEN = previousToken;
        rmSync(root, { recursive: true, force: true });
      }
    });
  });

  describe('remainder: exclusions, honest scaffold, CLI', () => {
    it('excludes release-please, deps bumps, and lesson PRs from the queue', () => {
      expect(isExcludedFromLessonRequirement('chore(main): release 1.13.0', [], 'release-please--branches--main')).toBe(true);
      expect(isBugFixOrIncidentPR('fix(deps): upgrade baileys', 'crash fix', [])).toBe(false);
      expect(isBugFixOrIncidentPR('fix(cli): refuse exports', '', [], 'chore/failure-lesson-pr-1145')).toBe(false);
    });

    it('scaffolds an honest TODO draft and updates README/index', async () => {
      const root = mkdtempSync(join(tmpdir(), 'post-merge-remainder-'));
      try {
        mkdirSync(join(root, 'failure-lessons'), { recursive: true });
        writeFileSync(join(root, 'failure-lessons', 'README.md'), '# Lessons\n', 'utf8');
        writeFileSync(join(root, 'failure-lessons', 'lessons-index.md'),
          '# Index\n\n| FL-001 | [Old](001-old.md) | X | Y | Check | `a.ts` |\n', 'utf8');
        writeFileSync(join(root, 'failure-lessons', '001-old.md'), lesson('- **Origin PR:** #1'), 'utf8');
        writeFileSync(join(root, 'AGENTS.md'), '# agents\n', 'utf8');
        const eventPath = join(root, 'event.json');
        writeFileSync(eventPath, JSON.stringify({
          pull_request: {
            number: 1157, title: 'fix(domain): record each in-chat order once', body: 'Real evidence.',
            merged: true, merged_at: '2026-12-31T00:00:00Z', merge_commit_sha: 'abc1234',
            head: { ref: 'fix/orders', sha: 'abc1234' }, base: { ref: 'main' },
            labels: [], html_url: 'https://github.com/x/y/pull/1157', user: { login: 'x' },
          },
        }), 'utf8');
        const report = await runPostMerge({ projectRoot: root, scaffold: true, openPr: false, eventPath });
        const slug = report.failureLessonAudit.suggestedSlug;
        const draft = readFileSync(join(root, 'failure-lessons', slug), 'utf8');
        expect(draft).toContain('- **Origin PR:** #1157');
        expect(draft).toContain('TODO(maintainer): confirmed root cause');
        expect(draft).not.toContain('Confirmed**: Root cause identified');
        expect(readFileSync(join(root, 'failure-lessons', 'README.md'), 'utf8')).toContain(slug);
        expect(readFileSync(join(root, 'failure-lessons', 'lessons-index.md'), 'utf8')).toContain('Draft — needs review');
        expect(existsSync(join(root, 'failure-lessons', slug))).toBe(true);
        expect(planLessonPublish(pr(), `failure-lessons/${slug}`).files).toContain('failure-lessons/lessons-index.md');
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('parses --backfill and rejects unknown or invalid args loudly', () => {
      expect(parseCliArgs(['--backfill', '1123,1126', '--no-pr']).backfill).toEqual([1123, 1126]);
      expect(parseCliArgs(['--pr', '1123']).prNumber).toBe(1123);
      expect(() => parseCliArgs(['--pr', 'abc'])).toThrow('invalid --pr');
      expect(() => parseCliArgs(['--nope'])).toThrow('unknown argument');
    });
  });
});
