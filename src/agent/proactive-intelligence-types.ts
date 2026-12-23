import { createHash } from 'node:crypto';

/** #270: proactive intelligence records, kinds, states and deterministic ids, split out of proactive-intelligence-store.ts. */

export type CommitmentParty = 'agent' | 'customer';
export const COMMITMENT_STATUSES = ['open', 'reminded', 'fulfilled', 'cancelled', 'expired'] as const;
export type CommitmentStatus = (typeof COMMITMENT_STATUSES)[number];
export const isCommitmentStatus = (value: unknown): value is CommitmentStatus =>
  typeof value === 'string' && COMMITMENT_STATUSES.some((s) => s === value);

export interface CommitmentRecord {
  id: string;
  brandId: string;
  chatId: string;
  contactId: string;
  party: CommitmentParty;
  description: string;
  dueAt: number;
  dueInferred: boolean;
  status: CommitmentStatus;
  sourceMessageId?: string;
  createdAt: number;
  updatedAt: number;
  fulfilledAt?: number;
}

export interface CommitmentMetrics {
  total: number;
  open: number;
  overdue: number;
  fulfilled: number;
  promiseKeptRate: number;
}

export const OPPORTUNITY_KINDS = [
  'proposal_unanswered',
  'stalled_stage',
  'ghosting_risk',
  'reservation_upcoming',
  'reservation_no_show',
  'post_purchase',
  'commitment_due',
] as const;

export type OpportunityKind = (typeof OPPORTUNITY_KINDS)[number];
export const OPPORTUNITY_STATES = [
  'detected',
  'drafted',
  'sent',
  'replied',
  'converted',
  'dismissed',
  'expired',
  'opted_out',
] as const;
export type OpportunityState = (typeof OPPORTUNITY_STATES)[number];
export const isOpportunityState = (value: unknown): value is OpportunityState =>
  typeof value === 'string' && OPPORTUNITY_STATES.some((s) => s === value);
export type PlaybookMode = 'shadow' | 'copilot' | 'autopilot';

export interface ProactiveOpportunity {
  id: string;
  brandId: string;
  kind: OpportunityKind;
  chatId: string;
  contactId: string;
  sourceRef: string;
  title: string;
  reason: string;
  suggestedMessage: string;
  estimatedValue: number;
  priorityScore: number;
  dueAt: number;
  expiresAt: number;
  state: OpportunityState;
  playbookMode: PlaybookMode;
  draftId?: string;
  variantId?: string;
  outcomeReason?: string;
  createdAt: number;
  updatedAt: number;
}

export interface PlaybookConfig {
  brandId: string;
  kind: OpportunityKind;
  mode: PlaybookMode;
  weeklyCap: number;
  updatedAt: number;
}

export interface KnowledgeGapRecord {
  id: string;
  brandId: string;
  topic: string;
  sampleQuestion: string;
  occurrenceCount: number;
  status: 'open' | 'approved' | 'dismissed';
  proposedAnswer?: string;
  lastSeenAt: number;
  createdAt: number;
  updatedAt: number;
}

export interface BanditArmStats {
  brandId: string;
  kind: OpportunityKind;
  variantId: string;
  impressions: number;
  replies: number;
  conversions: number;
  optOuts: number;
  ownerRejections: number;
  alpha: number;
  beta: number;
  updatedAt: number;
}

export interface ProactiveOutcomeMetrics {
  totalOpportunities: number;
  sentCount: number;
  repliedCount: number;
  convertedCount: number;
  optOutCount: number;
  dismissedCount: number;
  replyRate: number;
  conversionRate: number;
  optOutRate: number;
}

export const DEFAULT_WEEKLY_CAP = 2;

export function sha256(parts: unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 24);
}

export function isOpportunityKind(value: unknown): value is OpportunityKind {
  return typeof value === 'string' && OPPORTUNITY_KINDS.some((k) => k === value);
}

export function isPlaybookMode(value: unknown): value is PlaybookMode {
  return value === 'shadow' || value === 'copilot' || value === 'autopilot';
}

export function deterministicCommitmentId(brandId: string, chatId: string, description: string): string {
  const normalized = description.trim().toLowerCase().replace(/\s+/g, ' ');
  return `cmt:${sha256([brandId, chatId, normalized])}`;
}

export function deterministicOpportunityId(
  kind: OpportunityKind,
  brandId: string,
  contactId: string,
  sourceRef: string
): string {
  return `opp:${kind}:${sha256([brandId, contactId, sourceRef])}`;
}

export function deterministicKnowledgeGapId(brandId: string, topic: string): string {
  const normalized = topic.trim().toLowerCase().replace(/\s+/g, ' ');
  return `gap:${sha256([brandId, normalized])}`;
}
