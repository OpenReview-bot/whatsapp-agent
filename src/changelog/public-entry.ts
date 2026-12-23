import { SCHEMA_VERSION, type ProductChange, type PublicChangelogEntry } from "./schema";

/**
 * Deny-first publication gate projecting a canonical ProductChange into a
 * sanitized PublicChangelogEntry, or returning null when blocked.
 */
const CANONICAL_REF_RE = /^(?:(?:pr|issue):\d+|commit:[0-9a-f]{7,40}|release:[a-zA-Z0-9._-]+)$/i;
const SENSITIVE_QUERY_PARAM_RE = /^(?:token|key|secret|auth|password|sig|signature|access_token|api_key)$/i;

function isPrivateOrLocalHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    return true;
  }
  if (host === '::1' || /^(?:fc|fd|fe80)[0-9a-f:]*$/i.test(host)) {
    return true;
  }
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!ipv4) return false;
  const a = Number(ipv4[1]);
  const b = Number(ipv4[2]);
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function isPublicEvidenceRef(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (CANONICAL_REF_RE.test(trimmed)) return true;
  if (trimmed.startsWith('#') || (trimmed.startsWith('/') && !trimmed.startsWith('//'))) return true;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password || isPrivateOrLocalHostname(parsed.hostname)) return false;
    for (const key of parsed.searchParams.keys()) {
      if (SENSITIVE_QUERY_PARAM_RE.test(key)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function sanitizePublicEvidenceRefs(refs: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const ref of refs) {
    const trimmed = ref.trim();
    if (isPublicEvidenceRef(trimmed) && !seen.has(trimmed)) {
      seen.add(trimmed);
      result.push(trimmed);
    }
  }
  return result;
}

export function projectToPublicEntry(
  change: ProductChange,
  repoSlug: string,
): PublicChangelogEntry | null {
  // 1. Privacy / internal category denial
  if (change.visibility !== "public" || change.category === "internal") {
    return null;
  }

  // 2. Explicit publication hold denial
  if (change.publicationHold === true || change.editorial.reviewStatus === "hold") {
    return null;
  }

  // 3. Multi-PR completion gate
  if (change.completion && !change.completion.isComplete) {
    return null;
  }

  // 4. Evidence claim verification gate: all factual claims must be verified
  if (change.context.claims.length === 0) {
    return null;
  }
  for (const claim of change.context.claims) {
    if (claim.verificationStatus === "contradicted") {
      return null;
    }
    if ((claim.kind === "observed" || claim.kind === "measured") && claim.verificationStatus !== "verified") {
      return null;
    }
    if (claim.evidenceRefs.length === 0) {
      return null;
    }
  }

  const baseUrl = `https://github.com/${repoSlug}`;
  return {
    schemaVersion: SCHEMA_VERSION,
    id: change.id,
    aliases: [...change.aliases],
    ...(change.productChangeKey ? { productChangeKey: change.productChangeKey } : {}),
    category: change.category,
    area: change.area,
    developmentStatus: change.developmentStatus,
    releaseStatus: change.releaseStatus,
    availability: { ...change.availability },
    version: change.version,
    title: change.title,
    summary: change.summary,
    context: {
      why: change.context.why,
      whatChanged: [...change.context.whatChanged],
      impact: change.context.impact,
      claims: change.context.claims.map((c) => ({ ...c, evidenceRefs: sanitizePublicEvidenceRefs(c.evidenceRefs) })),
      ...(change.context.upgradeNotes ? { upgradeNotes: change.context.upgradeNotes } : {}),
      ...(change.context.breakingDetails ? { breakingDetails: change.context.breakingDetails } : {}),
    },
    audience: [...change.audience],
    impactLevel: change.impactLevel,
    dates: { ...change.dates },
    sources: {
      pullRequests: [...change.sources.pullRequests],
      issues: [...change.sources.issues],
      commits: [...change.sources.commits],
    },
    links: {
      pullRequests: change.sources.pullRequests.map((pr) => `${baseUrl}/pull/${pr}`),
      issues: change.sources.issues.map((issue) => `${baseUrl}/issues/${issue}`),
      commits: change.sources.commits.map((sha) => `${baseUrl}/commit/${sha}`),
    },
    supersedes: [...change.supersedes],
    relatedChanges: [...change.relatedChanges],
  };
}
