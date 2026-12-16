import type { RawCommitRecord, RawPullRequestRecord } from "./correlator";
import { buildSpawnEnv } from "../spawn-env";

export interface GitTagRecord {
  name: string;
  targetSha: string;
  createdAt: string;
}

export interface LocalGitHistory {
  commits: RawCommitRecord[];
  tags: GitTagRecord[];
  inferredPrs: RawPullRequestRecord[];
}

const RECORD_SEP = "\x1e";
const FIELD_SEP = "\x1f";
const MERGE_PR_RE = /^Merge pull request #(\d+)\b/i;
const SQUASH_PR_RE = /\(#(\d+)\)\s*$/;
const SEMVER_TAG_RE = /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

function runGit(repoRoot: string, args: string[]): string {
  const proc = Bun.spawnSync(["git", "-C", repoRoot, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    // Baseline only: a stray GIT_DIR/GIT_WORK_TREE in the parent env must not redirect these reads.
    env: buildSpawnEnv(process.env),
  });
  if (proc.exitCode !== 0) {
    const stderr = new TextDecoder().decode(proc.stderr).trim();
    throw new Error(`git ${args[0] ?? ""} failed: ${stderr}`);
  }
  return new TextDecoder().decode(proc.stdout);
}

function toIsoUtc(raw: string): string {
  const parsed = Date.parse(raw.trim());
  if (Number.isNaN(parsed)) {
    return "1970-01-01T00:00:00Z";
  }
  return new Date(parsed).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/**
 * Reads commits, SemVer tags, and inferred PR groupings from local Git history
 * for deterministic historical backfill.
 */
export function readLocalGitHistory(
  repoRoot: string,
  options: { maxCommits?: number; ref?: string } = {},
): LocalGitHistory {
  const ref = options.ref ?? "HEAD";
  const maxArgs = options.maxCommits ? [`-n`, String(options.maxCommits)] : [];
  const format = `%H${FIELD_SEP}%P${FIELD_SEP}%aI${FIELD_SEP}%cI${FIELD_SEP}%an${FIELD_SEP}%s${FIELD_SEP}%b${RECORD_SEP}`;

  const logOutput = runGit(repoRoot, ["log", ref, ...maxArgs, `--format=${format}`]);
  const commits: RawCommitRecord[] = [];

  for (const rawRecord of logOutput.split(RECORD_SEP)) {
    const trimmed = rawRecord.trim();
    if (trimmed.length === 0) continue;
    const fields = trimmed.split(FIELD_SEP);
    const sha = (fields[0] ?? "").trim().toLowerCase();
    if (!/^[0-9a-f]{40}$/.test(sha)) continue;

    const parentShas = (fields[1] ?? "")
      .trim()
      .split(/\s+/)
      .filter((p) => /^[0-9a-f]{40}$/.test(p));
    const authoredAt = toIsoUtc(fields[2] ?? "");
    const committedAt = toIsoUtc(fields[3] ?? "");
    const authorName = (fields[4] ?? "").trim();
    const subject = (fields[5] ?? "").trim();
    const body = (fields[6] ?? "").trim();

    commits.push({
      sha,
      parentShas,
      subject,
      body,
      authoredAt,
      committedAt,
      ...(authorName ? { authorName } : {}),
    });
  }

  // Read SemVer tags sorted by creatordate
  const tagOutput = runGit(repoRoot, [
    "for-each-ref",
    "refs/tags",
    "--sort=creatordate",
    `--format=%(refname:short)${FIELD_SEP}%(*objectname)${FIELD_SEP}%(objectname)${FIELD_SEP}%(creatordate:iso-strict)`,
  ]);
  const tags: GitTagRecord[] = [];
  for (const line of tagOutput.split(/\r?\n/)) {
    if (line.trim().length === 0) continue;
    const [name = "", peeledSha = "", objSha = "", dateStr = ""] = line.split(FIELD_SEP);
    if (!SEMVER_TAG_RE.test(name.trim())) continue;
    const targetSha = (peeledSha.trim() || objSha.trim()).toLowerCase();
    if (!/^[0-9a-f]{40}$/.test(targetSha)) continue;
    tags.push({
      name: name.trim(),
      targetSha,
      createdAt: toIsoUtc(dateStr),
    });
  }

  // Infer PR records from merge/squash commits in local history
  const inferredPrMap = new Map<number, RawPullRequestRecord>();
  const commitBySha = new Map<string, RawCommitRecord>(commits.map((c) => [c.sha, c]));

  const collectMergeBranchCommits = (mainParent: string, sideParent: string): string[] => {
    // Collect bounded first-parent spine from mainParent to avoid claiming main history
    const mainSpine = new Set<string>();
    let cursor: string | undefined = mainParent;
    for (let step = 0; step < 500 && cursor; step++) {
      mainSpine.add(cursor);
      cursor = commitBySha.get(cursor)?.parentShas[0];
    }

    const collected: string[] = [];
    const visited = new Set<string>();
    const queue: string[] = [sideParent];
    while (queue.length > 0 && collected.length < 200) {
      const current = queue.shift();
      if (!current || visited.has(current) || mainSpine.has(current)) continue;
      visited.add(current);
      collected.push(current);
      const rec = commitBySha.get(current);
      if (rec) {
        for (const p of rec.parentShas) {
          if (!visited.has(p) && !mainSpine.has(p)) {
            queue.push(p);
          }
        }
      }
    }
    return collected;
  };

  for (const commit of commits) {
    const mergeMatch = MERGE_PR_RE.exec(commit.subject);
    const squashMatch = SQUASH_PR_RE.exec(commit.subject);
    const prStr = mergeMatch?.[1] ?? squashMatch?.[1];
    if (!prStr) continue;

    const prNumber = Number.parseInt(prStr, 10);
    if (!Number.isInteger(prNumber) || prNumber <= 0) continue;

    const memberShas = new Set<string>([commit.sha]);
    let title = commit.subject;
    if (mergeMatch && commit.parentShas.length >= 2) {
      const mainParent = commit.parentShas[0];
      const sideParent = commit.parentShas[1];
      if (mainParent && sideParent) {
        const branchShas = collectMergeBranchCommits(mainParent, sideParent);
        for (const s of branchShas) memberShas.add(s);
        // Prefer the first non-fix/non-merge commit subject on the PR branch as title
        const sideTitle = branchShas
          .map((s) => commitBySha.get(s)?.subject)
          .find((s): s is string => typeof s === "string" && !MERGE_PR_RE.test(s));
        if (sideTitle) {
          title = sideTitle;
        }
      }
    }

    const existing = inferredPrMap.get(prNumber);
    if (existing) {
      for (const s of memberShas) {
        if (!existing.commitShas.includes(s)) existing.commitShas.push(s);
      }
    } else {
      inferredPrMap.set(prNumber, {
        number: prNumber,
        title,
        body: commit.body,
        mergedAt: commit.committedAt,
        mergeCommitSha: commit.sha,
        commitShas: [...memberShas],
        closingIssueNumbers: [],
        labels: [],
      });
    }
  }

  return {
    commits,
    tags,
    inferredPrs: [...inferredPrMap.values()].toSorted((a, b) => a.number - b.number),
  };
}
