export const SCHEMA_VERSION = 1 as const;

export const CHANGELOG_CATEGORIES = [
  "feature",
  "improvement",
  "fix",
  "performance",
  "security",
  "breaking",
  "internal",
] as const;
export type ChangelogCategory = (typeof CHANGELOG_CATEGORIES)[number];

export const DEVELOPMENT_STATUSES = [
  "planned",
  "in_progress",
  "merged",
  "reverted",
] as const;
export type DevelopmentStatus = (typeof DEVELOPMENT_STATUSES)[number];

export const RELEASE_STATUSES = ["unreleased", "released", "withdrawn"] as const;
export type ReleaseStatus = (typeof RELEASE_STATUSES)[number];

export const AVAILABILITY_STATUSES = [
  "unknown",
  "disabled",
  "partial",
  "available",
] as const;
export type AvailabilityStatus = (typeof AVAILABILITY_STATUSES)[number];

export const VISIBILITY_LEVELS = ["public", "internal"] as const;
export type VisibilityLevel = (typeof VISIBILITY_LEVELS)[number];

export const AUDIENCE_ROLES = ["business-owner", "operator", "developer"] as const;
export type AudienceRole = (typeof AUDIENCE_ROLES)[number];

export const IMPACT_LEVELS = ["low", "medium", "high", "critical"] as const;
export type ImpactLevel = (typeof IMPACT_LEVELS)[number];

export const CLAIM_KINDS = ["observed", "expected", "measured"] as const;
export type ClaimKind = (typeof CLAIM_KINDS)[number];

export const CLAIM_VERIFICATION_STATUSES = [
  "verified",
  "unverified",
  "contradicted",
] as const;
export type ClaimVerificationStatus = (typeof CLAIM_VERIFICATION_STATUSES)[number];

export const EDITORIAL_METHODS = ["deterministic", "ai", "human"] as const;
export type EditorialMethod = (typeof EDITORIAL_METHODS)[number];

export const REVIEW_STATUSES = ["unreviewed", "approved", "hold"] as const;
export type ReviewStatus = (typeof REVIEW_STATUSES)[number];

export interface EvidenceClaim {
  text: string;
  kind: ClaimKind;
  evidenceRefs: string[];
  verificationStatus: ClaimVerificationStatus;
}

export interface CompletionCriteria {
  requiredPRs: number[];
  completedPRs: number[];
  isComplete: boolean;
  summary?: string;
}

export interface AvailabilityInfo {
  status: AvailabilityStatus;
  requiresConfiguration: boolean;
  flagName?: string;
  notes?: string;
}

export interface ChangeContext {
  why: string;
  whatChanged: string[];
  impact: string;
  claims: EvidenceClaim[];
  upgradeNotes?: string;
  breakingDetails?: string;
}

export interface ChangeDates {
  mergedAt: string | null;
  releasedAt: string | null;
  publishedAt: string | null;
}

export interface ChangeSources {
  pullRequests: number[];
  issues: number[];
  commits: string[];
  revertedCommits: string[];
}

export interface EditorialMetadata {
  method: EditorialMethod;
  reviewStatus: ReviewStatus;
  sourceHash: string;
  promptVersion: string;
  modelId: string;
}

export interface ProductChange {
  schemaVersion: 1;
  id: string;
  aliases: string[];
  productChangeKey?: string;
  completion?: CompletionCriteria;
  category: ChangelogCategory;
  area: string;
  visibility: VisibilityLevel;
  publicationHold?: boolean;
  developmentStatus: DevelopmentStatus;
  releaseStatus: ReleaseStatus;
  availability: AvailabilityInfo;
  version: string;
  title: string;
  summary: string;
  context: ChangeContext;
  audience: AudienceRole[];
  impactLevel: ImpactLevel;
  dates: ChangeDates;
  sources: ChangeSources;
  editorial: EditorialMetadata;
  supersedes: string[];
  relatedChanges: string[];
}

export interface PublicChangelogEntry {
  schemaVersion: 1;
  id: string;
  aliases: string[];
  productChangeKey?: string;
  category: Exclude<ChangelogCategory, "internal">;
  area: string;
  developmentStatus: DevelopmentStatus;
  releaseStatus: ReleaseStatus;
  availability: AvailabilityInfo;
  version: string;
  title: string;
  summary: string;
  context: ChangeContext;
  audience: AudienceRole[];
  impactLevel: ImpactLevel;
  dates: ChangeDates;
  sources: {
    pullRequests: number[];
    issues: number[];
    commits: string[];
  };
  links: {
    pullRequests: string[];
    issues: string[];
    commits: string[];
  };
  supersedes: string[];
  relatedChanges: string[];
}

export interface PublicationManifest {
  schemaVersion: 1;
  sourceHeadSha: string;
  generatedAt: string;
  latestRelease: string;
  entryCount: number;
  contentHash: string;
}

export interface EditorialLedger {
  schemaVersion: 1;
  entries: ProductChange[];
  overrides: Record<string, Record<string, unknown>>;
}

export type DecodeResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string };

const FULL_SHA_RE = /^[0-9a-f]{40}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const SEMVER_OR_UNRELEASED_RE = /^(?:unreleased|\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/;
const CHANGE_ID_RE = /^change-[a-z0-9-]+$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isEnumValue<T extends string>(
  value: unknown,
  allowed: readonly T[],
): value is T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isPositiveIntArray(value: unknown): value is number[] {
  return (
    Array.isArray(value) &&
    value.every((item) => typeof item === "number" && Number.isInteger(item) && item > 0)
  );
}

function isValidIsoUtcOrNull(value: unknown): value is string | null {
  if (value === null) return true;
  if (typeof value !== "string" || !ISO_UTC_RE.test(value)) return false;
  return !Number.isNaN(Date.parse(value));
}

function parseEvidenceClaim(raw: unknown, index: number): DecodeResult<EvidenceClaim> {
  if (!isRecord(raw)) {
    return { ok: false, error: `claims[${index}] must be an object` };
  }
  if (typeof raw.text !== "string" || raw.text.trim().length === 0) {
    return { ok: false, error: `claims[${index}].text must be a non-empty string` };
  }
  if (!isEnumValue(raw.kind, CLAIM_KINDS)) {
    return { ok: false, error: `claims[${index}].kind is invalid` };
  }
  if (!isStringArray(raw.evidenceRefs)) {
    return { ok: false, error: `claims[${index}].evidenceRefs must be a string[]` };
  }
  if (!isEnumValue(raw.verificationStatus, CLAIM_VERIFICATION_STATUSES)) {
    return { ok: false, error: `claims[${index}].verificationStatus is invalid` };
  }
  return {
    ok: true,
    value: {
      text: raw.text,
      kind: raw.kind,
      evidenceRefs: raw.evidenceRefs,
      verificationStatus: raw.verificationStatus,
    },
  };
}

/**
 * Builds a deterministic, date-free canonical ID for a ProductChange.
 */
export function buildCanonicalChangeId(input: {
  productChangeKey?: string;
  prNumber?: number;
  index?: number;
  commitSha?: string;
}): string {
  if (input.productChangeKey && input.productChangeKey.trim().length > 0) {
    const slug = input.productChangeKey
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "");
    if (slug.length > 0) {
      return `change-${slug}`;
    }
  }
  if (typeof input.prNumber === "number" && Number.isInteger(input.prNumber) && input.prNumber > 0) {
    const idx = String(input.index ?? 1).padStart(2, "0");
    return `change-pr-${input.prNumber}-${idx}`;
  }
  if (input.commitSha && FULL_SHA_RE.test(input.commitSha)) {
    return `change-commit-${input.commitSha}`;
  }
  throw new Error("Cannot build canonical change ID without productChangeKey, prNumber, or 40-char commitSha");
}

function parseChangeContext(raw: unknown): DecodeResult<ChangeContext> {
  if (!isRecord(raw)) {
    return { ok: false, error: "context must be an object" };
  }
  if (typeof raw.why !== "string" || typeof raw.impact !== "string") {
    return { ok: false, error: "context.why and context.impact must be strings" };
  }
  if (!isStringArray(raw.whatChanged)) {
    return { ok: false, error: "context.whatChanged must be string[]" };
  }
  if (!Array.isArray(raw.claims)) {
    return { ok: false, error: "context.claims must be an array" };
  }
  const claims: EvidenceClaim[] = [];
  for (let i = 0; i < raw.claims.length; i++) {
    const parsedClaim = parseEvidenceClaim(raw.claims[i], i);
    if (!parsedClaim.ok) return parsedClaim;
    claims.push(parsedClaim.value);
  }
  return {
    ok: true,
    value: {
      why: raw.why,
      whatChanged: raw.whatChanged,
      impact: raw.impact,
      claims,
      ...(typeof raw.upgradeNotes === "string" ? { upgradeNotes: raw.upgradeNotes } : {}),
      ...(typeof raw.breakingDetails === "string" ? { breakingDetails: raw.breakingDetails } : {}),
    },
  };
}

/**
 * Validates and decodes an untrusted payload into a canonical ProductChange.
 */
export function parseProductChange(raw: unknown): DecodeResult<ProductChange> {
  if (!isRecord(raw)) {
    return { ok: false, error: "ProductChange must be an object" };
  }
  if (raw.schemaVersion !== SCHEMA_VERSION) {
    return { ok: false, error: "Unsupported schemaVersion" };
  }
  if (typeof raw.id !== "string" || !CHANGE_ID_RE.test(raw.id)) {
    return { ok: false, error: "Invalid canonical id" };
  }
  if (!isStringArray(raw.aliases)) {
    return { ok: false, error: "aliases must be string[]" };
  }
  if (!isEnumValue(raw.category, CHANGELOG_CATEGORIES)) {
    return { ok: false, error: "Invalid category" };
  }
  if (typeof raw.area !== "string" || raw.area.trim().length === 0) {
    return { ok: false, error: "area must be a non-empty string" };
  }
  if (!isEnumValue(raw.visibility, VISIBILITY_LEVELS)) {
    return { ok: false, error: "Invalid visibility" };
  }
  if (!isEnumValue(raw.developmentStatus, DEVELOPMENT_STATUSES)) {
    return { ok: false, error: "Invalid developmentStatus" };
  }
  if (!isEnumValue(raw.releaseStatus, RELEASE_STATUSES)) {
    return { ok: false, error: "Invalid releaseStatus" };
  }
  if (!isRecord(raw.availability) || !isEnumValue(raw.availability.status, AVAILABILITY_STATUSES)) {
    return { ok: false, error: "Invalid availability" };
  }
  if (typeof raw.availability.requiresConfiguration !== "boolean") {
    return { ok: false, error: "availability.requiresConfiguration must be boolean" };
  }
  if (typeof raw.version !== "string" || !SEMVER_OR_UNRELEASED_RE.test(raw.version)) {
    return { ok: false, error: "Invalid version" };
  }
  if (typeof raw.title !== "string" || raw.title.trim().length === 0) {
    return { ok: false, error: "title must be a non-empty string" };
  }
  if (typeof raw.summary !== "string") {
    return { ok: false, error: "summary must be a string" };
  }
  const contextRes = parseChangeContext(raw.context);
  if (!contextRes.ok) return contextRes;

  if (!Array.isArray(raw.audience) || !raw.audience.every((role) => isEnumValue(role, AUDIENCE_ROLES))) {
    return { ok: false, error: "Invalid audience" };
  }
  if (!isEnumValue(raw.impactLevel, IMPACT_LEVELS)) {
    return { ok: false, error: "Invalid impactLevel" };
  }
  if (
    !isRecord(raw.dates) ||
    !isValidIsoUtcOrNull(raw.dates.mergedAt) ||
    !isValidIsoUtcOrNull(raw.dates.releasedAt) ||
    !isValidIsoUtcOrNull(raw.dates.publishedAt)
  ) {
    return { ok: false, error: "Invalid dates" };
  }
  if (
    !isRecord(raw.sources) ||
    !isPositiveIntArray(raw.sources.pullRequests) ||
    !isPositiveIntArray(raw.sources.issues) ||
    !isStringArray(raw.sources.commits) ||
    !raw.sources.commits.every((sha) => FULL_SHA_RE.test(sha)) ||
    !isStringArray(raw.sources.revertedCommits) ||
    !raw.sources.revertedCommits.every((sha) => FULL_SHA_RE.test(sha))
  ) {
    return { ok: false, error: "Invalid sources (commits must be 40-char lowercase hex SHAs)" };
  }
  if (
    !isRecord(raw.editorial) ||
    !isEnumValue(raw.editorial.method, EDITORIAL_METHODS) ||
    !isEnumValue(raw.editorial.reviewStatus, REVIEW_STATUSES) ||
    typeof raw.editorial.sourceHash !== "string" ||
    !SHA256_RE.test(raw.editorial.sourceHash) ||
    typeof raw.editorial.promptVersion !== "string" ||
    typeof raw.editorial.modelId !== "string"
  ) {
    return { ok: false, error: "Invalid editorial metadata" };
  }
  if (!isStringArray(raw.supersedes) || !isStringArray(raw.relatedChanges)) {
    return { ok: false, error: "supersedes and relatedChanges must be string[]" };
  }

  let completion: CompletionCriteria | undefined;
  if (raw.completion !== undefined) {
    if (
      !isRecord(raw.completion) ||
      !isPositiveIntArray(raw.completion.requiredPRs) ||
      !isPositiveIntArray(raw.completion.completedPRs) ||
      typeof raw.completion.isComplete !== "boolean"
    ) {
      return { ok: false, error: "Invalid completion criteria" };
    }
    completion = {
      requiredPRs: raw.completion.requiredPRs,
      completedPRs: raw.completion.completedPRs,
      isComplete: raw.completion.isComplete,
      ...(typeof raw.completion.summary === "string" ? { summary: raw.completion.summary } : {}),
    };
  }

  return {
    ok: true,
    value: {
      schemaVersion: SCHEMA_VERSION,
      id: raw.id,
      aliases: raw.aliases,
      ...(typeof raw.productChangeKey === "string" ? { productChangeKey: raw.productChangeKey } : {}),
      ...(completion ? { completion } : {}),
      category: raw.category,
      area: raw.area,
      visibility: raw.visibility,
      ...(typeof raw.publicationHold === "boolean" ? { publicationHold: raw.publicationHold } : {}),
      developmentStatus: raw.developmentStatus,
      releaseStatus: raw.releaseStatus,
      availability: {
        status: raw.availability.status,
        requiresConfiguration: raw.availability.requiresConfiguration,
        ...(typeof raw.availability.flagName === "string" ? { flagName: raw.availability.flagName } : {}),
        ...(typeof raw.availability.notes === "string" ? { notes: raw.availability.notes } : {}),
      },
      version: raw.version,
      title: raw.title,
      summary: raw.summary,
      context: contextRes.value,
      audience: raw.audience,
      impactLevel: raw.impactLevel,
      dates: {
        mergedAt: raw.dates.mergedAt,
        releasedAt: raw.dates.releasedAt,
        publishedAt: raw.dates.publishedAt,
      },
      sources: {
        pullRequests: raw.sources.pullRequests,
        issues: raw.sources.issues,
        commits: raw.sources.commits,
        revertedCommits: raw.sources.revertedCommits,
      },
      editorial: {
        method: raw.editorial.method,
        reviewStatus: raw.editorial.reviewStatus,
        sourceHash: raw.editorial.sourceHash,
        promptVersion: raw.editorial.promptVersion,
        modelId: raw.editorial.modelId,
      },
      supersedes: raw.supersedes,
      relatedChanges: raw.relatedChanges,
    },
  };
}

/**
 * Validates a PublicationManifest used by the CI freshness gate.
 */
export function parsePublicationManifest(raw: unknown): DecodeResult<PublicationManifest> {
  if (!isRecord(raw)) {
    return { ok: false, error: "PublicationManifest must be an object" };
  }
  if (raw.schemaVersion !== SCHEMA_VERSION) {
    return { ok: false, error: "Unsupported manifest schemaVersion" };
  }
  if (typeof raw.sourceHeadSha !== "string" || !FULL_SHA_RE.test(raw.sourceHeadSha)) {
    return { ok: false, error: "sourceHeadSha must be a 40-char lowercase hex SHA" };
  }
  if (!isValidIsoUtcOrNull(raw.generatedAt) || raw.generatedAt === null) {
    return { ok: false, error: "generatedAt must be an ISO-8601 UTC string" };
  }
  if (typeof raw.latestRelease !== "string" || raw.latestRelease.trim().length === 0) {
    return { ok: false, error: "latestRelease must be a non-empty string" };
  }
  if (typeof raw.entryCount !== "number" || !Number.isInteger(raw.entryCount) || raw.entryCount < 0) {
    return { ok: false, error: "entryCount must be a non-negative integer" };
  }
  if (typeof raw.contentHash !== "string" || !SHA256_RE.test(raw.contentHash)) {
    return { ok: false, error: "contentHash must be a 64-char sha256 hex string" };
  }
  return {
    ok: true,
    value: {
      schemaVersion: SCHEMA_VERSION,
      sourceHeadSha: raw.sourceHeadSha,
      generatedAt: raw.generatedAt,
      latestRelease: raw.latestRelease,
      entryCount: raw.entryCount,
      contentHash: raw.contentHash,
    },
  };
}

/**
 * Validates the authoritative human-editorial ledger (`changelog/editorial.json`).
 */
export function parseEditorialLedger(raw: unknown): DecodeResult<EditorialLedger> {
  if (!isRecord(raw)) {
    return { ok: false, error: "EditorialLedger must be an object" };
  }
  if (raw.schemaVersion !== SCHEMA_VERSION) {
    return { ok: false, error: "Unsupported ledger schemaVersion" };
  }
  if (!Array.isArray(raw.entries)) {
    return { ok: false, error: "entries must be an array" };
  }
  const entries: ProductChange[] = [];
  for (let i = 0; i < raw.entries.length; i++) {
    const res = parseProductChange(raw.entries[i]);
    if (!res.ok) {
      return { ok: false, error: `entries[${i}]: ${res.error}` };
    }
    entries.push(res.value);
  }
  if (!isRecord(raw.overrides)) {
    return { ok: false, error: "overrides must be a record" };
  }
  const overrides: Record<string, Record<string, unknown>> = {};
  for (const [key, val] of Object.entries(raw.overrides)) {
    if (!isRecord(val)) {
      return { ok: false, error: `overrides.${key} must be an object` };
    }
    overrides[key] = val;
  }
  return {
    ok: true,
    value: {
      schemaVersion: SCHEMA_VERSION,
      entries,
      overrides,
    },
  };
}
