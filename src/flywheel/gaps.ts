import type { FlywheelDimension, FlywheelVerdictValue } from './types';

export interface GapVerdictLike {
  dimension: FlywheelDimension;
  verdict: FlywheelVerdictValue;
  failureClass?: string;
}

export interface GapRetrievalObservation {
  bestCandidateScore: number;
  matchThreshold: number;
  evidenceCount: number;
}

export interface GapSourceDeclaration {
  name: string;
  complete: boolean;
  reason?: string;
}

export interface LessonGapStat {
  lessonId: string;
  failureClass: string;
  state: string;
  regressionSuspected: boolean;
  reviewDue: boolean;
}

export interface EvolutionGap {
  kind:
    | 'knowledge_near_miss'
    | 'knowledge_empty'
    | 'judge_failure_class'
    | 'router_coverage'
    | 'route_quality'
    | 'handoff_rate'
    | 'judge_cost'
    | 'lesson_regression'
    | 'lesson_review_due'
    | 'source_incomplete';
  count: number;
  /** Share of the relevant population, 0..1; omitted when no population exists. */
  rate?: number;
  detail: string;
  suggestedAction: string;
  sourceComplete: boolean;
}

export interface GapsInput {
  retrievalObservations: GapRetrievalObservation[];
  verdicts: GapVerdictLike[];
  sources: GapSourceDeclaration[];
  routerStats?: { matched: number; noMatch: number; failed: number };
  /** #458 slice 3: per-route judged failure rates from route accounting. */
  routeQuality?: Array<{ tier: string; selectedModel: string; turns: number; judged: number; failures: number; failureRate?: number }>;
  handoffStats?: { handoffs: number; turns: number };
  costStats?: { modelCalls: number; judgedTurns: number };
  /** #458 slice 2: applied-lesson watch results (regression / review-due). */
  lessonStats?: LessonGapStat[];
}

/** A retrieval with no evidence whose best candidate lands within this band
 * below the match threshold is a near-miss ("threshold too tight"), not an
 * empty knowledge base ("KB lacks it"). Boundary is inclusive. */
export const NEAR_MISS_BAND = 0.1;

function rate(count: number, total: number): number | undefined {
  return total > 0 ? count / total : undefined;
}

/**
 * Pure gaps aggregator: findings separated from activity. Every gap
 * carries a suggested action, and an incomplete source is declared as
 * its own gap instead of silently reading as zero.
 */
export function aggregateGaps(input: GapsInput): EvolutionGap[] {
  const gaps: EvolutionGap[] = [];
  const observations = input.retrievalObservations;
  const nearMisses = observations.filter((obs) =>
    obs.evidenceCount === 0 && obs.bestCandidateScore >= obs.matchThreshold - NEAR_MISS_BAND);
  const empties = observations.filter((obs) =>
    obs.evidenceCount === 0 && obs.bestCandidateScore < obs.matchThreshold - NEAR_MISS_BAND);
  const retrievalComplete = input.sources.find((source) => source.name === 'retrieval')?.complete ?? observations.length > 0;

  if (nearMisses.length > 0) {
    gaps.push({
      kind: 'knowledge_near_miss',
      count: nearMisses.length,
      rate: rate(nearMisses.length, observations.length),
      detail: `${nearMisses.length} retrievals found no evidence but scored within ${NEAR_MISS_BAND} of the match threshold.`,
      suggestedAction: 'Review near-miss questions: the knowledge base likely holds the answer under different wording, or the match threshold is too tight.',
      sourceComplete: retrievalComplete,
    });
  }
  if (empties.length > 0) {
    gaps.push({
      kind: 'knowledge_empty',
      count: empties.length,
      rate: rate(empties.length, observations.length),
      detail: `${empties.length} retrievals found no candidate near the match threshold.`,
      suggestedAction: 'Add the missing topics to brand knowledge; the base does not cover these questions yet.',
      sourceComplete: retrievalComplete,
    });
  }

  const failuresByClass = new Map<string, number>();
  for (const verdict of input.verdicts) {
    if (verdict.verdict !== 'no' || !verdict.failureClass) continue;
    failuresByClass.set(verdict.failureClass, (failuresByClass.get(verdict.failureClass) ?? 0) + 1);
  }
  for (const [failureClass, count] of [...failuresByClass.entries()].toSorted((a, b) => b[1] - a[1])) {
    gaps.push({
      kind: 'judge_failure_class',
      count,
      rate: rate(count, input.verdicts.length),
      detail: `${count} judged turns failed ${failureClass}.`,
      suggestedAction: `Review the ${failureClass} proposal in the Evolution panel and approve it there if the lesson is right; nothing applies without your click.`,
      sourceComplete: true,
    });
  }

  if (input.routerStats) {
    const total = input.routerStats.matched + input.routerStats.noMatch + input.routerStats.failed;
    const uncovered = input.routerStats.noMatch + input.routerStats.failed;
    if (uncovered > 0) {
      gaps.push({
        kind: 'router_coverage',
        count: uncovered,
        rate: rate(uncovered, total),
        detail: `${input.routerStats.noMatch} turns matched no route and ${input.routerStats.failed} routing attempts failed.`,
        suggestedAction: 'Add routes or intents for the unmatched turn shapes, or widen the fallback route.',
        sourceComplete: true,
      });
    }
  }

  for (const route of input.routeQuality ?? []) {
    if (route.judged >= 5 && (route.failureRate ?? 0) >= 0.5) {
      gaps.push({
        kind: 'route_quality',
        count: route.failures,
        rate: route.failureRate,
        detail: `The ${route.tier} route (${route.selectedModel}) failed ${route.failures} of ${route.judged} judged turns.`,
        suggestedAction: 'Approve a router lesson raising the tier floor for these turns, or review the route\'s failure classes in the proposals below.',
        sourceComplete: true,
      });
    }
  }

  if (input.handoffStats && input.handoffStats.handoffs > 0) {
    gaps.push({
      kind: 'handoff_rate',
      count: input.handoffStats.handoffs,
      rate: rate(input.handoffStats.handoffs, input.handoffStats.turns),
      detail: `${input.handoffStats.handoffs} of ${input.handoffStats.turns} turns handed off to a human.`,
      suggestedAction: 'Check whether handoffs cluster on a topic the agent could learn from brand knowledge.',
      sourceComplete: true,
    });
  }

  if (input.costStats && input.costStats.modelCalls > 0) {
    gaps.push({
      kind: 'judge_cost',
      count: input.costStats.modelCalls,
      rate: rate(input.costStats.modelCalls, input.costStats.judgedTurns),
      detail: `The judge spent ${input.costStats.modelCalls} model calls across ${input.costStats.judgedTurns} judged turns.`,
      suggestedAction: 'Lower the sampling rate or daily judge cap in settings if the cost outweighs the findings.',
      sourceComplete: true,
    });
  }

  for (const lesson of input.lessonStats ?? []) {
    if (lesson.state !== 'active') continue;
    if (lesson.regressionSuspected) {
      gaps.push({
        kind: 'lesson_regression',
        count: 1,
        detail: `The applied lesson for ${lesson.failureClass} correlates with a worse failure rate than its pre-apply baseline.`,
        suggestedAction: 'Review the lesson in the Evolution panel and revert it if the regression holds; nothing was auto-reverted.',
        sourceComplete: true,
      });
    }
    if (lesson.reviewDue) {
      gaps.push({
        kind: 'lesson_review_due',
        count: 1,
        detail: `The applied lesson for ${lesson.failureClass} passed its owner review date.`,
        suggestedAction: 'Keep the lesson (it stays active) or revert it from the Evolution panel.',
        sourceComplete: true,
      });
    }
  }

  for (const source of input.sources) {
    if (source.complete) continue;
    gaps.push({
      kind: 'source_incomplete',
      count: 0,
      detail: `Source ${source.name} is incomplete${source.reason ? `: ${source.reason}` : ''}. Its gaps are unknown, not zero.`,
      suggestedAction: `Restore the ${source.name} source before trusting its absence from this panel.`,
      sourceComplete: false,
    });
  }

  return gaps;
}
