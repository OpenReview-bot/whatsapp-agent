/** #297 / #270: the draft outcome, calibration and shadow-evaluation types, split out of draft-outcomes.ts. */

export type DraftOwnerOutcome = 'accepted_as_is' | 'accepted_edited' | 'rejected' | 'expired' | 'auto_sent';
export type DraftCustomerOutcome =
  | 'customer_replied'
  | 'conversation_resolved'
  | 'read_no_reply'
  | 'delivered_no_reply'
  | 'not_delivered'
  | 'no_observable_outcome';
export type DraftOutcomeKind = 'decision' | 'owner_outcome' | 'customer_outcome';

/** Cheap, text-free features captured beside a decision for later calibration. */
export interface DraftDecisionFeatures {
  model?: string;
  claimGateHeld?: boolean;
  claimGateUnverified?: number;
  checksHeld?: boolean;
  groupIntervention?: string;
  customerStatePresent?: boolean;
  worldGateDowngraded?: boolean;
  toolDraft?: boolean;
  deterministic?: boolean;
  interactive?: boolean;
  replyChars?: number;
}

export interface DraftDecisionRecord {
  decisionKey: string;
  draftId?: string;
  brandId: string;
  chatId: string;
  inboundMessageId: string;
  intent: string;
  modelConfidence: number;
  gateAction: string;
  gateReason: string;
  matchedRuleId?: string | null;
  minConfidence?: number;
  agentMode?: string;
  features?: DraftDecisionFeatures;
  decidedAt: number;
}

export interface DraftOwnerOutcomeRecord {
  decisionKey: string;
  outcome: DraftOwnerOutcome;
  editRatio?: number | null;
  sendIntentId?: string;
  nativeMessageId?: string;
  source: string;
  decidedAt: number;
}

export interface DraftOutcomeEvent {
  id: string;
  decisionKey: string;
  draftId?: string;
  brandId: string;
  chatId: string;
  inboundMessageId?: string;
  kind: DraftOutcomeKind;
  intent?: string;
  modelConfidence?: number;
  gateAction?: string;
  gateReason?: string;
  matchedRuleId?: string;
  minConfidence?: number;
  agentMode?: string;
  features?: DraftDecisionFeatures;
  outcome?: string;
  editRatio?: number;
  sendIntentId?: string;
  nativeMessageId?: string;
  replyLatencyMs?: number;
  source?: string;
  decidedAt: number;
  createdAt: number;
}

export interface DraftCalibrationBucket {
  min: number;
  max: number;
  decided: number;
  acceptedAsIs: number;
  acceptedEdited: number;
  rejected: number;
  acceptanceRate: number | null;
  wilsonLowerBound: number;
}

export interface DraftCalibrationIntent {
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
  buckets: DraftCalibrationBucket[];
}

export interface DraftCalibrationReport {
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
  buckets: DraftCalibrationBucket[];
  intents: DraftCalibrationIntent[];
}

export interface DraftOutcomeSummary {
  decisions: number;
  drafted: number;
  autoSent: number;
  decided: number;
  pending: number;
  acceptanceRate: number | null;
  coverage: number | null;
  calibrationReadyIntents: number;
  lastDecidedAt: number | null;
  /** #297 slice 1c: intents whose shadow evaluation found a candidate threshold. */
  shadowCandidateIntents: number;
  /** #297 slice 1c: pooled shadow candidate threshold, null when none qualifies. */
  shadowGlobalCandidate: number | null;
  /** #297 slice 1c: error-rate target the shadow summary was evaluated at. */
  shadowTargetErrorRate: number;
}

/**
 * #297 slice 1c: shadow calibration. The evaluator below computes the
 * threshold a calibrator *would* pick from recorded outcomes — lowest
 * candidate whose Wilson upper bound on the error rate (edited-or-rejected
 * share) meets the target, with the slice-1 sample minimum guarding every
 * candidate — and projects what that threshold would have done on the
 * recorded data. It is evidence for the decision brief's picks, nothing
 * more: `applied` is literally false and no settings are written. The
 * calibrated gate (src/domain/calibrated-gate.ts) is the one consumer: it
 * applies a candidate raise-only, for owner-enabled intents, after 50
 * labelled outcomes.
 */
export type ShadowCalibrationStatus = 'candidate_found' | 'insufficient_data' | 'no_qualifying_threshold';

export interface ShadowCandidateEvaluation {
  threshold: number;
  sample: number;
  errors: number;
  errorRate: number | null;
  errorUpperBound: number;
  meetsSample: boolean;
  meetsTarget: boolean;
  qualifies: boolean;
}

export interface ShadowThresholdProjection {
  threshold: number;
  decidedAtOrAbove: number;
  errorsAtOrAbove: number;
  errorRate: number | null;
  errorUpperBound: number;
  /** Share of decided drafts at or above the threshold — would-be auto-send coverage on recorded data. */
  coverage: number | null;
}

export interface ShadowCalibrationScope {
  /** Null for the pooled all-intents scope. */
  intent: string | null;
  status: ShadowCalibrationStatus;
  decided: number;
  acceptedAsIs: number;
  errors: number;
  minSample: number;
  candidateThreshold: number | null;
  direction: 'raise' | 'lower' | 'same' | null;
  /** True when the candidate sits below the current threshold, where the brief's raise-only floor would clamp it. */
  clampedByRaiseOnlyFloor: boolean;
  current: ShadowThresholdProjection;
  candidate: ShadowThresholdProjection | null;
  deltas: {
    coverageDelta: number | null;
    errorRateDelta: number | null;
    errorUpperBoundDelta: number;
  } | null;
  frontier: ShadowCandidateEvaluation[];
}

export interface ShadowCalibrationReport {
  generatedAt: number;
  brandId: string;
  since: number;
  until: number;
  mode: 'shadow';
  applied: false;
  targetErrorRate: number;
  currentThreshold: number;
  minSample: number;
  global: ShadowCalibrationScope;
  intents: ShadowCalibrationScope[];
  candidateIntents: number;
}
