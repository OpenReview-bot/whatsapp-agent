import type {
  ChatMessage,
  GroupMetadataDto,
  GroupParticipantOutcomeDto,
  AgentDraft,
  AgentDecision,
  DesignedVoiceRecord,
} from './types';
import { record, responseContracts } from './response-contracts';
import { BASE_URL, brandPath, brandRequest, type BrandScope, type BrandSourceInput } from './http';

/** DTOs, result shapes and the brand brain client shared by the dashboard API client modules. */

/** #501 slice 2: a group mutation either executed or waits on owner confirmation. */
export interface GroupMutationResult {
  group?: GroupMetadataDto;
  refreshed?: boolean;
  changedFields?: string[];
  /** #962: whether the group read back after a settings write shows the change. */
  verification?: 'verified' | 'not_verified' | 'unverifiable';
  mismatchedFields?: string[];
  results?: GroupParticipantOutcomeDto[];
  added?: string[];
  refused?: Array<{ jid: string; reason: string }>;
  left?: boolean;
  confirmationRequired?: boolean;
  confirmationToken?: string;
  expiresAt?: number;
  summary?: { action: string; groupId: string; targets: string[]; destructiveReasons: string[] };
}

/** #258 slice 9: a designed voice is only usable with its consented record. */
export function isDesignedVoiceRecord(value: unknown): value is DesignedVoiceRecord {
  if (!record(value) || value.provider !== 'google' || typeof value.providerVoiceId !== 'string' || !/^voice_[A-Za-z0-9_-]{1,154}$/.test(value.providerVoiceId)) return false;
  if (value.createdBy !== 'owner' && value.createdBy !== 'mcp') return false;
  if (typeof value.createdAt !== 'string' || Number.isNaN(Date.parse(value.createdAt))) return false;
  const consent = value.consent;
  if (!record(consent) || consent.attested !== true || typeof consent.attestedAt !== 'string' || Number.isNaN(Date.parse(consent.attestedAt))) return false;
  // #258 slice 13: clone provenance and the clone consent statement
  // must agree; a cloned voice under the design statement is invalid.
  // #258 slice 14: retained samples require the retention consent
  // fields (plus donor retention consent for donor clones) and a
  // bounded expiry; non-retained records carry no retention fields.
  if (value.clone !== undefined) {
    const clone = value.clone;
    if (consent.statement !== 'voice-clone-consent-v1' || !record(clone)) return false;
    if (clone.sampleOwnership !== 'own_voice' && clone.sampleOwnership !== 'consented_donor') return false;
    if (typeof clone.sourceAudioSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(clone.sourceAudioSha256)) return false;
    if (typeof clone.consentAudioSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(clone.consentAudioSha256)) return false;
    if (clone.consentVerifiedByProvider !== true) return false;
    if (clone.samplesRetained === false) {
      return clone.retentionConsentAttested === undefined && clone.donorRetentionConsentAttested === undefined
        && clone.retainedAt === undefined && clone.retentionExpiresAt === undefined;
    }
    return clone.samplesRetained === true && clone.retentionConsentAttested === true
      && (clone.sampleOwnership !== 'consented_donor' || clone.donorRetentionConsentAttested === true)
      && typeof clone.retainedAt === 'string' && !Number.isNaN(Date.parse(clone.retainedAt))
      && typeof clone.retentionExpiresAt === 'string' && !Number.isNaN(Date.parse(clone.retentionExpiresAt))
      && Date.parse(clone.retentionExpiresAt) > Date.parse(clone.retainedAt);
  }
  return consent.statement === 'synthetic-voice-design-v1';
}


/** #456: one Jev fast-decision operator card. */
export interface FastDecisionCardDto {
  id: string;
  family: 'replace' | 'add' | 'cascade';
  incumbent: string;
  observeOnly: boolean;
  storedState: 'off' | 'observing' | 'deciding' | null;
  effectiveState: 'off' | 'observing' | 'deciding';
  blockers: string[];
  checklist: Array<{ id: string; label: string; met: boolean; detail: string }>;
  concordance: {
    d7: { compared: number; agreed: number; rate: number | null };
    d30: { compared: number; agreed: number; rate: number | null };
    replay: { compared: number; agreed: number; rate: number | null };
  };
  coverage: { count30d: number; rate30d: number; byReason: Record<string, unknown> };
  latency: { avgMs: number | null; p95Ms: number | null };
  costMicroUsd30d: number;
  breaker: { state: 'closed' | 'open' | 'half_open'; consecutiveFailures: number };
  lastObservationAt: number | null;
}

/** #297: one accuracy-by-confidence bucket of the calibration report. */
export interface DraftCalibrationBucketDto {
  min: number;
  max: number;
  decided: number;
  acceptedAsIs: number;
  acceptedEdited: number;
  rejected: number;
  acceptanceRate: number | null;
  wilsonLowerBound: number;
}

/** #297: per-intent calibration evidence (shadow mode; never feeds the gate). */
export interface DraftCalibrationIntentDto {
  intent: string;
  decisions: number;
  drafted: number;
  autoSent: number;
  coverage: number | null;
  decided: number;
  acceptedAsIs: number;
  acceptedEdited: number;
  rejected: number;
  expired: number;
  pending: number;
  acceptanceRate: number | null;
  wilsonLowerBound: number;
  estimatedErrorAtThreshold: { decided: number; errors: number; rate: number | null };
  calibrationReady: boolean;
  customerReplyRate: number | null;
  buckets: DraftCalibrationBucketDto[];
}

/** #297: GET /api/drafts/calibration response. */
export interface DraftCalibrationReportDto {
  generatedAt: number;
  brandId: string;
  since: number;
  until: number;
  threshold: number;
  minSample: number;
  totals: {
    decisions: number;
    drafted: number;
    autoSent: number;
    decided: number;
    pending: number;
    superseded: number;
    acceptedAsIs: number;
    acceptedEdited: number;
    rejected: number;
    expired: number;
    toolDrafts: number;
    deterministic: number;
    customerOutcomesRecorded: number;
    customerReplied: number;
  };
  coverage: number | null;
  acceptanceRate: number | null;
  estimatedErrorAtThreshold: { decided: number; errors: number; rate: number | null };
  buckets: DraftCalibrationBucketDto[];
  intents: DraftCalibrationIntentDto[];
}

export interface ShadowCandidateDto {
  threshold: number;
  sample: number;
  errors: number;
  errorRate: number | null;
  errorUpperBound: number;
  meetsSample: boolean;
  meetsTarget: boolean;
  qualifies: boolean;
}

export interface ShadowProjectionDto {
  threshold: number;
  decidedAtOrAbove: number;
  errorsAtOrAbove: number;
  errorRate: number | null;
  errorUpperBound: number;
  coverage: number | null;
}

export interface ShadowScopeDto {
  intent: string | null;
  status: 'candidate_found' | 'insufficient_data' | 'no_qualifying_threshold';
  decided: number;
  acceptedAsIs: number;
  errors: number;
  minSample: number;
  candidateThreshold: number | null;
  direction: 'raise' | 'lower' | 'same' | null;
  clampedByRaiseOnlyFloor: boolean;
  current: ShadowProjectionDto;
  candidate: ShadowProjectionDto | null;
  deltas: {
    coverageDelta: number | null;
    errorRateDelta: number | null;
    errorUpperBoundDelta: number;
  } | null;
  frontier: ShadowCandidateDto[];
}

/** #297 slice 1c: GET /api/drafts/calibration/shadow response. Evidence only; `applied` is always false. */
export interface ShadowCalibrationReportDto {
  generatedAt: number;
  brandId: string;
  since: number;
  until: number;
  mode: 'shadow';
  applied: false;
  targetErrorRate: number;
  currentThreshold: number;
  minSample: number;
  global: ShadowScopeDto;
  intents: ShadowScopeDto[];
  candidateIntents: number;
}


export const brandBrainApi = {
  async load(scope: BrandScope) {
    const [sources, tools, conflicts] = await Promise.all([
      brandRequest(scope, brandPath(scope, '/sources'), responseContracts.brandSources),
      brandRequest(scope, brandPath(scope, '/tools'), responseContracts.brandTools),
      brandRequest(scope, brandPath(scope, '/conflicts'), responseContracts.brandConflicts),
    ]);
    return { ...sources, ...tools, ...conflicts };
  },
  save(scope: BrandScope, input: BrandSourceInput) {
    return brandRequest(scope, brandPath(scope, '/sources'), responseContracts.brandSaved, 'POST', input);
  },
  retire(scope: BrandScope, sourceId: string) {
    return brandRequest(scope, brandPath(scope, '/sources/' + encodeURIComponent(sourceId)), responseContracts.brandRetired, 'DELETE');
  },
  connect(scope: BrandScope, sheetId: string, gid?: string) {
    return brandRequest(scope, brandPath(scope, '/connectors/google-sheets'), responseContracts.brandConnected, 'POST', { sheetId, gid });
  },
  retrieve(scope: BrandScope, question: string) {
    return brandRequest(scope, brandPath(scope, '/retrieve'), responseContracts.brandRetrieval, 'POST', { question, limit: 5 });
  },
  simulate(scope: BrandScope, text: string) {
    return brandRequest(scope, BASE_URL + '/agent/resolve', responseContracts.brandResolution, 'POST', { brandId: scope.brandId, contactId: 'ui-simulator', text });
  },
};

export type FunnelMode = 'ALL_SETTLED' | 'FIRST_SUCCESS' | 'QUORUM';

export interface FunnelTargetMeta {
  id: string;
  name: string;
  enabled?: boolean;
  method?: string;
  timeoutMs?: number;
}

export interface FunnelMethodMeta {
  method: string;
  description: string;
  mode: FunnelMode;
  targets: FunnelTargetMeta[];
  timeoutMs: number;
  quorumCount?: number;
}

export interface CircuitBreakerStatus {
  targetId: string;
  state: 'CLOSED' | 'OPEN' | 'HALF_OPEN';
  consecutiveFailures: number;
  consecutiveSuccesses: number;
  totalCalls: number;
  totalFailures: number;
  lastFailureTime?: number;
  lastSuccessTime?: number;
  cooldownRemainingMs?: number;
}

export interface FunnelTargetResult {
  targetId: string;
  targetName: string;
  statusCode: number;
  durationMs: number;
  success: boolean;
  cancelled?: boolean;
  data?: unknown;
  error?: string;
}

export interface FunnelDispatchResult {
  traceId: string;
  method: string;
  mode: FunnelMode;
  startedAt: string;
  totalDurationMs: number;
  success: boolean;
  successfulCount: number;
  failedCount: number;
  results: FunnelTargetResult[];
  winningTargetId?: string;
  error?: string;
}

export interface ContactMemoryItem {
  id: string;
  content: string;
  created_at: number;
}

export interface SimulationResult {
  success: boolean;
  simulatedMessage: ChatMessage;
  decision?: AgentDecision;
  draftCreated?: AgentDraft;
  shouldSendImmediately: boolean;
}

export interface StickerResult {
  success?: boolean;
  bytes?: number;
  stickerBase64?: string;
  error?: string;
  mimeType?: string;
}

export interface ProactiveOverviewResponse {
  brandId: string;
  generatedAt: number;
  opportunities: Array<{
    id: string;
    kind: string;
    chatId: string;
    title: string;
    reason: string;
    suggestedMessage: string;
    estimatedValue: number;
    priorityScore: number;
    state: string;
    playbookMode: 'shadow' | 'copilot' | 'autopilot';
  }>;
  commitments: Array<{
    id: string;
    chatId: string;
    party: 'agent' | 'customer';
    description: string;
    dueAt: number;
    status: string;
  }>;
  commitmentMetrics: {
    total: number;
    open: number;
    overdue: number;
    fulfilled: number;
    promiseKeptRate: number;
  };
  outcomeMetrics: {
    totalOpportunities: number;
    sentCount: number;
    repliedCount: number;
    convertedCount: number;
    optOutCount: number;
    replyRate: number;
    conversionRate: number;
    optOutRate: number;
  };
  playbooks: Array<{
    kind: string;
    mode: 'shadow' | 'copilot' | 'autopilot';
    weeklyCap: number;
  }>;
  knowledgeGaps: Array<{
    id: string;
    topic: string;
    sampleQuestion: string;
    occurrenceCount: number;
  }>;
  morningBrief: {
    unansweredChatsCount: number;
    pendingDraftsCount: number;
    knowledgeGapsCount: number;
    expectedPipelineValue: number;
    promiseKeptRate: number;
    proactiveReplyRate: number;
    proactiveOptOutRate: number;
  };
}
