import type { FlywheelStore } from './flywheel-store';
import type { GroundingTrace, RouteRecord } from './types';

/**
 * #458 slice 3 — historical grounding traces. A trace recorded at reply
 * time is authoritative; reconstruction rebuilds what the stored records
 * prove about a past reply as of its timestamp (route decided then,
 * lessons active then, stage held then), and declares every source it
 * could not recover instead of inventing it. Traces carry references and
 * hashes only — message text, edited or deleted, never enters a trace.
 */

export interface ReconstructedTrace {
  completeness: 'recorded' | 'reconstructed';
  chatId: string;
  inboundMessageId?: string;
  replyMessageId?: string;
  replyTimestamp: number;
  consultState?: GroundingTrace['consultState'];
  consultHits?: number;
  knowledgeSourceIds: string[];
  factRefs: Array<{ key: string; valueHash: string }>;
  /** Lessons active at the reply time (applied before, not yet reverted). */
  lessonIds: string[];
  promptVersionId?: string;
  replyHash?: string;
  route?: Pick<RouteRecord, 'tier' | 'selectedModel' | 'source' | 'confidence' | 'outcome' | 'preferenceApplied'>;
  stageAtReply?: string;
  handoff?: { reason: string; outcome?: string };
  /** Sources reconstruction could not recover, named so absence never reads as zero. */
  missingSources: string[];
}

export function reconstructGroundingTrace(
  store: FlywheelStore,
  input: { brandId: string; chatId: string; inboundMessageId?: string; replyMessageId?: string; replyTimestamp: number },
): ReconstructedTrace {
  const recorded = (input.inboundMessageId
    ? store.getGroundingTrace({ brandId: input.brandId, turnId: input.inboundMessageId })
    : undefined) ?? (input.replyMessageId
    ? store.getGroundingTrace({ brandId: input.brandId, turnId: input.replyMessageId })
    : undefined);
  if (recorded) {
    return {
      completeness: 'recorded',
      chatId: recorded.chatId,
      inboundMessageId: recorded.inboundMessageId,
      ...(recorded.replyMessageId ? { replyMessageId: recorded.replyMessageId } : {}),
      replyTimestamp: input.replyTimestamp,
      consultState: recorded.consultState,
      consultHits: recorded.consultHits,
      knowledgeSourceIds: recorded.knowledgeSourceIds,
      factRefs: recorded.factRefs,
      lessonIds: recorded.lessonIds,
      ...(recorded.promptVersionId ? { promptVersionId: recorded.promptVersionId } : {}),
      replyHash: recorded.replyHash,
      missingSources: [],
    };
  }

  const missingSources: string[] = ['consult', 'fact_refs', 'prompt_version'];
  const route = input.inboundMessageId
    ? store.getRouteRecord({ brandId: input.brandId, inboundMessageId: input.inboundMessageId })
    : undefined;
  if (!route) missingSources.push('route');

  const lessonIds = store.listLessons({ brandId: input.brandId, limit: 500 })
    .filter((lesson) => lesson.appliedAt <= input.replyTimestamp
      && (lesson.revertedAt === undefined || lesson.revertedAt > input.replyTimestamp))
    .map((lesson) => lesson.id);

  const stageAtReply = store.stageAt({ brandId: input.brandId, chatId: input.chatId, at: input.replyTimestamp });
  const handoff = store.handoffForTurn({
    brandId: input.brandId,
    chatId: input.chatId,
    ...(input.inboundMessageId ? { inboundMessageId: input.inboundMessageId } : {}),
    before: input.replyTimestamp,
  });

  return {
    completeness: 'reconstructed',
    chatId: input.chatId,
    ...(input.inboundMessageId ? { inboundMessageId: input.inboundMessageId } : {}),
    ...(input.replyMessageId ? { replyMessageId: input.replyMessageId } : {}),
    replyTimestamp: input.replyTimestamp,
    knowledgeSourceIds: [],
    factRefs: [],
    lessonIds,
    ...(route ? {
      route: {
        tier: route.tier,
        selectedModel: route.selectedModel,
        source: route.source,
        confidence: route.confidence,
        outcome: route.outcome,
        preferenceApplied: route.preferenceApplied,
      },
    } : {}),
    ...(stageAtReply ? { stageAtReply } : {}),
    ...(handoff ? { handoff: { reason: handoff.reason ?? 'unknown', ...(handoff.outcome ? { outcome: handoff.outcome } : {}) } } : {}),
    missingSources,
  };
}
