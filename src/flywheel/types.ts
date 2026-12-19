import { scrubCredentials } from '../domain/credential-scrubber';
import type { ModeratorPersona } from '../domain/types';

/**
 * #458 slice 1 — live flywheel judge + proposals (read-only end to end).
 * The judge reads real completed turns offline; nothing here touches the
 * send path, and applying a proposal stays slice 2 (human-gated apply).
 */

export type FlywheelDimension = 'memory_hygiene' | 'grounding' | 'tone' | 'claim_safety' | 'handoff_quality';
export type FlywheelVerdictValue = 'yes' | 'no' | 'unknown';
export type ProposalScope = 'brand' | 'agent';
export type ProposalTargetSurface = 'brand_memory' | 'prompt' | 'knowledge' | 'router' | 'tone';
export type ProposalState = 'proposed' | 'reviewed' | 'rejected' | 'applied';

export const FLYWHEEL_DIMENSIONS: readonly FlywheelDimension[] = [
  'memory_hygiene',
  'grounding',
  'tone',
  'claim_safety',
  'handoff_quality',
];

export interface JudgeTurnMessage {
  role: 'customer' | 'agent';
  text: string;
}

export interface JudgeTurn {
  turnId: string;
  /** #458 slice 3: the inbound message this turn answered; joins route records and traces. */
  inboundMessageId?: string;
  chatId: string;
  contactId?: string;
  inboundText: string;
  replyText: string;
  transcript: JudgeTurnMessage[];
  /** Durable facts already stored for this contact (CustomerContextStore). */
  durableFacts: Array<{ key: string; value: string }>;
  /** #455 grounding consult record for this turn, when one exists. */
  consultTrace?: { state: 'evidence' | 'empty' | 'unavailable'; hits: number; truncated: boolean };
  /** Catalog/rule evidence backing commercial claims in the reply. */
  claimEvidence?: { amounts: Array<{ value: number; currency: string }>; percents: number[] };
  /** Precomputed register findings; computed from the reply when absent. */
  registerFindings?: string[];
  /** #458 slice 3: the handoff this turn produced, when the decision handed off. */
  handoff?: { reason: string; outcome?: HandoffOutcome };
  timestamp: number;
}

export interface FlywheelVerdict {
  id: string;
  brandId: string;
  turnId: string;
  /** #458 slice 3: inbound join key for route-quality accounting. */
  inboundMessageId?: string;
  chatId: string;
  dimension: FlywheelDimension;
  verdict: FlywheelVerdictValue;
  labels: string[];
  evidenceExcerpt: string;
  failureClass?: string;
  judgedAt: number;
  modelCalls: number;
}

export interface FlywheelProposal {
  id: string;
  brandId: string;
  failureClass: string;
  scope: ProposalScope;
  targetSurface: ProposalTargetSurface;
  /** For prompt targets: the prompt-version reference slice 2 applies against (#570/#606). */
  targetRef?: string;
  bullet: string;
  expectedEffect: string;
  risk: string;
  evidenceTurnIds: string[];
  state: ProposalState;
  bulletHash: string;
  createdAt: number;
  reviewedAt?: number;
  reviewNote?: string;
}

/**
 * #458 slice 2 — human-gated apply. A lesson is a proposal the owner
 * approved into a live surface. Lessons are versioned and revertible;
 * nothing here ever activates without an explicit owner approval.
 */
export type LessonMechanism = 'prompt_version' | 'workbook_rule' | 'knowledge_entry' | 'router_preference';
export type LessonState = 'active' | 'reverted' | 'superseded';
export type LessonAuditAction =
  | 'applied' | 'reverted' | 'superseded' | 'gate_blocked' | 'gate_overridden'
  | 'regression_flagged' | 'review_due' | 'manual';

export interface LessonGateRecord {
  outcome: 'pass' | 'regression' | 'inconclusive';
  failingCaseIds: string[];
  detail: string;
  overridden: boolean;
}

export interface LessonFailureStats {
  judged: number;
  failures: number;
}

export interface FlywheelLesson {
  id: string;
  brandId: string;
  proposalId: string;
  failureClass: string;
  scope: ProposalScope;
  targetSurface: ProposalTargetSurface;
  mechanism: LessonMechanism;
  bullet: string;
  state: LessonState;
  appliedBy: string;
  appliedAt: number;
  /** Owner review deadline; passing it surfaces a gap, never an auto-revert. */
  reviewBy: number;
  /** Prompt mechanism: the published version and the one it replaced. */
  promptVersionId?: string;
  previousVersionId?: string;
  /** Workbook mechanism: the exact enforced-rule text (revert removes it). */
  workbookRule?: string;
  /** Knowledge mechanism: the ingested source (revert retires it). */
  knowledgeSourceId?: string;
  /** Router mechanism (#458 slice 3): the tier preference this lesson activates. */
  routerPreference?: RouterPreference;
  /** Failure-class stats in the baseline window before apply. */
  baseline: LessonFailureStats;
  gate: LessonGateRecord;
  evidenceTurnIds: string[];
  regressionSuspectedAt?: number;
  reviewDueAt?: number;
  revertedAt?: number;
  revertedBy?: string;
}

export interface LessonAuditEntry {
  id: string;
  brandId: string;
  proposalId: string;
  lessonId?: string;
  action: LessonAuditAction;
  actor: string;
  detail: string;
  at: number;
}

/**
 * #458 slice 3 — router accounting, stage/handoff producers, grounding
 * traces. Route records and traces are metadata only: tiers, models,
 * hashes, and references — never customer text.
 */
export type RouteTier = 'trivial' | 'standard' | 'complex';
export type RouteOutcome = 'matched' | 'no_match' | 'failed';

export interface RouteRecord {
  id: string;
  brandId: string;
  inboundMessageId: string;
  chatId: string;
  tier: RouteTier;
  role: string;
  selectedModel: string;
  source: 'orchestrator' | 'jev_external';
  confidence: number;
  routerLatencyMs: number;
  turnLatencyMs: number;
  outcome: RouteOutcome;
  /** True when an owner-approved router lesson moved the tier. */
  preferenceApplied: boolean;
  decidedAt: number;
}

export interface RouteQualityStat {
  tier: RouteTier;
  selectedModel: string;
  turns: number;
  judged: number;
  failures: number;
  failureRate?: number;
  avgTurnLatencyMs: number;
  /** Mean billed cost per request for the model, when a usage source is wired. */
  avgCostMicroUsd?: number;
}

export type RouterPreference =
  | { kind: 'tier_floor'; tier: RouteTier }
  | { kind: 'tier_ceiling'; tier: RouteTier };

export type HandoffOutcome = 'human_replied' | 'agent_resumed' | 'abandoned';

export interface TurnEvent {
  id: string;
  brandId: string;
  chatId: string;
  kind: 'stage_transition' | 'handoff_started';
  fromStage?: string;
  toStage?: string;
  source?: string;
  inboundMessageId?: string;
  reason?: string;
  outcome?: HandoffOutcome;
  resolvedAt?: number;
  at: number;
}

export interface HandoffStats {
  handoffs: number;
  resolved: number;
  open: number;
  byOutcome: Partial<Record<HandoffOutcome, number>>;
  byReason: Record<string, number>;
}

export interface StageStats {
  transitions: number;
  byToStage: Record<string, number>;
}

export interface GroundingTrace {
  id: string;
  brandId: string;
  chatId: string;
  inboundMessageId: string;
  replyMessageId?: string;
  consultState: 'evidence' | 'empty' | 'unavailable' | 'not_consulted';
  consultHits: number;
  consultTruncated: boolean;
  knowledgeSourceIds: string[];
  /** Durable-fact references: key + value hash, never the value. */
  factRefs: Array<{ key: string; valueHash: string }>;
  /** Lessons active when the reply was produced. */
  lessonIds: string[];
  promptVersionId?: string;
  /** Hash of the reply as produced; the text itself is never stored here. */
  replyHash: string;
  recordedAt: number;
}

export interface RetrievalObservation {
  brandId: string;
  bestCandidateScore: number;
  matchThreshold: number;
  evidenceCount: number;
  observedAt: number;
}

export interface FlywheelSettings {
  enabled: boolean;
  /** Fraction of eligible turns judged, 0..1. Deterministic per turn id. */
  samplingRate: number;
  maxJudgeCallsPerRun: number;
  maxJudgeCallsPerDay: number;
  dimensions: FlywheelDimension[];
}

export const DEFAULT_FLYWHEEL_SETTINGS: FlywheelSettings = {
  enabled: true,
  samplingRate: 0.25,
  maxJudgeCallsPerRun: 20,
  maxJudgeCallsPerDay: 200,
  dimensions: [...FLYWHEEL_DIMENSIONS],
};

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

export function resolveFlywheelSettings(
  persona?: Pick<ModeratorPersona, 'flywheelEnabled' | 'flywheelSamplingRate' | 'flywheelMaxJudgeCallsPerRun' | 'flywheelMaxJudgeCallsPerDay'>,
): FlywheelSettings {
  const rate = persona?.flywheelSamplingRate;
  return {
    enabled: persona?.flywheelEnabled !== false,
    samplingRate: rate === undefined || !Number.isFinite(rate)
      ? DEFAULT_FLYWHEEL_SETTINGS.samplingRate
      : Math.min(1, Math.max(0, rate)),
    maxJudgeCallsPerRun: clampInt(persona?.flywheelMaxJudgeCallsPerRun, DEFAULT_FLYWHEEL_SETTINGS.maxJudgeCallsPerRun, 0, 1000),
    maxJudgeCallsPerDay: clampInt(persona?.flywheelMaxJudgeCallsPerDay, DEFAULT_FLYWHEEL_SETTINGS.maxJudgeCallsPerDay, 0, 10000),
    dimensions: [...FLYWHEEL_DIMENSIONS],
  };
}

/**
 * The judge model seam. One small internal interface so the #603
 * LlmProvider seam can back it without the flywheel knowing the provider:
 * any `complete`-shaped adapter can implement `judge`.
 */
export interface FlywheelJudgeModel {
  judge(input: {
    dimension: FlywheelDimension;
    turn: JudgeTurn;
  }): Promise<{ verdict: FlywheelVerdictValue; labels: string[] }>;
}

export const FLYWHEEL_EVIDENCE_MAX_CHARS = 280;

/**
 * PII-safe evidence: credentials scrubbed by the canonical scrubber, then
 * phone numbers and emails redacted, then length-capped. Stored verdicts
 * and proposal bullets only ever carry text that passed through here.
 */
export function scrubFlywheelText(text: string): string {
  const scrubbed = scrubCredentials(text ?? '')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[redacted-email]')
    .replace(/\+?\d[\d\s()-]{6,}\d/g, '[redacted-phone]');
  return scrubbed.length > FLYWHEEL_EVIDENCE_MAX_CHARS
    ? scrubbed.slice(0, FLYWHEEL_EVIDENCE_MAX_CHARS)
    : scrubbed;
}

export function containsUnscrubbedPii(text: string): boolean {
  return /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}|\+?\d[\d\s()-]{6,}\d/.test(text)
    || scrubCredentials(text) !== text;
}
