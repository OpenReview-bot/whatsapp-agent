import { scrubCredentials } from './credential-scrubber';
import type {
  BroadcastAudienceFilter,
  BroadcastCampaign,
  BroadcastHistoryEntry,
  BroadcastFollowUpConfig,
  BroadcastPacingConfig,
  BroadcastRecipientStatus,
  BroadcastRichContent,
  EligibleContact,
} from './broadcast-types';
import { isRecord, isStringArray, readSqliteRow, readSqliteText, readSqliteNumber, readNullableSqliteNumber, readNullableSqliteText } from './sqlite-values';
import {
  assertNoSensitiveTemplateValues,
  isTemplateVariableBinding,
  isTemplateVariableValues,
  validateTemplateVariableCount,
} from './template-variables';

/** #270: broadcast value guards, input checks and row readers, split out of broadcast-store.ts. */

export function decodeJson<T>(raw: string, guard: (value: unknown) => value is T, field: string): T {
  const value: unknown = JSON.parse(raw);
  if (!guard(value)) throw new Error(`Invalid broadcast ${field}`);
  return value;
}

export function isAudienceFilter(value: unknown): value is BroadcastAudienceFilter {
  return isRecord(value)
    && (value.chatMode === undefined || ["autopilot","copilot","human"].some(mode => mode === value.chatMode))
    && (value.query === undefined || typeof value.query === 'string')
    && (value.stages === undefined || isStringArray(value.stages))
    && (value.chatIds === undefined || isStringArray(value.chatIds))
    && (value.excludeOptedOut === undefined || typeof value.excludeOptedOut === 'boolean')
    && ['minMessages', 'activeWithinDays', 'inactiveAtLeastDays', 'skipActiveHours', 'limit'].every(key =>
      value[key] === undefined || (typeof value[key] === 'number' && Number.isFinite(value[key])));
}

export function isRichContent(value: unknown): value is BroadcastRichContent {
  return isRecord(value) && typeof value.messageGoal === 'string'
    && ['text', 'image', 'video', 'document', 'voice_note', 'template'].some(kind => kind === value.kind)
    && (value.compositionMode === undefined || value.compositionMode === 'conversation' || value.compositionMode === 'template')
    && (value.brief === undefined || (isRecord(value.brief) && typeof value.brief.cta === 'string' && typeof value.brief.tone === 'string' && typeof value.brief.constraints === 'string' && typeof value.brief.useBrandKnowledge === 'boolean'))
    && (value.personalization === undefined || (isRecord(value.personalization) && typeof value.personalization.nameSource === 'string' && typeof value.personalization.historyCount === 'number' && typeof value.personalization.brandSources === 'number' && (value.personalization.nameConfidence === undefined || typeof value.personalization.nameConfidence === 'number') && (value.personalization.lastSnippet === undefined || typeof value.personalization.lastSnippet === 'string')))
    && ['mediaUrl', 'mediaBase64', 'mimeType', 'fileName', 'templateName',
      'templateLanguage', 'templateHeaderMediaUrl', 'templateBody'].every(key => value[key] === undefined || typeof value[key] === 'string')
    && (value.templateVariables === undefined || (Array.isArray(value.templateVariables)
      && value.templateVariables.every(binding => isTemplateVariableBinding(binding))))
    && (value.templateHeaderVariable === undefined || isTemplateVariableBinding(value.templateHeaderVariable))
    && (value.templateVariableValues === undefined || isTemplateVariableValues(value.templateVariableValues))
    && (value.templateHeaderMediaType === undefined || ['image', 'video', 'document'].some(kind => kind === value.templateHeaderMediaType))
    && (value.templateButtons === undefined || (Array.isArray(value.templateButtons)
      && value.templateButtons.every(button => isRecord(button)
        && (button.type === 'url' || button.type === 'quick_reply')
        && typeof button.text === 'string'
        && (button.urlOrPayload === undefined || typeof button.urlOrPayload === 'string'))));
}

export function isFollowUp(value: unknown): value is BroadcastFollowUpConfig {
  return isRecord(value) && typeof value.enabled === 'boolean'
    && typeof value.delayMinutes === 'number' && Number.isFinite(value.delayMinutes)
    && typeof value.maxFollowUps === 'number' && Number.isFinite(value.maxFollowUps)
    && (value.triggerOn === 'read_no_reply' || value.triggerOn === 'delivered_no_reply')
    && typeof value.messagePrompt === 'string';
}

export function isPacing(value: unknown): value is BroadcastPacingConfig {
  return isRecord(value)
    && typeof value.minDelayMs === 'number' && Number.isFinite(value.minDelayMs) && value.minDelayMs >= 0 && value.minDelayMs <= 3600000
    && (value.maxWindowMinutes === undefined || (typeof value.maxWindowMinutes === 'number' && Number.isInteger(value.maxWindowMinutes) && value.maxWindowMinutes >= 1 && value.maxWindowMinutes <= 1440))
    && typeof value.maxDelayMs === 'number' && Number.isFinite(value.maxDelayMs) && value.maxDelayMs >= value.minDelayMs && value.maxDelayMs <= 3600000
    && (value.quietHours === undefined || (isRecord(value.quietHours)
      && typeof value.quietHours.from === 'number' && Number.isInteger(value.quietHours.from) && value.quietHours.from >= 0 && value.quietHours.from <= 23
      && typeof value.quietHours.to === 'number' && Number.isInteger(value.quietHours.to) && value.quietHours.to >= 0 && value.quietHours.to <= 23
      && typeof value.quietHours.timeZone === 'string'));
}

export const CONFIRMED_DELIVERY_STATUSES: ReadonlySet<BroadcastRecipientStatus> = new Set([
  'sent',
  'delivered',
  'read',
  'replied',
  'followed_up',
]);

export const TRANSPORTS = ['auto', 'baileys', 'meta-cloud'] as const;
export const APPROVAL_MODES = ['preview_approve', 'autonomous'] as const;
export const CREATORS = ['owner', 'agent'] as const;

export type CampaignInsert = Omit<BroadcastCampaign, 'id' | 'createdAt' | 'updatedAt'> & { id?: string };
export type RecipientInsert = {
  chatId: string;
  contactName: string;
  phoneNumber?: string;
  personalizedText: string;
  richContent: BroadcastRichContent;
  status: BroadcastRecipientStatus;
  /** #493: surfaced skip reason for recipients created already-skipped (e.g. not on WhatsApp). */
  error?: string;
};

/**
 * Write-side validation mirroring the read-side decoder (mapCampaign). Runs
 * BEFORE any persistence so an invalid record can never reach the tables.
 */
export function assertValidCampaignInput(input: CampaignInsert): void {
  if (typeof input.name !== 'string' || !input.name.trim()) throw new Error('Invalid broadcast campaign: name is required');
  if (typeof input.goal !== 'string' || !input.goal.trim()) throw new Error('Invalid broadcast campaign: goal is required');
  if (!(TRANSPORTS as readonly string[]).includes(input.transport)) throw new Error(`Invalid broadcast transport: ${input.transport}`);
  if (!(APPROVAL_MODES as readonly string[]).includes(input.approvalMode)) throw new Error(`Invalid broadcast approval mode: ${input.approvalMode}`);
  if (!(CAMPAIGN_STATUSES as readonly string[]).includes(input.status)) throw new Error(`Invalid broadcast campaign status: ${input.status}`);
  if (!(CREATORS as readonly string[]).includes(input.createdBy)) throw new Error(`Invalid broadcast creator: ${input.createdBy}`);
  if (!isAudienceFilter(input.audienceFilter)) throw new Error('Invalid broadcast audience filter');
  if (!isRichContent(input.richContent)) throw new Error('Invalid broadcast rich content');
  validateTemplateVariableCount(input.richContent.templateBody, input.richContent.templateVariables);
  assertNoSensitiveTemplateValues(input.richContent.templateVariableValues);
  if (!isFollowUp(input.followUp)) throw new Error('Invalid broadcast follow-up configuration');
  if (!isPacing(input.pacing)) throw new Error('Invalid broadcast pacing configuration');
}

export function assertValidRecipientInputs(recipients: RecipientInsert[]): void {
  for (const r of recipients) {
    if (!r || typeof r.chatId !== 'string' || !r.chatId) throw new Error('Invalid broadcast recipient: chatId is required');
    if (typeof r.contactName !== 'string') throw new Error('Invalid broadcast recipient: contactName is required');
    if (typeof r.personalizedText !== 'string') throw new Error('Invalid broadcast recipient: personalizedText is required');
    if (!(RECIPIENT_STATUSES as readonly string[]).includes(r.status)) throw new Error(`Invalid broadcast recipient status: ${r.status}`);
    if (r.error !== undefined && (typeof r.error !== 'string' || r.error.length > 500)) throw new Error('Invalid broadcast recipient error');
    if (!isRichContent(r.richContent)) throw new Error('Invalid broadcast recipient rich content');
    validateTemplateVariableCount(r.richContent.templateBody, r.richContent.templateVariables);
    assertNoSensitiveTemplateValues(r.richContent.templateVariableValues);
  }
}

export interface AudienceRow {
  chat_id: string;
  name: string;
  phone_number: string | null;
  last_timestamp: number | null;
  agent_mode: string;
  stage: string;
  facts_json: string;
  preferred_tone: string | null;
  notes: string | null;
  msg_count: number;
  max_msg_ts: number | null;
  last_inbound_ts: number | null;
}

export function readAudienceRow(value: unknown): AudienceRow {
  const row = readSqliteRow(value);
  return {
    chat_id: readSqliteText(row, 'chat_id'),
    name: readSqliteText(row, 'name'),
    phone_number: readNullableSqliteText(row, 'phone_number'),
    last_timestamp: readNullableSqliteNumber(row, 'last_timestamp'),
    agent_mode: readSqliteText(row, 'agent_mode'),
    stage: readSqliteText(row, 'stage'),
    facts_json: readSqliteText(row, 'facts_json'),
    preferred_tone: readNullableSqliteText(row, 'preferred_tone'),
    notes: readNullableSqliteText(row, 'notes'),
    msg_count: readSqliteNumber(row, 'msg_count'),
    max_msg_ts: readNullableSqliteNumber(row, 'max_msg_ts'),
    last_inbound_ts: readNullableSqliteNumber(row, 'last_inbound_ts'),
  };
}

export const CAMPAIGN_STATUSES = ['draft', 'approved', 'running', 'paused', 'completed', 'cancelled'] as const;
export const RECIPIENT_STATUSES = [
  'draft', 'approved', 'queued', 'sent', 'delivered', 'read', 'replied', 'followed_up', 'skipped', 'failed', 'opted_out',
] as const;

export interface CampaignRow {
  id: string;
  name: string;
  goal: string;
  transport: string;
  approval_mode: string;
  status: string;
  audience_filter_json: string;
  rich_content_json: string;
  follow_up_json: string;
  pacing_json: string;
  created_by: string;
  created_at: number;
  updated_at: number;
  started_at: number | null;
  completed_at: number | null;
}

export function readCampaignRow(value: unknown): CampaignRow {
  const row = readSqliteRow(value);
  return {
    id: readSqliteText(row, 'id'),
    name: readSqliteText(row, 'name'),
    goal: readSqliteText(row, 'goal'),
    transport: readSqliteText(row, 'transport'),
    approval_mode: readSqliteText(row, 'approval_mode'),
    status: readSqliteText(row, 'status'),
    audience_filter_json: readSqliteText(row, 'audience_filter_json'),
    rich_content_json: readSqliteText(row, 'rich_content_json'),
    follow_up_json: readSqliteText(row, 'follow_up_json'),
    pacing_json: readSqliteText(row, 'pacing_json'),
    created_by: readSqliteText(row, 'created_by'),
    created_at: readSqliteNumber(row, 'created_at'),
    updated_at: readSqliteNumber(row, 'updated_at'),
    started_at: readNullableSqliteNumber(row, 'started_at'),
    completed_at: readNullableSqliteNumber(row, 'completed_at'),
  };
}

export interface RecipientRow {
  id: string;
  campaign_id: string;
  chat_id: string;
  contact_name: string;
  phone_number: string | null;
  transport_used: string | null;
  personalized_text: string;
  rich_content_json: string;
  status: string;
  provider_message_id: string | null;
  sent_at: number | null;
  delivered_at: number | null;
  read_at: number | null;
  replied_at: number | null;
  follow_up_count: number;
  next_follow_up_at: number | null;
  error: string | null;
  created_at: number;
  updated_at: number;
}

export function readRecipientRow(value: unknown): RecipientRow {
  const row = readSqliteRow(value);
  return {
    id: readSqliteText(row, 'id'),
    campaign_id: readSqliteText(row, 'campaign_id'),
    chat_id: readSqliteText(row, 'chat_id'),
    contact_name: readSqliteText(row, 'contact_name'),
    phone_number: readNullableSqliteText(row, 'phone_number'),
    transport_used: readNullableSqliteText(row, 'transport_used'),
    personalized_text: readSqliteText(row, 'personalized_text'),
    rich_content_json: readSqliteText(row, 'rich_content_json'),
    status: readSqliteText(row, 'status'),
    provider_message_id: readNullableSqliteText(row, 'provider_message_id'),
    sent_at: readNullableSqliteNumber(row, 'sent_at'),
    delivered_at: readNullableSqliteNumber(row, 'delivered_at'),
    read_at: readNullableSqliteNumber(row, 'read_at'),
    replied_at: readNullableSqliteNumber(row, 'replied_at'),
    follow_up_count: readSqliteNumber(row, 'follow_up_count'),
    next_follow_up_at: readNullableSqliteNumber(row, 'next_follow_up_at'),
    error: readNullableSqliteText(row, 'error'),
    created_at: readSqliteNumber(row, 'created_at'),
    updated_at: readSqliteNumber(row, 'updated_at'),
  };
}

export function resolveBroadcastName(label: string, history: BroadcastHistoryEntry[]): { name: string; nameSource: NonNullable<EligibleContact['nameSource']> } {
  const names = new Set(history.filter(entry => entry.role === 'customer').flatMap(entry => {
    const match = /(?:^|[.!?\n]\s*)(?:my name is|اسمي|إسمي|معاك)\s+([\p{L}\p{M}]{2,40})(?=[\s.!?،,]|$)/iu.exec(entry.text);
    return match?.[1] ? [match[1]] : [];
  }));
  const candidate = names.values().next().value;
  if (names.size === 1 && candidate) return { name: candidate, nameSource: 'inferred_from_chat' };
  const clean = scrubCredentials(label).trim();
  if (names.size === 0 && /^[\p{L}\p{M}][\p{L}\p{M}\s.'’-]{0,79}$/u.test(clean) && !/^(?:unknown|contact|customer|عميل|غير معروف)$/i.test(clean)) return { name: clean, nameSource: 'contact' };
  return { name: 'Unknown', nameSource: 'unknown' };
}
