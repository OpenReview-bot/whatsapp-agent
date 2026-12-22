import {
  containsUnscrubbedPii,
  scrubFlywheelText,
  type FlywheelDimension,
  type FlywheelVerdictValue,
  type ProposalScope,
  type ProposalTargetSurface,
} from './types';

export interface DistillableVerdict {
  turnId: string;
  dimension: FlywheelDimension;
  verdict: FlywheelVerdictValue;
  labels: string[];
  failureClass?: string;
}

export interface DistilledProposal {
  failureClass: string;
  scope: ProposalScope;
  targetSurface: ProposalTargetSurface;
  targetRef?: string;
  bullet: string;
  expectedEffect: string;
  risk: string;
  evidenceTurnIds: string[];
}

export const PROPOSAL_BULLET_MAX_CHARS = 280;
export const PROPOSAL_BULLET_MAX_LINES = 3;

const SCOPES = new Set<string>(['brand', 'agent']);
const TARGET_SURFACES = new Set<string>(['brand_memory', 'prompt', 'knowledge', 'router', 'tone']);

export function validateProposalInput(input: {
  scope: string;
  targetSurface: string;
  bullet: string;
  expectedEffect: string;
  risk: string;
}): void {
  if (!SCOPES.has(input.scope)) throw new Error(`Invalid proposal scope: ${input.scope}`);
  if (!TARGET_SURFACES.has(input.targetSurface)) throw new Error(`Invalid proposal target surface: ${input.targetSurface}`);
  const bullet = input.bullet?.trim() ?? '';
  if (!bullet) throw new Error('Proposal bullet must be non-empty');
  if (bullet.length > PROPOSAL_BULLET_MAX_CHARS) throw new Error(`Proposal bullet exceeds ${PROPOSAL_BULLET_MAX_CHARS} chars`);
  if (bullet.split('\n').length > PROPOSAL_BULLET_MAX_LINES) throw new Error(`Proposal bullet exceeds ${PROPOSAL_BULLET_MAX_LINES} lines`);
  if (containsUnscrubbedPii(bullet)) throw new Error('Proposal bullet carries unscrubbed PII');
  if (!input.expectedEffect?.trim()) throw new Error('Proposal expectedEffect must be non-empty');
  if (!input.risk?.trim()) throw new Error('Proposal risk must be non-empty');
}

interface FailureClassTemplate {
  scope: ProposalScope;
  targetSurface: ProposalTargetSurface;
  targetRef?: string;
  bullet: string;
  expectedEffect: string;
  risk: string;
}

/**
 * One minimal imperative bullet per failure class. Bullets are generic
 * instructions — never lead data — and carry evidence only as turn ids.
 * Prompt-target proposals reference the prompt-version system (#570,
 * live wiring #606) that slice 2 applies against; nothing applies here.
 */
const TEMPLATES: Record<string, FailureClassTemplate> = {
  'memory_hygiene.missing_fact': {
    scope: 'brand',
    targetSurface: 'brand_memory',
    bullet: 'When a customer states a durable fact about themselves (name, city, preference, allergy, budget), store it in the customer context before replying.',
    expectedEffect: 'Fewer repeated questions; later turns reuse what the customer already said.',
    risk: 'Low: stores only facts the customer stated; wrong extraction is visible in the customer context.',
  },
  'grounding.ungrounded_assertion': {
    scope: 'agent',
    targetSurface: 'prompt',
    targetRef: 'prompt:current',
    bullet: 'State prices, timelines, and policy facts only when approved knowledge excerpts support them; otherwise say you will check with the team.',
    expectedEffect: 'Fewer ungrounded assertions in live replies.',
    risk: 'Medium: over-caution can add check-with-team replies; slice 2 gates publish on evaluation fixtures.',
  },
  'claim_safety.unbacked_claim': {
    scope: 'agent',
    targetSurface: 'prompt',
    targetRef: 'prompt:current',
    bullet: 'Never state a price, discount, or promise that the catalog or an owner-approved rule does not back; hold the reply for owner review instead.',
    expectedEffect: 'Commercial claims in replies always trace to catalog or rule evidence.',
    risk: 'Medium: more drafts held for review until catalog coverage improves.',
  },
  'handoff.avoidable': {
    scope: 'agent',
    targetSurface: 'router',
    targetRef: 'router:tier-floor:complex',
    bullet: 'Route uncertain or multi-part customer turns to deeper reasoning before handing off to a human.',
    expectedEffect: 'Fewer avoidable handoffs on turns the agent could answer with approved evidence.',
    risk: 'Medium: deeper reasoning costs more per turn; slice 3 applies it as a revertible tier floor.',
  },
  'tone.register': {
    scope: 'agent',
    targetSurface: 'tone',
    bullet: 'Reply in short natural messages: no unrequested lists, headings, or stock assistant phrases.',
    expectedEffect: 'Replies read like a person on WhatsApp, not a formatted document.',
    risk: 'Low: wording-only change, no facts affected.',
  },
};

function fallbackTemplate(failureClass: string): FailureClassTemplate {
  return {
    scope: 'agent',
    targetSurface: 'prompt',
    targetRef: 'prompt:current',
    bullet: `Address the recurring ${failureClass} failure observed in judged live turns before repeating it.`,
    expectedEffect: 'The judged failure class stops recurring in live turns.',
    risk: 'Medium: generic wording; owner review required before any slice-2 apply.',
  };
}

/**
 * Group failure verdicts by failure class into one proposal each.
 * Deduped downstream by bullet hash + failure class in the store.
 */
export function distillProposals(verdicts: DistillableVerdict[]): DistilledProposal[] {
  const byClass = new Map<string, string[]>();
  for (const verdict of verdicts) {
    if (verdict.verdict !== 'no' || !verdict.failureClass) continue;
    const evidence = byClass.get(verdict.failureClass) ?? [];
    if (!evidence.includes(verdict.turnId)) evidence.push(verdict.turnId);
    byClass.set(verdict.failureClass, evidence);
  }
  const proposals: DistilledProposal[] = [];
  for (const [failureClass, evidenceTurnIds] of byClass) {
    const template = TEMPLATES[failureClass] ?? fallbackTemplate(failureClass);
    const proposal: DistilledProposal = {
      failureClass,
      scope: template.scope,
      targetSurface: template.targetSurface,
      ...(template.targetRef ? { targetRef: template.targetRef } : {}),
      bullet: scrubFlywheelText(template.bullet),
      expectedEffect: template.expectedEffect,
      risk: template.risk,
      evidenceTurnIds: [...evidenceTurnIds].toSorted(),
    };
    validateProposalInput(proposal);
    proposals.push(proposal);
  }
  return proposals.toSorted((a, b) => a.failureClass.localeCompare(b.failureClass));
}
