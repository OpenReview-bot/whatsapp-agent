import type {
  BanditArmStats,
  CommitmentRecord,
  KnowledgeGapRecord,
  OpportunityKind,
  ProactiveIntelligenceStore,
  ProactiveOpportunity,
} from '../agent/proactive-intelligence-store';
import type { AutonomyAction, ChatMessage, ChatSummary, ContactDossier } from '../domain/types';
import type { SalesDealState } from '../sales/types';
import type { JepaWorldModel, WorldPrediction } from './jepa-world-model';

export interface ConversationGoalState {
  goal: string;
  stage: string;
  missingSlots: string[];
  openCommitmentsCount: number;
  nextStep: string;
}

export interface WorldGateEvaluation {
  action: AutonomyAction;
  downgraded: boolean;
  reason?: string;
  prediction: WorldPrediction;
  factors: [number, number, number, number];
}

export interface OwnerMorningBrief {
  generatedAt: number;
  brandId: string;
  hotOpportunities: Array<{
    id: string;
    kind: OpportunityKind;
    chatId: string;
    title: string;
    estimatedValue: number;
    priorityScore: number;
    state: string;
  }>;
  dueCommitments: Array<{
    id: string;
    chatId: string;
    party: 'agent' | 'customer';
    description: string;
    dueAt: number;
    overdue: boolean;
  }>;
  unansweredChatsCount: number;
  pendingDraftsCount: number;
  knowledgeGapsCount: number;
  promiseKeptRate: number;
  proactiveReplyRate: number;
  proactiveOptOutRate: number;
  expectedPipelineValue: number;
}

/**
 * Derives a compact, structured goal state for the current conversation so the moderator
 * knows what slot/question closes the loop instead of only reacting to the last message.
 */
export function deriveConversationGoalState(input: {
  dossier?: Pick<ContactDossier, 'stage' | 'facts' | 'commitments'> | null;
  deal?: Pick<SalesDealState, 'stage' | 'qualification' | 'nextBestAction' | 'detectedSignals'> | null;
  openCommitments?: CommitmentRecord[];
}): ConversationGoalState {
  const stage = input.deal?.stage ?? input.dossier?.stage ?? 'lead';
  const missingSlots: string[] = [];

  if (input.deal?.qualification) {
    const q = input.deal.qualification;
    if (!q.need) missingSlots.push('customer_need');
    if (!q.budget) missingSlots.push('budget');
    if (!q.timeline) missingSlots.push('timeline');
  } else if (!input.dossier?.facts?.length) {
    missingSlots.push('customer_need');
  }

  const openCommitmentsCount = input.openCommitments?.length ?? 0;
  let goal = 'Assist customer and move conversation forward';
  if (stage === 'lead' || stage === 'discovery') {
    goal = 'Qualify customer need and identify the right product/service';
  } else if (stage === 'qualified' || stage === 'value_framing' || stage === 'objection_handling' || stage === 'closing' || stage === 'negotiation') {
    goal = 'Resolve objections and close the order or booking';
  } else if (stage === 'post_sale' || stage === 'customer' || stage === 'vip') {
    goal = 'Deliver high-touch support and retain loyalty';
  }

  const nextStep =
    input.deal?.nextBestAction ||
    (missingSlots.length > 0 ? `Clarify ${missingSlots[0]}` : openCommitmentsCount > 0 ? 'Fulfill open commitment' : 'Confirm next step');

  return {
    goal,
    stage,
    missingSlots,
    openCommitmentsCount,
    nextStep,
  };
}

/**
 * Formats Goal State into a minimal prompt section (only included when meaningful).
 */
export function formatGoalStatePrompt(state: ConversationGoalState): string {
  const parts = [
    `[GOAL STATE]`,
    `Goal: ${state.goal} | Stage: ${state.stage}`,
    state.missingSlots.length > 0 ? `Missing info to clarify naturally: ${state.missingSlots.join(', ')}` : 'Qualification complete',
    state.openCommitmentsCount > 0 ? `Open commitments: ${state.openCommitmentsCount}` : null,
    `Next best step: ${state.nextStep}`,
  ].filter(Boolean);
  return parts.join('\n');
}

/**
 * Pre-Decision World Model Gate (FL-068 fail-closed / tighten-only):
 * Evaluates JEPA world prediction BEFORE finalizing an outbound reply.
 * Never upgrades human/draft to reply; only downgrades risky/uncertain replies to draft.
 */
export function evaluatePreDecisionWorldGate(input: {
  worldModel: JepaWorldModel;
  messages: Pick<ChatMessage, 'isFromMe' | 'text' | 'timestamp'>[];
  dossier?: Pick<ContactDossier, 'stage' | 'facts' | 'commitments'> | null;
  intent: string;
  inboundText: string;
  confidence: number;
  proposedAction: AutonomyAction;
  overrideThreshold?: number;
  uncertaintyThreshold?: number;
}): WorldGateEvaluation {
  const overrideThreshold = input.overrideThreshold ?? 0.55;
  const uncertaintyThreshold = input.uncertaintyThreshold ?? 0.8;

  const worldState = input.worldModel.encodeObservation({
    messages: input.messages,
    dossier: input.dossier,
    intent: input.intent,
    inboundText: input.inboundText,
    confidence: input.confidence,
  });

  const prediction = input.worldModel.predictOutcome(worldState, input.proposedAction, input.confidence);

  if (
    input.proposedAction === 'reply' &&
    (prediction.predictedOverrideProb >= overrideThreshold || prediction.uncertainty >= uncertaintyThreshold)
  ) {
    return {
      action: 'draft',
      downgraded: true,
      reason: `WorldModel gate held reply as draft (overrideProb=${prediction.predictedOverrideProb.toFixed(2)}, uncertainty=${prediction.uncertainty.toFixed(2)})`,
      prediction,
      factors: worldState.factors,
    };
  }

  return {
    action: input.proposedAction,
    downgraded: false,
    prediction,
    factors: worldState.factors,
  };
}

/**
 * Bounded Thompson-sampling / Beta-mean selector over owner-approved variants only.
 */
export function selectPlaybookVariant(
  store: ProactiveIntelligenceStore,
  brandId: string,
  kind: OpportunityKind,
  approvedVariants: readonly string[],
  exploreRandom: () => number = Math.random
): string {
  if (approvedVariants.length === 0) return 'default';
  if (approvedVariants.length === 1) return approvedVariants[0] ?? 'default';

  const stats = store.listBanditStats(brandId, kind);
  const byVariant = new Map<string, BanditArmStats>(stats.map((s) => [s.variantId, s]));

  let bestVariant = approvedVariants[0] ?? 'default';
  let bestScore = -1;

  for (const variant of approvedVariants) {
    const arm = byVariant.get(variant);
    const alpha = arm?.alpha ?? 1;
    const beta = arm?.beta ?? 1;
    const mean = alpha / (alpha + beta);
    const std = Math.sqrt((alpha * beta) / (Math.pow(alpha + beta, 2) * (alpha + beta + 1)));
    // Bounded exploration jitter around posterior mean
    const sample = mean + (exploreRandom() - 0.5) * 2 * std;
    if (sample > bestScore) {
      bestScore = sample;
      bestVariant = variant;
    }
  }

  return bestVariant;
}

/**
 * Builds the structured Owner Morning Brief from live stores.
 */
export function buildOwnerMorningBrief(input: {
  brandId: string;
  now?: number;
  opportunities: ProactiveOpportunity[];
  commitments: CommitmentRecord[];
  chats: ChatSummary[];
  pendingDraftsCount: number;
  knowledgeGaps: KnowledgeGapRecord[];
  commitmentMetrics: { promiseKeptRate: number };
  outcomeMetrics: { replyRate: number; optOutRate: number };
}): OwnerMorningBrief {
  const now = input.now ?? Date.now();
  const hotOpportunities = input.opportunities
    .filter((o) => o.state === 'detected' || o.state === 'drafted')
    .toSorted((a, b) => b.priorityScore - a.priorityScore)
    .slice(0, 5)
    .map((o) => ({
      id: o.id,
      kind: o.kind,
      chatId: o.chatId,
      title: o.title,
      estimatedValue: o.estimatedValue,
      priorityScore: o.priorityScore,
      state: o.state,
    }));

  const dueCommitments = input.commitments
    .filter((c) => c.status === 'open' || c.status === 'reminded')
    .slice(0, 5)
    .map((c) => ({
      id: c.id,
      chatId: c.chatId,
      party: c.party,
      description: c.description,
      dueAt: c.dueAt,
      overdue: c.dueAt < now,
    }));

  const unansweredChatsCount = input.chats.filter((c) => (c.unreadCount ?? 0) > 0 && !c.id.endsWith('@g.us')).length;
  const expectedPipelineValue = hotOpportunities.reduce((sum, o) => sum + o.estimatedValue, 0);

  return {
    generatedAt: now,
    brandId: input.brandId,
    hotOpportunities,
    dueCommitments,
    unansweredChatsCount,
    pendingDraftsCount: input.pendingDraftsCount,
    knowledgeGapsCount: input.knowledgeGaps.length,
    promiseKeptRate: input.commitmentMetrics.promiseKeptRate,
    proactiveReplyRate: input.outcomeMetrics.replyRate,
    proactiveOptOutRate: input.outcomeMetrics.optOutRate,
    expectedPipelineValue,
  };
}

/**
 * Formats the Owner Morning Brief for WhatsApp delivery in Arabic or English.
 */
export function formatOwnerMorningBriefText(brief: OwnerMorningBrief, language: 'ar' | 'en' = 'ar'): string {
  if (language === 'en') {
    const lines = [
      `Morning Brief (${new Date(brief.generatedAt).toLocaleDateString('en-US')})`,
      `- Unread chats: ${brief.unansweredChatsCount} | Pending drafts: ${brief.pendingDraftsCount}`,
      `- Hot opportunities: ${brief.hotOpportunities.length} (est. value: ${Math.round(brief.expectedPipelineValue)})`,
      `- Open commitments: ${brief.dueCommitments.length} (promise-kept rate: ${Math.round(brief.promiseKeptRate * 100)}%)`,
      `- Knowledge gaps to review: ${brief.knowledgeGapsCount}`,
    ];
    if (brief.hotOpportunities.length > 0) {
      lines.push('', 'Top opportunities:');
      for (const o of brief.hotOpportunities.slice(0, 3)) {
        lines.push(`• ${o.title} (${o.kind})`);
      }
    }
    return lines.join('\n');
  }

  const lines = [
    `ملخص الصباح الذكي (${new Date(brief.generatedAt).toLocaleDateString('ar-EG')})`,
    `- محادثات غير مقروءة: ${brief.unansweredChatsCount} | مسودات بانتظار الاعتماد: ${brief.pendingDraftsCount}`,
    `- فرص ساخنة: ${brief.hotOpportunities.length} (قيمة متوقعة: ${Math.round(brief.expectedPipelineValue)})`,
    `- وعود مفتوحة: ${brief.dueCommitments.length} (نسبة الوفاء بالوعود: ${Math.round(brief.promiseKeptRate * 100)}%)`,
    `- ثغرات معرفية تحتاج مراجعتك: ${brief.knowledgeGapsCount}`,
  ];
  if (brief.hotOpportunities.length > 0) {
    lines.push('', 'أهم الفرص الآن:');
    for (const o of brief.hotOpportunities.slice(0, 3)) {
      lines.push(`• ${o.title}`);
    }
  }
  return lines.join('\n');
}
