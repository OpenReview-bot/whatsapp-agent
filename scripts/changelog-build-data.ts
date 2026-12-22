import fs from "node:fs";
import path from "node:path";
import { correlateChanges } from "../src/changelog/correlator";
import { readLocalGitHistory } from "../src/changelog/git-history";
import {
  buildPublicationArtifacts,
  createChangelogAiAdapter,
  runChangelogPipeline,
  type EnrichmentCache,
} from "../src/changelog/intelligence";
import type { ReleaseRecord } from "../src/changelog/lifecycle";
import { generateRssFeed } from "../src/changelog/rss";
import {
  parseEditorialLedger,
  parsePublicationManifest,
  SCHEMA_VERSION,
  type EditorialLedger,
} from "../src/changelog/schema";

const REPO_SLUG = process.env.CHANGELOG_REPO_SLUG ?? "imMamdouhaboammar/whatsapp-agent";
const SITE_URL =
  process.env.CHANGELOG_SITE_URL ?? "https://immamdouhaboammar.github.io/whatsapp-agent";

function readJsonIfExists(filePath: string): unknown {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function parseEnrichmentCache(raw: unknown): EnrichmentCache {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  const cache: EnrichmentCache = {};
  for (const [key, val] of Object.entries(raw)) {
    if (
      val &&
      typeof val === "object" &&
      !Array.isArray(val) &&
      "sourceHash" in val &&
      "suggestion" in val
    ) {
      Object.assign(cache, { [key]: val });
    }
  }
  return cache;
}

function buildAncestryChecker(repoRoot: string): (commitSha: string, tagSha: string) => boolean {
  const cache = new Map<string, boolean>();
  return (commitSha: string, tagSha: string): boolean => {
    const key = `${commitSha}:${tagSha}`;
    const hit = cache.get(key);
    if (hit !== undefined) return hit;

    const proc = Bun.spawnSync(
      ["git", "-C", repoRoot, "merge-base", "--is-ancestor", commitSha, tagSha],
      { stdout: "ignore", stderr: "ignore" },
    );
    const result = proc.exitCode === 0;
    cache.set(key, result);
    return result;
  };
}

function mainPreviewCommit(repoRoot: string): void {
  const history = readLocalGitHistory(repoRoot, { maxCommits: 1 });
  const head = history.commits[0];
  if (!head) {
    console.log("[changelog] No commits found in HEAD.");
    return;
  }
  const groups = correlateChanges({
    commits: [head],
    prs: history.inferredPrs,
    issues: [],
  });
  const first = groups[0];
  console.log(
    `[changelog:preview] ${head.sha.slice(0, 7)} -> ${first?.id ?? "skipped"} (${first?.primaryTitle ?? head.subject})`,
  );
}

async function main(): Promise<void> {
  const repoRoot = path.resolve(import.meta.dir, "..");
  const args = new Set(process.argv.slice(2));

  if (args.has("--preview-commit")) {
    mainPreviewCommit(repoRoot);
    return;
  }

  const editorialPath = path.join(repoRoot, "changelog", "editorial.json");
  const rawEditorial = readJsonIfExists(editorialPath);
  let editorialLedger: EditorialLedger = {
    schemaVersion: SCHEMA_VERSION,
    entries: [],
    overrides: {},
  };
  if (rawEditorial !== null) {
    const decoded = parseEditorialLedger(rawEditorial);
    if (!decoded.ok) {
      throw new Error(`Invalid changelog/editorial.json: ${decoded.error}`);
    }
    editorialLedger = decoded.value;
  }

  if (args.has("--validate-only")) {
    const manifestPath = path.join(
      repoRoot,
      "changelog-site",
      "public",
      "data",
      "publication-manifest.json",
    );
    const rawManifest = readJsonIfExists(manifestPath);
    if (rawManifest !== null) {
      const parsed = parsePublicationManifest(rawManifest);
      if (!parsed.ok) {
        throw new Error(`Invalid publication-manifest.json: ${parsed.error}`);
      }
    }
    console.log("[changelog:validate] editorial.json and manifest contracts valid.");
    return;
  }

  const history = readLocalGitHistory(repoRoot);
  const headSha = history.commits[0]?.sha;
  if (!headSha) {
    throw new Error("Cannot build changelog: repository has no commits.");
  }

  const releases: ReleaseRecord[] = history.tags.map((tag) => ({
    version: tag.name.replace(/^v/, ""),
    tagName: tag.name,
    tagSha: tag.targetSha,
    releasedAt: tag.createdAt,
    isDraft: false,
    isPrerelease: tag.name.includes("-"),
  }));

  const latestRelease = releases.at(-1)?.version ?? "unreleased";

  const cachePath = path.join(repoRoot, ".cache", "changelog-enrichment.json");
  const rawCache = readJsonIfExists(cachePath);
  const initialCache = parseEnrichmentCache(rawCache);

  const groups = correlateChanges({
    commits: history.commits,
    prs: history.inferredPrs,
    issues: [],
  });

  const pipelineOut = await runChangelogPipeline({
    groups,
    releases,
    isAncestor: buildAncestryChecker(repoRoot),
    editorialLedger,
    cache: initialCache,
    aiAdapter: args.has("--no-ai") ? null : createChangelogAiAdapter(),
  });

  const artifacts = buildPublicationArtifacts({
    entries: pipelineOut.entries,
    repoSlug: REPO_SLUG,
    sourceHeadSha: headSha,
    latestRelease,
    generatedAt: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
  });

  const outDataDir = path.join(repoRoot, "changelog-site", "public", "data");
  const outPublicDir = path.join(repoRoot, "changelog-site", "public");
  fs.mkdirSync(outDataDir, { recursive: true });
  fs.mkdirSync(path.dirname(cachePath), { recursive: true });

  fs.writeFileSync(
    path.join(outDataDir, "entries.json"),
    JSON.stringify(artifacts.publicEntries, null, 2) + "\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(outDataDir, "publication-manifest.json"),
    JSON.stringify(artifacts.manifest, null, 2) + "\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(outPublicDir, "feed.xml"),
    generateRssFeed(artifacts.publicEntries, {
      title: "WhatsApp Agent Product Updates",
      siteUrl: SITE_URL,
      description: "Verified product features, improvements, fixes, and security updates.",
    }),
    "utf8",
  );
  fs.writeFileSync(cachePath, JSON.stringify(pipelineOut.cache, null, 2) + "\n", "utf8");

  console.log(
    `[changelog:build-data] Emitted ${artifacts.publicEntries.length} public entries (latest v${latestRelease}, head ${headSha.slice(0, 7)})`,
  );
}

main().catch((err: unknown) => {
  console.error("[changelog:build-data] Failed:", err);
  process.exit(1);
});
