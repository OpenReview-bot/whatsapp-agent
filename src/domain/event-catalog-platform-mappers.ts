import type { CatalogEmission } from './event-catalog';

/**
 * Catalog mappers for platform events: polls, Meta webhooks, labels, radar alerts, verification
 * and the rest of the catalog after the message mappers.
 * Split out of event-catalog.ts for #270, which re-exports every mapper here.
 */

// --- Poll mappers (#497 lifecycle) ---------------------------------------

export function mapPollCreated(input: {
  chatId: string;
  pollMessageId: string;
  pollIntentId?: string;
  question: string;
  optionCount: number;
  selectableCount: number;
  state: string;
}): CatalogEmission {
  return {
    event: 'poll.created',
    data: {
      chatId: input.chatId, pollMessageId: input.pollMessageId,
      ...(input.pollIntentId ? { pollIntentId: input.pollIntentId } : {}),
      question: input.question, optionCount: input.optionCount,
      selectableCount: input.selectableCount, state: input.state,
    },
  };
}

export interface PollVoteLike {
  pollMessageId: string;
  voterJid: string;
  selectedOptions: string[];
  selectedIndexes: number[];
  previousIndexes: number[];
  totalVoters: number;
  tallies: Array<{ index: number; votes: number }>;
  votedAtMs: number;
}

export function mapPollVoted(chatId: string, vote: PollVoteLike): CatalogEmission {
  return {
    event: 'poll.voted',
    data: {
      chatId, pollMessageId: vote.pollMessageId, voterJid: vote.voterJid,
      selectedOptions: vote.selectedOptions, selectedIndexes: vote.selectedIndexes,
      previousIndexes: vote.previousIndexes, totalVoters: vote.totalVoters,
      tallies: vote.tallies, votedAtMs: vote.votedAtMs,
    },
  };
}

export function mapPollClosed(input: {
  chatId: string;
  pollMessageId: string;
  reason: 'owner' | 'expired';
  totalVoters: number;
  tallies: Array<{ index: number; votes: number }>;
  closedAt?: number;
}): CatalogEmission {
  return {
    event: 'poll.closed',
    data: {
      chatId: input.chatId, pollMessageId: input.pollMessageId, reason: input.reason,
      totalVoters: input.totalVoters, tallies: input.tallies,
      ...(input.closedAt !== undefined ? { closedAt: input.closedAt } : {}),
    },
  };
}

// --- Meta mappers --------------------------------------------------------

export interface MetaStatusLike {
  kind: 'receipt' | 'delivery_failed';
  chatId: string;
  nativeMessageId: string;
  status?: 'sent' | 'delivered' | 'read';
  metaError?: {
    classification: string; summary: string; nextAction: string;
    code?: number; subcode?: number;
  };
}

/** Meta statuses carry ids + states only; failures add the bounded, scrubbed error classification. */
export function mapMetaStatusEvent(event: MetaStatusLike): CatalogEmission {
  if (event.kind === 'delivery_failed') {
    return {
      event: 'message.status_changed',
      data: {
        chatId: event.chatId, messageId: event.nativeMessageId, status: 'failed',
        ...(event.metaError ? {
          error: {
            classification: event.metaError.classification,
            summary: event.metaError.summary,
            nextAction: event.metaError.nextAction,
            ...(event.metaError.code !== undefined ? { code: event.metaError.code } : {}),
            ...(event.metaError.subcode !== undefined ? { subcode: event.metaError.subcode } : {}),
          },
        } : {}),
      },
    };
  }
  return {
    event: 'message.status_changed',
    data: { chatId: event.chatId, messageId: event.nativeMessageId, status: event.status ?? 'sent' },
  };
}

export interface MetaTemplateLike {
  kind: 'template_status_update' | 'template_quality_update';
  templateName: string;
  languageCode: string;
  providerStatus?: string;
  providerTemplateId?: string;
  qualityScore?: string;
  previousQualityScore?: string;
}

// --- Label mappers (#502) -------------------------------------------------

export function mapLabelCreated(input: { labelId: string; name: string; tagId?: string }): CatalogEmission {
  return {
    event: 'label.created',
    data: { labelId: input.labelId, name: input.name, ...(input.tagId ? { tagId: input.tagId } : {}) },
  };
}

export function mapLabelUpdated(input: {
  labelId: string;
  name?: string;
  previousName?: string;
  change: 'renamed' | 'recolored' | 'deleted';
  tagId?: string;
}): CatalogEmission {
  return {
    event: 'label.updated',
    data: {
      labelId: input.labelId,
      ...(input.name ? { name: input.name } : {}),
      ...(input.previousName ? { previousName: input.previousName } : {}),
      change: input.change,
      ...(input.tagId ? { tagId: input.tagId } : {}),
    },
  };
}

export function mapLabelAssociationChanged(input: {
  chatId: string;
  labelId: string;
  name?: string;
  change: 'added' | 'removed';
  tagId?: string;
}): CatalogEmission {
  return {
    event: 'label.association_changed',
    data: {
      chatId: input.chatId,
      labelId: input.labelId,
      ...(input.name ? { name: input.name } : {}),
      change: input.change,
      ...(input.tagId ? { tagId: input.tagId } : {}),
    },
  };
}

// --- Radar alert mappers (#465 remainder) --------------------------------

export interface RadarAlertRaisedLike {
  chatId: string;
  stage: string;
  severity: 'medium' | 'high' | 'critical';
  severityScore: number;
  alertKind: 'raised' | 'reminded' | 'escalated';
  alertSeq: number;
  risks: readonly string[];
}

/** Radar alerts carry deal metadata only; alertSeq lets consumers dedupe at-least-once delivery. */
export function mapRadarAlertRaised(input: RadarAlertRaisedLike): CatalogEmission {
  return {
    event: 'deal.at_risk',
    data: {
      chatId: input.chatId,
      stage: input.stage,
      severity: input.severity,
      severityScore: input.severityScore,
      alertKind: input.alertKind,
      alertSeq: input.alertSeq,
      risks: [...input.risks],
    },
  };
}

export interface RadarAlertResolvedLike {
  chatId: string;
  stage: string;
  severityScore: number;
  reason: 'risk_cleared' | 'deal_closed' | 'alerts_disabled';
}

export function mapRadarAlertResolved(input: RadarAlertResolvedLike): CatalogEmission {
  return {
    event: 'deal.risk_resolved',
    data: {
      chatId: input.chatId,
      stage: input.stage,
      severityScore: input.severityScore,
      reason: input.reason,
    },
  };
}

export interface ConsensusEscalatedLike {
  proposalId: string;
  votesCast: number;
  eligibleVoters: number;
  dissentRatio: number;
  cause: 'no_quorum' | 'deadline';
}

/** Consensus emissions carry tallies only; vote reasons and brief text never leave through the catalog. */
export function mapConsensusEscalated(input: ConsensusEscalatedLike): CatalogEmission {
  return {
    event: 'team.consensus_escalated',
    data: {
      proposalId: input.proposalId,
      votesCast: input.votesCast,
      eligibleVoters: input.eligibleVoters,
      dissentRatio: input.dissentRatio,
      cause: input.cause,
    },
  };
}

export interface ConsensusDissentLike {
  proposalId: string;
  winningOption: string;
  dissentRatio: number;
}

export function mapConsensusDissent(input: ConsensusDissentLike): CatalogEmission {
  return {
    event: 'team.consensus_dissent',
    data: {
      proposalId: input.proposalId,
      winningOption: input.winningOption,
      dissentRatio: input.dissentRatio,
    },
  };
}

export interface ConsensusDeadlineLike {
  proposalId: string;
  stage: 'reminded' | 'escalated' | 'parked';
  deadlineAt: number;
}

export function mapConsensusDeadline(input: ConsensusDeadlineLike): CatalogEmission {
  return {
    event: 'team.consensus_deadline',
    data: {
      proposalId: input.proposalId,
      stage: input.stage,
      deadlineAt: input.deadlineAt,
    },
  };
}
/** #257: outbound-budget lifecycle events carry account metadata only — never message text or phone numbers. */
export function mapOutboundBudgetEvent(
  event: 'budget.exhausted' | 'outbound.paused' | 'outbound.resumed',
  data: Record<string, unknown>,
): CatalogEmission {
  return { event, data: { ...data } };
}

// --- Verification mapper (#493) -------------------------------------------

export interface VerificationUpdatedLike {
  chatId: string;
  status: 'on_whatsapp' | 'not_on_whatsapp';
  previousStatus?: 'on_whatsapp' | 'not_on_whatsapp';
  source: 'onwhatsapp' | 'inbound' | 'send_accepted' | 'send_receipt' | 'manual';
  lidJid?: string;
  checkedAt: number;
  expiresAt: number;
}

/** Verification transitions carry registration metadata only — never message content. */
export function mapVerificationUpdated(input: VerificationUpdatedLike): CatalogEmission {
  return {
    event: 'contact.verification_updated',
    data: {
      chatId: input.chatId,
      status: input.status,
      ...(input.previousStatus ? { previousStatus: input.previousStatus } : {}),
      source: input.source,
      ...(input.lidJid ? { lidJid: input.lidJid } : {}),
      checkedAt: input.checkedAt,
      expiresAt: input.expiresAt,
    },
  };
}

export interface ContractUpdatedLike {
  chatId: string;
  taskKey: string;
  revision: number;
  previousRevision: number;
  changedFields: readonly string[];
  criticality: 'low' | 'normal' | 'high';
  authority: 'report_only' | 'decide_within_scope' | 'needs_ceo_approval';
}

/** Contract edits carry field names and bands only; the contract text stays in the owner panel. */
export function mapContractUpdated(input: ContractUpdatedLike): CatalogEmission {
  return {
    event: 'executive.contract_updated',
    data: {
      chatId: input.chatId,
      taskKey: input.taskKey,
      revision: input.revision,
      previousRevision: input.previousRevision,
      changedFields: [...input.changedFields],
      criticality: input.criticality,
      authority: input.authority,
    },
  };
}

export type TaskEscalationCause = 'nudges_exhausted' | 'check_in_unanswered' | 'repeated_misses' | 'contract_overdue';

export interface TaskEscalatedLike {
  chatId: string;
  taskKey: string;
  cause: TaskEscalationCause;
  nudgeCount: number;
  criticality: 'low' | 'normal' | 'high' | null;
  revision: number | null;
}

/** Escalations carry the cause and counts only; a contract-less task reports criticality 'none'. */
export function mapTaskEscalated(input: TaskEscalatedLike): CatalogEmission {
  return {
    event: 'executive.task_escalated',
    data: {
      chatId: input.chatId,
      taskKey: input.taskKey,
      cause: input.cause,
      nudgeCount: input.nudgeCount,
      criticality: input.criticality ?? 'none',
      ...(input.revision !== null ? { revision: input.revision } : {}),
    },
  };
}

/** Template events carry name/status/quality only — never provider bodies or tokens. */
export function mapMetaTemplateEvent(event: MetaTemplateLike, normalizedStatus?: string): CatalogEmission {
  if (event.kind === 'template_quality_update') {
    return {
      event: 'template.status_changed',
      data: {
        templateName: event.templateName, languageCode: event.languageCode, change: 'quality',
        ...(event.qualityScore ? { qualityScore: event.qualityScore } : {}),
        ...(event.previousQualityScore ? { previousQualityScore: event.previousQualityScore } : {}),
        ...(event.providerTemplateId ? { providerTemplateId: event.providerTemplateId } : {}),
      },
    };
  }
  return {
    event: 'template.status_changed',
    data: {
      templateName: event.templateName, languageCode: event.languageCode, change: 'status',
      ...(event.providerStatus ? { providerStatus: event.providerStatus } : {}),
      ...(normalizedStatus ? { status: normalizedStatus } : {}),
      ...(event.providerTemplateId ? { providerTemplateId: event.providerTemplateId } : {}),
    },
  };
}

export interface GroupMetadataChangedLike {
  groupId: string;
  changedFields: readonly string[];
  subject?: string;
  participantCount?: number;
  selfRole?: string;
}

/** #501: group drift carries field names and counts only — never roster JIDs or the invite code. */
export function mapGroupMetadataChanged(input: GroupMetadataChangedLike): CatalogEmission {
  return {
    event: 'group.metadata_changed',
    data: {
      chatId: input.groupId,
      changedFields: [...input.changedFields],
      ...(input.subject !== undefined ? { subject: input.subject } : {}),
      ...(input.participantCount !== undefined ? { participantCount: input.participantCount } : {}),
      ...(input.selfRole !== undefined ? { selfRole: input.selfRole } : {}),
    },
  };
}

export interface GroupInviteRevokedLike {
  groupId: string;
  inviteGeneration: number;
  actor: 'owner' | 'external';
}

/** #501: a rotation announces the generation, never the code that died or replaced it. */
export function mapGroupInviteRevoked(input: GroupInviteRevokedLike): CatalogEmission {
  return {
    event: 'group.invite_revoked',
    data: {
      chatId: input.groupId,
      inviteGeneration: input.inviteGeneration,
      actor: input.actor,
    },
  };
}

export interface GroupCreatedLike {
  groupId: string;
  subject?: string;
  participantCount?: number;
  actor?: 'owner' | 'external';
}

/** #501 slice 2: creation announces subject and roster size, never the invite code. */
export function mapGroupCreated(input: GroupCreatedLike): CatalogEmission {
  return {
    event: 'group.created',
    data: {
      chatId: input.groupId,
      ...(input.subject !== undefined ? { subject: input.subject } : {}),
      ...(input.participantCount !== undefined ? { participantCount: input.participantCount } : {}),
      actor: input.actor ?? 'owner',
    },
  };
}

export interface GroupParticipantsChangedLike {
  groupId: string;
  action: 'add' | 'remove' | 'promote' | 'demote';
  requested: number;
  succeeded: number;
  failed: number;
  actor?: 'owner' | 'external';
}

const PARTICIPANT_EVENTS = {
  add: 'group.participant_added',
  remove: 'group.participant_removed',
  promote: 'group.participant_promoted',
  demote: 'group.participant_demoted',
} as const;

/** #501 slice 2: participant mutations announce counts only — JIDs stay in the audit store. */
export function mapGroupParticipantsChanged(input: GroupParticipantsChangedLike): CatalogEmission {
  return {
    event: PARTICIPANT_EVENTS[input.action],
    data: {
      chatId: input.groupId,
      requested: input.requested,
      succeeded: input.succeeded,
      failed: input.failed,
      actor: input.actor ?? 'owner',
    },
  };
}

export interface GroupSettingsChangedLike {
  groupId: string;
  changedFields: readonly string[];
  actor?: 'owner' | 'external';
}

/** #501 slice 2: settings changes announce field names only. */
export function mapGroupSettingsChanged(input: GroupSettingsChangedLike): CatalogEmission {
  return {
    event: 'group.settings_changed',
    data: {
      chatId: input.groupId,
      changedFields: [...input.changedFields],
      actor: input.actor ?? 'owner',
    },
  };
}

export interface GroupLeftLike {
  groupId: string;
  actor?: 'owner' | 'external';
}

/** #501 slice 2: leaving is announced once the transport confirms it. */
export function mapGroupLeft(input: GroupLeftLike): CatalogEmission {
  return {
    event: 'group.left',
    data: {
      chatId: input.groupId,
      actor: input.actor ?? 'owner',
    },
  };
}

export interface GroupJoinRequestReceivedLike {
  groupId: string;
  newCount: number;
  pendingCount: number;
}

/** #501 slice 3: queue arrivals announce counts only — requester JIDs stay in the queue store. */
export function mapGroupJoinRequestReceived(input: GroupJoinRequestReceivedLike): CatalogEmission {
  return {
    event: 'group.join_request_received',
    data: {
      chatId: input.groupId,
      newCount: input.newCount,
      pendingCount: input.pendingCount,
    },
  };
}

export interface GroupJoinRequestDecidedLike {
  groupId: string;
  action: 'approve' | 'reject';
  requested: number;
  succeeded: number;
  failed: number;
  pendingCount?: number;
  actor?: 'owner' | 'external' | 'policy';
}

/** #501 slice 3: decisions announce counts only, like participant mutations. */
export function mapGroupJoinRequestDecided(input: GroupJoinRequestDecidedLike): CatalogEmission {
  return {
    event: input.action === 'approve' ? 'group.join_request_approved' : 'group.join_request_rejected',
    data: {
      chatId: input.groupId,
      requested: input.requested,
      succeeded: input.succeeded,
      failed: input.failed,
      ...(input.pendingCount !== undefined ? { pendingCount: input.pendingCount } : {}),
      actor: input.actor ?? 'owner',
    },
  };
}

export interface GroupJoinPolicyChangedLike {
  groupId: string;
  changedFields: string[];
  revision: number;
}

/** #501 slice 4: policy saves announce field names + revision only — list JIDs stay in the policy store. */
export function mapGroupJoinPolicyChanged(input: GroupJoinPolicyChangedLike): CatalogEmission {
  return {
    event: 'group.join_policy_changed',
    data: {
      chatId: input.groupId,
      changedFields: input.changedFields,
      revision: input.revision,
    },
  };
}
