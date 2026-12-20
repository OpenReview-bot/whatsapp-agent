import { createHash } from 'node:crypto';
import type { Database } from 'bun:sqlite';
import type { SendIntent, SendIntentInput, SendLedger } from '../../domain/send-ledger';
import { isRecord } from '../../domain/sqlite-values';
import type { RecipientBinding } from '../../identity/contact-directory';
import { isEpochMillis, isTeamCoordinatorId } from './contracts';

export interface TeamSendProvenance {
  workspaceId: string;
  projectId: string;
  objectiveId: string;
  taskId: string;
  taskRevision: number;
  memberId: string;
  enrollmentRevision: number;
  consentGeneration: number;
  grantId: string;
  grantRevision: number;
  approvalId: string;
  approvalRevision: number;
  transportAccountId: string;
  action: 'ask' | 'request_handoff' | 'confirm_receipt';
}

export interface TeamTextInput extends SendIntentInput {
  sourceKind: 'team';
  actionKind: 'text';
  expiresAt: number;
  recipientBinding: RecipientBinding;
  team: TeamSendProvenance;
}

const idFields = ['workspaceId', 'projectId', 'objectiveId', 'taskId', 'memberId', 'grantId', 'approvalId',
  'transportAccountId'] as const;
const revisionFields = ['taskRevision', 'enrollmentRevision', 'consentGeneration', 'grantRevision', 'approvalRevision'] as const;
const nonnegative = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

export function isTeamSendProvenance(value: unknown): value is TeamSendProvenance {
  return isRecord(value) && Object.keys(value).length === idFields.length + revisionFields.length + 1
    && idFields.every(field => isTeamCoordinatorId(value[field]))
    && revisionFields.every(field => nonnegative(value[field]))
    && (value.action === 'ask' || value.action === 'request_handoff' || value.action === 'confirm_receipt');
}

export function isTeamTextInput(input: SendIntentInput): input is TeamTextInput {
  const binding = input.recipientBinding;
  return input.sourceKind === 'team' && input.actionKind === 'text' && isTeamCoordinatorId(input.sourceId)
    && nonnegative(input.sourceRevision) && nonnegative(input.policyRevision) && isEpochMillis(input.expiresAt)
    && isTeamSendProvenance(input.team) && /^\d{5,20}@s\.whatsapp\.net$/.test(input.chatId)
    && typeof input.text === 'string' && Boolean(input.text.trim()) && input.text.length <= 4096
    && (input.replyToMessageId === undefined || (typeof input.replyToMessageId === 'string'
      && input.replyToMessageId.length > 0 && input.replyToMessageId.length <= 512))
    && Boolean(binding && binding.jid === input.chatId && isTeamCoordinatorId(binding.aliasId)
      && isTeamCoordinatorId(binding.contactId) && isTeamCoordinatorId(binding.rawContactId)
      && typeof binding.brandId === 'string' && binding.brandId.length > 0 && binding.brandId.length <= 200
      && nonnegative(binding.identityVersion) && binding.identityVersion > 0)
    && input.parentIntentId === undefined && input.simulatedDelayMs === undefined
    && input.stickerBase64 === undefined && input.template === undefined && input.templateEligibility === undefined;
}

const provenanceValues = (team: TeamSendProvenance) =>
  [...idFields.map(field => team[field]), ...revisionFields.map(field => team[field]), team.action];
const bindingValues = (binding: RecipientBinding) =>
  [binding.brandId, binding.jid, binding.contactId, binding.rawContactId, binding.aliasId, binding.identityVersion];

export function teamApprovalDigest(input: TeamTextInput): string {
  return createHash('sha256').update(JSON.stringify([
    'team-text-v1', input.sourceId, input.sourceRevision, input.policyRevision, input.chatId, input.text,
    input.replyToMessageId ?? null, input.expiresAt, bindingValues(input.recipientBinding), provenanceValues(input.team),
  ])).digest('hex');
}

export function queueTeamText(ledger: SendLedger, input: TeamTextInput, now = Date.now()) {
  if (!isTeamTextInput(input)) throw new TypeError('Invalid team text intent');
  return ledger.createIntentWithStatus(input, now);
}

export interface LiveTeamDelivery {
  team: TeamSendProvenance;
  binding: RecipientBinding;
  approvedDigest: string;
  expiresAt: number;
  policyRevision: number;
  decision: 'eligible' | 'approval_required' | 'deny' | 'shadow' | 'draft' | 'allow_internal';
  reply: {
    transport: 'meta-cloud' | 'baileys';
    transportAccountId: string;
    lastInboundAt: number;
    releaseApproved: boolean;
    optedIn: boolean;
    humanEscalation: boolean;
    initiating: boolean;
  };
}

const SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;

function eligibleReply(reply: LiveTeamDelivery['reply'], account: string, now: number): boolean {
  return reply.transport === 'meta-cloud' && reply.transportAccountId === account
    && reply.releaseApproved && reply.optedIn && reply.humanEscalation && !reply.initiating
    && isEpochMillis(reply.lastInboundAt) && reply.lastInboundAt <= now && now - reply.lastInboundAt < SERVICE_WINDOW_MS;
}

export type TeamDeliveryVerifier = (intent: SendIntent, db: Database, now: number) => boolean;

/** Host-only port: read current policy, consent, binding and persisted approval using the fenced DB handle.
 * The publisher must also prove an eligible non-initiating Meta reply; template and Baileys are not supported.
 */
export function createTeamDeliveryVerifier(
  readLive: (team: TeamSendProvenance, db: Database, now: number) => LiveTeamDelivery | undefined,
): TeamDeliveryVerifier {
  return (intent, db, now) => {
    if (!isTeamTextInput(intent) || intent.expiresAt <= now) return false;
    const live = readLive(intent.team, db, now);
    return live !== undefined && eligibleReply(live.reply, intent.team.transportAccountId, now)
      && (live.decision === 'eligible' || live.decision === 'approval_required')
      && isEpochMillis(live.expiresAt) && live.expiresAt > now
      && live.policyRevision === intent.policyRevision && isTeamSendProvenance(live.team)
      && JSON.stringify(provenanceValues(live.team)) === JSON.stringify(provenanceValues(intent.team))
      && JSON.stringify(bindingValues(live.binding)) === JSON.stringify(bindingValues(intent.recipientBinding))
      && live.approvedDigest === teamApprovalDigest(intent);
  };
}
