import { describe, expect, test } from "bun:test";
import path from "node:path";
import {
  correlateChanges,
  type RawCommitRecord,
  type RawIssueRecord,
  type RawPullRequestRecord,
} from "../src/changelog/correlator";
import { readLocalGitHistory } from "../src/changelog/git-history";

const sha = (hex: string): string => hex.padEnd(40, "0").slice(0, 40);

describe("changelog correlator (PR02)", () => {
  test("collapses a 10-commit PR into 1 canonical group with all commit SHAs", () => {
    const commits: RawCommitRecord[] = Array.from({ length: 10 }, (_, idx) => ({
      sha: sha(`a${idx}`),
      parentShas: idx === 0 ? [] : [sha(`a${idx - 1}`)],
      subject: `feat(agent): step ${idx + 1}`,
      body: "",
      authoredAt: `2026-11-27T10:0${idx}:00Z`,
      committedAt: `2026-11-27T10:0${idx}:00Z`,
    }));

    const prs: RawPullRequestRecord[] = [
      {
        number: 127,
        title: "feat(agent): brand source retirement",
        body: "Closes #42",
        mergedAt: "2026-11-27T10:56:15Z",
        mergeCommitSha: sha("b127"),
        commitShas: commits.map((c) => c.sha),
        closingIssueNumbers: [42],
        labels: [],
      },
    ];

    const issues: RawIssueRecord[] = [
      {
        number: 42,
        title: "Retire stale brand sources",
        state: "closed",
        stateReason: "completed",
        closedAt: "2026-11-27T10:56:15Z",
        labels: [],
      },
    ];

    const groups = correlateChanges({ commits, prs, issues });
    expect(groups).toHaveLength(1);
    expect(groups[0]?.id).toBe("change-pr-127-01");
    expect(groups[0]?.pullRequests).toEqual([127]);
    expect(groups[0]?.issues).toEqual([42]);
    expect(groups[0]?.commits).toHaveLength(11); // 10 PR commits + mergeCommitSha
  });

  test("correlates squash merge and rebase merge commits without duplicates", () => {
    const squashSha = sha("c101");
    const rebaseSha1 = sha("d201");
    const rebaseSha2 = sha("d202");

    const commits: RawCommitRecord[] = [
      {
        sha: squashSha,
        parentShas: [sha("0001")],
        subject: "feat(ui): add voice preview (#150)",
        body: "",
        authoredAt: "2026-12-01T10:00:00Z",
        committedAt: "2026-12-01T10:00:00Z",
      },
      {
        sha: rebaseSha1,
        parentShas: [squashSha],
        subject: "fix(ai): handle empty audio",
        body: "",
        authoredAt: "2026-12-02T10:00:00Z",
        committedAt: "2026-12-02T10:00:00Z",
      },
      {
        sha: rebaseSha2,
        parentShas: [rebaseSha1],
        subject: "test(ai): add audio regression test",
        body: "",
        authoredAt: "2026-12-02T10:05:00Z",
        committedAt: "2026-12-02T10:05:00Z",
      },
    ];

    const prs: RawPullRequestRecord[] = [
      {
        number: 150,
        title: "feat(ui): add voice preview",
        body: "",
        mergedAt: "2026-12-01T10:00:00Z",
        mergeCommitSha: squashSha,
        commitShas: [squashSha],
        closingIssueNumbers: [],
        labels: [],
      },
      {
        number: 151,
        title: "fix(ai): handle empty audio",
        body: "",
        mergedAt: "2026-12-02T10:06:00Z",
        mergeCommitSha: null,
        commitShas: [rebaseSha1, rebaseSha2],
        closingIssueNumbers: [],
        labels: [],
      },
    ];

    const groups = correlateChanges({ commits, prs, issues: [] });
    expect(groups).toHaveLength(2);
    expect(groups.map((g) => g.id)).toEqual(["change-pr-151-01", "change-pr-150-01"]);
  });

  test("aggregates multi-PR productChangeKey with completion criteria and preserves aliases", () => {
    const prs: RawPullRequestRecord[] = [
      {
        number: 201,
        title: "feat(domain): coordinator persistence",
        body: "## Product Changelog\n- **Product change key:** agentic-team-coordinator\n- **User-facing change:** Yes",
        mergedAt: "2026-12-03T10:00:00Z",
        mergeCommitSha: sha("e201"),
        commitShas: [sha("e201")],
        closingIssueNumbers: [],
        labels: [],
      },
      {
        number: 202,
        title: "feat(agent): coordinator routing",
        body: "## Product Changelog\n- **Product change key:** agentic-team-coordinator",
        mergedAt: "2026-12-04T10:00:00Z",
        mergeCommitSha: sha("e202"),
        commitShas: [sha("e202")],
        closingIssueNumbers: [],
        labels: [],
      },
    ];

    const groups = correlateChanges({
      commits: [],
      prs,
      issues: [],
      aggregationHints: [
        {
          productChangeKey: "agentic-team-coordinator",
          requiredPRs: [201, 202, 203],
          completionSummary: "Requires API & Cockpit PR #203",
        },
      ],
    });

    expect(groups).toHaveLength(1);
    const group = groups[0];
    expect(group?.id).toBe("change-agentic-team-coordinator");
    expect(group?.pullRequests).toEqual([201, 202]);
    expect(group?.aliases).toContain("change-pr-201-01");
    expect(group?.aliases).toContain("change-pr-202-01");
    expect(group?.completion?.isComplete).toBe(false);
    expect(group?.completion?.completedPRs).toEqual([201, 202]);
    expect(group?.completion?.requiredPRs).toEqual([201, 202, 203]);
  });

  test("excludes not_planned or reopened issues and tracks partial/full reverts", () => {
    const featSha = sha("f001");
    const revertSha = sha("f002");

    const commits: RawCommitRecord[] = [
      {
        sha: featSha,
        parentShas: [],
        subject: "feat(ui): experimental drawer",
        body: "",
        authoredAt: "2026-12-01T10:00:00Z",
        committedAt: "2026-12-01T10:00:00Z",
      },
      {
        sha: revertSha,
        parentShas: [featSha],
        subject: 'revert: "feat(ui): experimental drawer"',
        body: `This reverts commit ${featSha}.`,
        authoredAt: "2026-12-01T12:00:00Z",
        committedAt: "2026-12-01T12:00:00Z",
      },
    ];

    const issues: RawIssueRecord[] = [
      {
        number: 77,
        title: "Duplicate bug",
        state: "closed",
        stateReason: "not_planned",
        closedAt: "2026-12-01T11:00:00Z",
        labels: [],
      },
      {
        number: 78,
        title: "Reopened bug",
        state: "open",
        stateReason: "reopened",
        closedAt: null,
        labels: [],
      },
    ];

    const groups = correlateChanges({ commits, prs: [], issues });
    expect(groups).toHaveLength(1);
    expect(groups[0]?.revertedCommits).toEqual([featSha]);
    expect(groups[0]?.isFullRevert).toBe(true);
    expect(groups[0]?.issues).toEqual([]);
  });
});

describe("local git history backfill (PR02)", () => {
  test("reads real repository commits and deduplicates v1.5.0 PRs idempotently", () => {
    const repoRoot = path.resolve(import.meta.dir, "..");
    const history = readLocalGitHistory(repoRoot, { maxCommits: 500 });
    expect(history.commits.length).toBeGreaterThan(0);

    const groupsA = correlateChanges({
      commits: history.commits,
      prs: history.inferredPrs,
      issues: [],
    });
    const groupsB = correlateChanges({
      commits: history.commits,
      prs: history.inferredPrs,
      issues: [],
    });

    expect(groupsA.map((g) => g.sourceHash)).toEqual(groupsB.map((g) => g.sourceHash));

    // Full-history assertions apply when the checkout is not shallow (fetch-depth: 1).
    if (history.commits.length > 10) {
      const release = history.tags.find((tag) => tag.name === "v1.5.0");
      if (!release) throw new Error("Full checkout is missing the v1.5.0 fixture tag");

      // Anchor the historical fixture to its release, not the rolling HEAD window.
      const archived = readLocalGitHistory(repoRoot, { ref: release.targetSha, maxCommits: 500 });
      const releaseGroups = correlateChanges({
        commits: archived.commits,
        prs: archived.inferredPrs,
        issues: [],
      });
      const brandGroups = releaseGroups.filter((group) =>
        group.commits.some((commit) => commit.startsWith("d2f2417") || commit.startsWith("59a12ac")),
      );
      expect(brandGroups).toHaveLength(1);
      expect(brandGroups[0]?.commits.some((commit) => commit.startsWith("d2f2417"))).toBe(true);
      expect(brandGroups[0]?.commits.some((commit) => commit.startsWith("59a12ac"))).toBe(true);
    }
  });
});
