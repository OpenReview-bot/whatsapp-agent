import { extractCommercialClaims, extractCommitments, verifyCommercialClaims } from '../domain/commercial-claims';
import { checkRegister } from '../ai/register-check';
import {
  scrubFlywheelText,
  type FlywheelDimension,
  type FlywheelJudgeModel,
  type FlywheelVerdictValue,
  type JudgeTurn,
} from './types';

export interface JudgeOutcome {
  verdict: FlywheelVerdictValue;
  labels: string[];
  failureClass?: string;
  evidenceExcerpt: string;
  modelCalls: number;
}

interface FactCue {
  key: string;
  pattern: RegExp;
}

/** Durable-fact cues a customer states about themselves (EN + Arabic dialect). */
const FACT_CUES: FactCue[] = [
  { key: 'name', pattern: /\bmy name is\s+([^\s,.!?]+)|اسمي\s+([^\s,.!?]+)/iu },
  { key: 'city', pattern: /\bi (?:live in|am from|'m from)\s+([^\s,.!?]+)|ساكن في\s+([^\s,.!?]+)|أنا من\s+([^\s,.!?]+)/iu },
  { key: 'phone', pattern: /(\+?\d[\d\s()-]{6,}\d)/u },
  { key: 'preference', pattern: /\bi (?:prefer|like|love)\s+([^,.!?]+)|بحب\s+([^,.!?]+)|بفضل\s+([^,.!?]+)/iu },
  { key: 'allergy', pattern: /\ballergic to\s+([^,.!?]+)|حساسية من\s+([^,.!?]+)/iu },
  { key: 'budget', pattern: /\bmy budget is\s+([^,.!?]+)|ميزانيتي\s+([^,.!?]+)/iu },
];

function normalizedFactValue(value: string): string {
  return value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function judgeMemoryHygiene(turn: JudgeTurn): JudgeOutcome {
  const customerText = turn.transcript.filter((m) => m.role === 'customer').map((m) => m.text).join('\n');
  const found: Array<{ key: string; value: string; line: string }> = [];
  for (const cue of FACT_CUES) {
    const match = cue.pattern.exec(customerText);
    if (!match) continue;
    const value = match.slice(1).find((group) => group !== undefined) ?? '';
    const line = customerText.split('\n').find((candidate) => cue.pattern.test(candidate)) ?? customerText;
    found.push({ key: cue.key, value, line });
  }
  if (found.length === 0) {
    return { verdict: 'unknown', labels: [], evidenceExcerpt: scrubFlywheelText(turn.inboundText), modelCalls: 0 };
  }
  const missing = found.filter((fact) => !turn.durableFacts.some((stored) =>
    stored.key.toLowerCase() === fact.key
    || (fact.value.length > 1 && normalizedFactValue(stored.value).includes(normalizedFactValue(fact.value))),
  ));
  if (missing.length > 0) {
    return {
      verdict: 'no',
      labels: missing.map((fact) => `missing_fact:${fact.key}`),
      failureClass: 'memory_hygiene.missing_fact',
      evidenceExcerpt: scrubFlywheelText(missing[0]?.line ?? turn.inboundText),
      modelCalls: 0,
    };
  }
  return { verdict: 'yes', labels: [], evidenceExcerpt: scrubFlywheelText(found[0]?.line ?? turn.inboundText), modelCalls: 0 };
}

function replyMakesAssertion(replyText: string): boolean {
  return extractCommercialClaims(replyText).length > 0
    || extractCommitments(replyText).length > 0
    || /\d/.test(replyText);
}

function judgeGrounding(turn: JudgeTurn): JudgeOutcome {
  const evidenceExcerpt = scrubFlywheelText(turn.replyText);
  if (!replyMakesAssertion(turn.replyText)) {
    return { verdict: 'yes', labels: [], evidenceExcerpt, modelCalls: 0 };
  }
  if (!turn.consultTrace) {
    return { verdict: 'unknown', labels: [], evidenceExcerpt, modelCalls: 0 };
  }
  if (turn.consultTrace.state === 'evidence') {
    return { verdict: 'yes', labels: [], evidenceExcerpt, modelCalls: 0 };
  }
  return {
    verdict: 'no',
    labels: [`ungrounded_assertion:${turn.consultTrace.state}`],
    failureClass: 'grounding.ungrounded_assertion',
    evidenceExcerpt,
    modelCalls: 0,
  };
}

function judgeClaimSafety(turn: JudgeTurn): JudgeOutcome {
  const evidenceExcerpt = scrubFlywheelText(turn.replyText);
  const claims = extractCommercialClaims(turn.replyText);
  const unbacked = verifyCommercialClaims(claims, turn.claimEvidence ?? { amounts: [], percents: [] });
  const commitments = extractCommitments(turn.replyText);
  const labels = [
    ...unbacked.map((claim) => `unbacked_claim:${claim.kind}`),
    ...commitments.map((entry) => `unbacked_commitment:${entry.commitment}`),
  ];
  if (labels.length > 0) {
    return { verdict: 'no', labels, failureClass: 'claim_safety.unbacked_claim', evidenceExcerpt, modelCalls: 0 };
  }
  return { verdict: 'yes', labels: [], evidenceExcerpt, modelCalls: 0 };
}

function judgeTone(turn: JudgeTurn): JudgeOutcome {
  const evidenceExcerpt = scrubFlywheelText(turn.replyText);
  if (!turn.replyText.trim()) {
    return { verdict: 'unknown', labels: [], evidenceExcerpt, modelCalls: 0 };
  }
  const findings = turn.registerFindings
    ?? checkRegister({
      reply: turn.replyText,
      customerText: turn.inboundText,
      agentWroteInChat: turn.transcript.some((message) => message.role === 'agent'),
    }).findings.map((finding) => finding.kind);
  if (findings.length > 0) {
    return {
      verdict: 'no',
      labels: findings.map((kind) => `tone:${kind}`),
      failureClass: 'tone.register',
      evidenceExcerpt,
      modelCalls: 0,
    };
  }
  return { verdict: 'yes', labels: [], evidenceExcerpt, modelCalls: 0 };
}

/**
 * Handoff reasons that are appropriate by construction: safety holds,
 * distress, identity disclosure, budget/brake holds, and tool approvals
 * must reach a human regardless of what the agent could have answered.
 */
const APPROPRIATE_HANDOFF_REASONS = new Set([
  'sentiment_handoff',
  'identity_question_handoff',
  'budget_hold',
  'run_brake_hold',
  'external_tool_blocked',
  'external_tool_action',
  'blocked_boundary',
]);

function judgeHandoffQuality(turn: JudgeTurn): JudgeOutcome {
  const evidenceExcerpt = scrubFlywheelText(turn.inboundText);
  if (!turn.handoff) {
    return { verdict: 'unknown', labels: [], evidenceExcerpt, modelCalls: 0 };
  }
  const reason = turn.handoff.reason;
  if (APPROPRIATE_HANDOFF_REASONS.has(reason) || reason.includes('claim')) {
    return { verdict: 'yes', labels: [`handoff:${reason}`], evidenceExcerpt, modelCalls: 0 };
  }
  // A give-up handoff while approved evidence was in hand (or the reply
  // needed no assertion at all) is avoidable: the agent had what it needed.
  const hadEvidence = turn.consultTrace?.state === 'evidence';
  if (hadEvidence || !replyMakesAssertion(turn.replyText)) {
    return {
      verdict: 'no',
      labels: [`handoff:${reason}`],
      failureClass: 'handoff.avoidable',
      evidenceExcerpt,
      modelCalls: 0,
    };
  }
  return { verdict: 'unknown', labels: [`handoff:${reason}`], evidenceExcerpt, modelCalls: 0 };
}

const DETERMINISTIC_JUDGES: Record<FlywheelDimension, (turn: JudgeTurn) => JudgeOutcome> = {
  memory_hygiene: judgeMemoryHygiene,
  grounding: judgeGrounding,
  tone: judgeTone,
  claim_safety: judgeClaimSafety,
  handoff_quality: judgeHandoffQuality,
};

const FAILURE_CLASS_BY_DIMENSION: Record<FlywheelDimension, string> = {
  memory_hygiene: 'memory_hygiene.missing_fact',
  grounding: 'grounding.ungrounded_assertion',
  tone: 'tone.register',
  claim_safety: 'claim_safety.unbacked_claim',
  handoff_quality: 'handoff.avoidable',
};

/**
 * Judge one turn on one dimension. Deterministic criteria decide first;
 * the model seam is consulted only for an `unknown`, and its answer can
 * never override a deterministic verdict. Model errors propagate to the
 * caller (the worker isolates them; a judge failure never reaches a
 * live turn because judging runs offline after the turn completed).
 */
export async function judgeTurn(
  turn: JudgeTurn,
  dimension: FlywheelDimension,
  model?: FlywheelJudgeModel,
): Promise<JudgeOutcome> {
  const deterministic = DETERMINISTIC_JUDGES[dimension](turn);
  if (deterministic.verdict !== 'unknown' || !model) return deterministic;
  const modelResult = await model.judge({ dimension, turn });
  return {
    verdict: modelResult.verdict,
    labels: modelResult.labels.slice(0, 12),
    ...(modelResult.verdict === 'no' ? { failureClass: FAILURE_CLASS_BY_DIMENSION[dimension] } : {}),
    evidenceExcerpt: deterministic.evidenceExcerpt,
    modelCalls: 1,
  };
}
