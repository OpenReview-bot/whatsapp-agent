import {
  type BanditArmStats,
  type CommitmentRecord,
  type KnowledgeGapRecord,
  type ProactiveOpportunity,
  isCommitmentStatus,
  isOpportunityKind,
  isOpportunityState,
  isPlaybookMode,
} from './proactive-intelligence-types';

/** #270: row mappers for ProactiveIntelligenceStore, split out of proactive-intelligence-store.ts. */

export function mapCommitment(row: Record<string, unknown>): CommitmentRecord | null {
  if (
    typeof row.id !== 'string' ||
    typeof row.brand_id !== 'string' ||
    typeof row.chat_id !== 'string' ||
    typeof row.contact_id !== 'string' ||
    (row.party !== 'agent' && row.party !== 'customer') ||
    typeof row.description !== 'string' ||
    typeof row.due_at !== 'number' ||
    !isCommitmentStatus(row.status) ||
    typeof row.created_at !== 'number' ||
    typeof row.updated_at !== 'number'
  ) {
    return null;
  }
  return {
    id: row.id,
    brandId: row.brand_id,
    chatId: row.chat_id,
    contactId: row.contact_id,
    party: row.party,
    description: row.description,
    dueAt: row.due_at,
    dueInferred: row.due_inferred === 1,
    status: row.status,
    sourceMessageId: typeof row.source_message_id === 'string' ? row.source_message_id : undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    fulfilledAt: typeof row.fulfilled_at === 'number' ? row.fulfilled_at : undefined,
  };
}

export function mapOpportunity(row: Record<string, unknown>): ProactiveOpportunity | null {
  if (
    typeof row.id !== 'string' ||
    typeof row.brand_id !== 'string' ||
    !isOpportunityKind(row.kind) ||
    typeof row.chat_id !== 'string' ||
    typeof row.contact_id !== 'string' ||
    typeof row.source_ref !== 'string' ||
    typeof row.title !== 'string' ||
    typeof row.reason !== 'string' ||
    typeof row.suggested_message !== 'string' ||
    typeof row.due_at !== 'number' ||
    typeof row.expires_at !== 'number' ||
    !isOpportunityState(row.state) ||
    !isPlaybookMode(row.playbook_mode) ||
    typeof row.created_at !== 'number' ||
    typeof row.updated_at !== 'number'
  ) {
    return null;
  }
  return {
    id: row.id,
    brandId: row.brand_id,
    kind: row.kind,
    chatId: row.chat_id,
    contactId: row.contact_id,
    sourceRef: row.source_ref,
    title: row.title,
    reason: row.reason,
    suggestedMessage: row.suggested_message,
    estimatedValue: typeof row.estimated_value === 'number' ? row.estimated_value : 0,
    priorityScore: typeof row.priority_score === 'number' ? row.priority_score : 0,
    dueAt: row.due_at,
    expiresAt: row.expires_at,
    state: row.state,
    playbookMode: row.playbook_mode,
    draftId: typeof row.draft_id === 'string' ? row.draft_id : undefined,
    variantId: typeof row.variant_id === 'string' ? row.variant_id : undefined,
    outcomeReason: typeof row.outcome_reason === 'string' ? row.outcome_reason : undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function mapKnowledgeGap(row: Record<string, unknown>): KnowledgeGapRecord | null {
  if (
    typeof row.id !== 'string' ||
    typeof row.brand_id !== 'string' ||
    typeof row.topic !== 'string' ||
    typeof row.sample_question !== 'string' ||
    typeof row.occurrence_count !== 'number' ||
    (row.status !== 'open' && row.status !== 'approved' && row.status !== 'dismissed') ||
    typeof row.last_seen_at !== 'number' ||
    typeof row.created_at !== 'number' ||
    typeof row.updated_at !== 'number'
  ) {
    return null;
  }
  return {
    id: row.id,
    brandId: row.brand_id,
    topic: row.topic,
    sampleQuestion: row.sample_question,
    occurrenceCount: row.occurrence_count,
    status: row.status,
    proposedAnswer: typeof row.proposed_answer === 'string' ? row.proposed_answer : undefined,
    lastSeenAt: row.last_seen_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function mapBanditArm(row: Record<string, unknown>): BanditArmStats | null {
  if (
    typeof row.brand_id !== 'string' ||
    !isOpportunityKind(row.kind) ||
    typeof row.variant_id !== 'string' ||
    typeof row.impressions !== 'number' ||
    typeof row.replies !== 'number' ||
    typeof row.conversions !== 'number' ||
    typeof row.opt_outs !== 'number' ||
    typeof row.owner_rejections !== 'number' ||
    typeof row.alpha !== 'number' ||
    typeof row.beta !== 'number' ||
    typeof row.updated_at !== 'number'
  ) {
    return null;
  }
  return {
    brandId: row.brand_id,
    kind: row.kind,
    variantId: row.variant_id,
    impressions: row.impressions,
    replies: row.replies,
    conversions: row.conversions,
    optOuts: row.opt_outs,
    ownerRejections: row.owner_rejections,
    alpha: row.alpha,
    beta: row.beta,
    updatedAt: row.updated_at,
  };
}
