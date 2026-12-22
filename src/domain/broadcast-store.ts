import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { scrubCredentials } from './credential-scrubber';
import type {
  BroadcastAudienceFilter,
  BroadcastCampaign,
  BroadcastHistoryEntry,
  BroadcastCampaignStats,
  BroadcastCampaignStatus,
  BroadcastCampaignSummary,
  BroadcastFollowUpConfig,
  BroadcastPacingConfig,
  BroadcastRecipient,
  BroadcastRecipientStatus,
  BroadcastRichContent,
  EligibleContact,
} from './broadcast-types';
import { isRecord, isStringArray, readChoice, readSqliteRow, readSqliteText, readSqliteNumber, readNullableSqliteNumber, readNullableSqliteText } from './sqlite-values';
import {
  assertNoSensitiveTemplateValues,
  isTemplateVariableBinding,
  isTemplateVariableValues,
  validateTemplateVariableCount,
} from './template-variables';
import { describeErrorDetail, logEvent } from '../observability/safe-log';
import { runMigrations } from '../persistence/sqlite/migrations';
import { canonicalizeParticipantJid } from '../crm/phone';

function decodeJson<T>(raw: string, guard: (value: unknown) => value is T, field: string): T {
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

const CONFIRMED_DELIVERY_STATUSES: ReadonlySet<BroadcastRecipientStatus> = new Set([
  'sent',
  'delivered',
  'read',
  'replied',
  'followed_up',
]);

const TRANSPORTS = ['auto', 'baileys', 'meta-cloud'] as const;
const APPROVAL_MODES = ['preview_approve', 'autonomous'] as const;
const CREATORS = ['owner', 'agent'] as const;

type CampaignInsert = Omit<BroadcastCampaign, 'id' | 'createdAt' | 'updatedAt'> & { id?: string };
type RecipientInsert = {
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
function assertValidCampaignInput(input: CampaignInsert): void {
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

function assertValidRecipientInputs(recipients: RecipientInsert[]): void {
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

interface AudienceRow {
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

function readAudienceRow(value: unknown): AudienceRow {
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

const CAMPAIGN_STATUSES = ['draft', 'approved', 'running', 'paused', 'completed', 'cancelled'] as const;
const RECIPIENT_STATUSES = [
  'draft', 'approved', 'queued', 'sent', 'delivered', 'read', 'replied', 'followed_up', 'skipped', 'failed', 'opted_out',
] as const;

interface CampaignRow {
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

function readCampaignRow(value: unknown): CampaignRow {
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

interface RecipientRow {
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

function readRecipientRow(value: unknown): RecipientRow {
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

function resolveBroadcastName(label: string, history: BroadcastHistoryEntry[]): { name: string; nameSource: NonNullable<EligibleContact['nameSource']> } {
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

/** #719: the outbound gate's per-account view of campaign reply rates (Meta keys read Meta sends). */
export function campaignReplyRatesFor(store: BroadcastStore) {
  return (accountKey: string, since: number, now: number): CampaignReplyRate[] =>
    store.campaignReplyRates(accountKey.startsWith('meta:') ? 'meta-cloud' : 'baileys', since, now);
}

export interface CampaignReplyRate {
  campaignId: string;
  name: string;
  initiatedChats: number;
  repliedChats: number;
}

export class BroadcastStore {
  constructor(private readonly db: Database, private readonly brandId = 'default') {
    runMigrations(this.db, 'memory.broadcasts', [{ version: 1, name: 'baseline', up: () => this.init() }]);
  }

  private init(): void {
    this.db.run(`
      CREATE TABLE IF NOT EXISTS broadcast_campaigns (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        goal TEXT NOT NULL,
        transport TEXT NOT NULL,
        approval_mode TEXT NOT NULL,
        status TEXT NOT NULL,
        audience_filter_json TEXT NOT NULL,
        rich_content_json TEXT NOT NULL,
        follow_up_json TEXT NOT NULL,
        pacing_json TEXT NOT NULL,
        created_by TEXT NOT NULL DEFAULT 'owner',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        started_at INTEGER,
        completed_at INTEGER
      );
    `);
    this.db.run(`CREATE INDEX IF NOT EXISTS idx_broadcast_campaigns_status ON broadcast_campaigns(status, created_at DESC);`);

    this.db.run(`
      CREATE TABLE IF NOT EXISTS broadcast_recipients (
        id TEXT PRIMARY KEY,
        campaign_id TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        contact_name TEXT NOT NULL,
        phone_number TEXT,
        transport_used TEXT,
        personalized_text TEXT NOT NULL,
        rich_content_json TEXT NOT NULL,
        status TEXT NOT NULL,
        provider_message_id TEXT,
        sent_at INTEGER,
        delivered_at INTEGER,
        read_at INTEGER,
        replied_at INTEGER,
        follow_up_count INTEGER NOT NULL DEFAULT 0,
        next_follow_up_at INTEGER,
        error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(campaign_id, chat_id)
      );
    `);
    this.db.run(`CREATE INDEX IF NOT EXISTS idx_broadcast_recipients_campaign ON broadcast_recipients(campaign_id, status);`);
    this.db.run(`CREATE INDEX IF NOT EXISTS idx_broadcast_recipients_provider ON broadcast_recipients(provider_message_id);`);
    this.db.run(`CREATE INDEX IF NOT EXISTS idx_broadcast_recipients_followup ON broadcast_recipients(next_follow_up_at);`);

    this.db.run(`
      CREATE TABLE IF NOT EXISTS broadcast_opt_outs (
        chat_id TEXT PRIMARY KEY,
        reason TEXT,
        opted_out_at INTEGER NOT NULL
      );
    `);
  }

  private mapCampaign(value: unknown): BroadcastCampaign {
    const row = readCampaignRow(value);
    return {
      id: row.id,
      name: row.name,
      goal: row.goal,
      transport: readChoice(row.transport, ['auto', 'baileys', 'meta-cloud'], 'broadcast transport'),
      approvalMode: readChoice(row.approval_mode, ['preview_approve', 'autonomous'], 'broadcast approval mode'),
      status: readChoice(row.status, CAMPAIGN_STATUSES, 'broadcast campaign status'),
      audienceFilter: decodeJson(row.audience_filter_json, isAudienceFilter, 'audience filter'),
      richContent: decodeJson(row.rich_content_json, isRichContent, 'rich content'),
      followUp: decodeJson(row.follow_up_json, isFollowUp, 'follow-up'),
      pacing: decodeJson(row.pacing_json, isPacing, 'pacing'),
      createdBy: readChoice(row.created_by, ['owner', 'agent'], 'broadcast creator'),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      ...(row.started_at !== null ? { startedAt: row.started_at } : {}),
      ...(row.completed_at !== null ? { completedAt: row.completed_at } : {}),
    };
  }

  private mapRecipient(value: unknown): BroadcastRecipient {
    const row = readRecipientRow(value);
    return {
      id: row.id,
      campaignId: row.campaign_id,
      chatId: row.chat_id,
      contactName: row.contact_name,
      ...(row.phone_number ? { phoneNumber: row.phone_number } : {}),
      ...(row.transport_used !== null
        ? { transportUsed: readChoice(row.transport_used, ['baileys', 'meta-cloud'], 'broadcast recipient transport') }
        : {}),
      personalizedText: row.personalized_text,
      richContent: decodeJson(row.rich_content_json, isRichContent, 'rich content'),
      status: readChoice(row.status, RECIPIENT_STATUSES, 'broadcast recipient status'),
      ...(row.provider_message_id ? { providerMessageId: row.provider_message_id } : {}),
      ...(row.sent_at !== null ? { sentAt: row.sent_at } : {}),
      ...(row.delivered_at !== null ? { deliveredAt: row.delivered_at } : {}),
      ...(row.read_at !== null ? { readAt: row.read_at } : {}),
      ...(row.replied_at !== null ? { repliedAt: row.replied_at } : {}),
      followUpCount: row.follow_up_count,
      ...(row.next_follow_up_at !== null ? { nextFollowUpAt: row.next_follow_up_at } : {}),
      ...(row.error ? { error: row.error } : {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  /**
   * Finds contacts who have an established previous connection with the business
   * (non-group chats with at least one prior message or recorded interaction).
   */
  getConversationContext(chatId: string): BroadcastHistoryEntry[] {
    return this.db.query<unknown, [string]>(`
      SELECT CASE WHEN type = 'audio' THEN transcription ELSE text END AS text, is_from_me FROM messages
      WHERE chat_id = ? AND (type = 'text' OR (type = 'audio' AND transcription IS NOT NULL))
      ORDER BY timestamp DESC, id DESC LIMIT 24
    `).all(chatId).toReversed().map(value => {
      const row = readSqliteRow(value);
      return {role: readSqliteNumber(row, 'is_from_me') ? 'business' : 'customer', text: scrubCredentials(readNullableSqliteText(row, 'text') ?? '').slice(0, 600)};
    });
  }

  findEligibleAudience(filter: BroadcastAudienceFilter = {}, now = Date.now()): EligibleContact[] {
    const minMessages = Math.max(1, filter.minMessages ?? 1);
    const limit = Math.min(Math.max(1, Math.trunc(filter.limit ?? (filter.chatIds ? 500 : 100))), 500);

    if (filter.chatIds?.length === 0) return [];
    const selected = filter.chatIds?.length ? JSON.stringify(filter.chatIds.map((id) => canonicalizeParticipantJid(id))) : null;
    const stages = filter.stages?.length ? JSON.stringify(filter.stages.map((s) => s.toLowerCase())) : null;
    const queryTerms = filter.query?.trim()
      ? filter.query.toLowerCase().split(/\s+/).filter((t) => t.length >= 2)
      : [];

    // Every predicate SQLite can evaluate runs BEFORE any LIMIT. Only the
    // context-dependent text match (memories, facts, history, inferred name)
    // runs in JavaScript, over stable keyset batches ordered by recency, so
    // eligible contacts beyond the newest 500 are still found. The result cap,
    // opt-out exclusion and previous-inbound requirement are unchanged.
    const conditions: string[] = [
      'c.is_group = 0',
      "c.id NOT LIKE '%@g.us' AND c.id NOT LIKE '%@broadcast'",
      // WhatsApp's own service account (welcome/security notices) is never a campaign recipient.
      "c.id NOT IN ('0@s.whatsapp.net', '0@c.us')",
      'EXISTS (SELECT 1 FROM messages m WHERE m.chat_id = c.id AND m.is_from_me = 0)',
      '(SELECT COUNT(*) FROM messages m WHERE m.chat_id = c.id) >= ?',
      'o.chat_id IS NULL',
    ];
    const params: (number | string)[] = [minMessages];
    if (selected) {
      conditions.push('c.id IN (SELECT value FROM json_each(?))');
      params.push(selected);
    }
    if (stages) {
      conditions.push("COALESCE(LOWER(d.stage), 'lead') IN (SELECT value FROM json_each(?))");
      params.push(stages);
    }
    if (filter.chatMode) {
      conditions.push('c.agent_mode = ?');
      params.push(filter.chatMode);
    }
    if (filter.skipActiveHours !== undefined) {
      conditions.push('(SELECT MAX(m.timestamp) FROM messages m WHERE m.chat_id = c.id) <= ?');
      params.push(now - filter.skipActiveHours * 3600000);
    }
    if (filter.activeWithinDays !== undefined) {
      conditions.push('(SELECT MAX(m.timestamp) FROM messages m WHERE m.chat_id = c.id) >= ?');
      params.push(now - filter.activeWithinDays * 86_400_000);
    }
    if (filter.inactiveAtLeastDays !== undefined) {
      conditions.push('(SELECT MAX(m.timestamp) FROM messages m WHERE m.chat_id = c.id) <= ?');
      params.push(now - filter.inactiveAtLeastDays * 86_400_000);
    }

    const batchSize = 500;
    const results: EligibleContact[] = [];
    let afterTs: number | null = null;
    let afterId = '';

    while (results.length < limit) {
      const keyset = afterTs !== null
        ? ' AND (COALESCE(c.last_timestamp, 0) < ? OR (COALESCE(c.last_timestamp, 0) = ? AND c.id < ?))'
        : '';
      const batchParams = afterTs !== null ? [...params, afterTs, afterTs, afterId] : params;
      // Without a text query the SQL predicates are complete, so a single
      // right-sized batch suffices; a text query scans batch by batch until
      // the cap is reached or candidates are exhausted.
      const batchLimit = queryTerms.length > 0 ? batchSize : Math.min(batchSize, limit - results.length);
      const rows = this.db.query<unknown, (number | string)[]>(`
        SELECT
          c.id AS chat_id,
          c.name AS name,
          c.phone_number AS phone_number,
          c.last_timestamp AS last_timestamp,
          c.agent_mode AS agent_mode,
          COALESCE(d.stage, 'lead') AS stage,
          COALESCE(d.facts_json, '[]') AS facts_json,
          d.preferred_tone AS preferred_tone,
          d.notes AS notes,
          (SELECT COUNT(*) FROM messages m WHERE m.chat_id = c.id) AS msg_count,
          (SELECT MAX(m.timestamp) FROM messages m WHERE m.chat_id = c.id) AS max_msg_ts,
          (SELECT MAX(m.timestamp) FROM messages m WHERE m.chat_id = c.id AND m.is_from_me = 0) AS last_inbound_ts
        FROM chats c
        LEFT JOIN contact_dossiers d ON d.chat_id = c.id
        LEFT JOIN broadcast_opt_outs o ON o.chat_id = c.id
        WHERE ${conditions.join(' AND ')}${keyset}
        ORDER BY COALESCE(c.last_timestamp, 0) DESC, c.id DESC
        LIMIT ?
      `).all(...batchParams, batchLimit);
      if (rows.length === 0) break;

      for (const value of rows) {
        const row = readAudienceRow(value);
        afterTs = row.last_timestamp ?? 0;
        afterId = row.chat_id;
        if (row.msg_count < minMessages || row.last_inbound_ts === null) continue;

        let facts: string[] = [];
        try {
          const parsedFacts: unknown = JSON.parse(row.facts_json);
          if (isStringArray(parsedFacts)) facts = parsedFacts;
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
        }

        // Text matching first checks the fields already in hand and only reads
        // memories/history for rows that still need them.
        let memories: string[] | null = null;
        let history: BroadcastHistoryEntry[] | null = null;
        if (queryTerms.length > 0) {
          const cheap = [row.name ?? '', row.phone_number ?? '', row.stage, row.notes ?? '', ...facts]
            .join(' ')
            .toLowerCase();
          let matched = queryTerms.some((term) => cheap.includes(term));
          if (!matched) {
            memories = this.db
              .query<unknown, [string, string]>('SELECT content FROM contact_memories WHERE jid = ? AND brand_id = ? ORDER BY created_at DESC LIMIT 10')
              .all(row.chat_id, this.brandId)
              .map(memoryRow => readSqliteText(readSqliteRow(memoryRow), 'content'));
            history = this.getConversationContext(row.chat_id);
            const rich = [...memories, ...history.map(entry => entry.text)].join(' ').toLowerCase();
            const inferredName = resolveBroadcastName(row.name, history).name.toLowerCase();
            matched = queryTerms.some((term) => rich.includes(term) || inferredName.includes(term));
          }
          if (!matched) continue;
        }
        memories ??= this.db
          .query<unknown, [string, string]>('SELECT content FROM contact_memories WHERE jid = ? AND brand_id = ? ORDER BY created_at DESC LIMIT 10')
          .all(row.chat_id, this.brandId)
          .map(memoryRow => readSqliteText(readSqliteRow(memoryRow), 'content'));
        history ??= this.getConversationContext(row.chat_id);

        const lastActivity = row.max_msg_ts ?? row.last_timestamp ?? undefined;
        const identity = resolveBroadcastName(row.name, history);
        results.push({
          chatId: row.chat_id,
          ...identity,
          nameConfidence: identity.nameSource === "inferred_from_chat" ? 0.85 : identity.nameSource === "contact" ? 0.65 : 0,
          lastSnippet: history.findLast(entry => entry.role === "customer")?.text.slice(0, 160),
          ...(row.phone_number ? { phoneNumber: row.phone_number } : {}),
          stage: row.stage,
          facts,
          ...(row.preferred_tone ? { preferredTone: row.preferred_tone } : {}),
          ...(row.notes ? { notes: row.notes } : {}),
          memories,
          messageCount: row.msg_count,
          ...(lastActivity !== undefined ? { lastMessageAtMs: lastActivity } : {}),
          lastInboundAtMs: row.last_inbound_ts,
        });

        if (results.length >= limit) break;
      }
      if (rows.length < batchLimit) break;
    }

    return results;
  }

  markOptOut(chatId: string, reason = 'user_requested', now = Date.now()): void {
    this.db.query(`
      INSERT INTO broadcast_opt_outs (chat_id, reason, opted_out_at)
      VALUES (?, ?, ?)
      ON CONFLICT(chat_id) DO UPDATE SET reason = excluded.reason, opted_out_at = excluded.opted_out_at
    `).run(chatId, reason, now);

    this.db.query(`
      UPDATE broadcast_recipients
      SET status = 'opted_out', next_follow_up_at = NULL, updated_at = ?
      WHERE chat_id = ? AND status IN ('draft', 'approved', 'queued', 'sent', 'delivered', 'read')
    `).run(now, chatId);
  }

  isOptedOut(chatId: string): boolean {
    const row = this.db.query('SELECT 1 FROM broadcast_opt_outs WHERE chat_id = ? LIMIT 1').get(chatId);
    return row !== null;
  }

  createCampaign(input: Omit<BroadcastCampaign, 'id' | 'createdAt' | 'updatedAt'> & { id?: string }): BroadcastCampaign {
    // Validate against the read-side schema BEFORE writing: an invalid record
    // must leave zero rows, not a persistent row the decoder later rejects.
    assertValidCampaignInput(input);
    const now = Date.now();
    const id = input.id ?? randomUUID();
    this.db.query(`
      INSERT INTO broadcast_campaigns (
        id, name, goal, transport, approval_mode, status,
        audience_filter_json, rich_content_json, follow_up_json, pacing_json,
        created_by, created_at, updated_at, started_at, completed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      input.name,
      input.goal,
      input.transport,
      input.approvalMode,
      input.status,
      JSON.stringify(input.audienceFilter),
      JSON.stringify(input.richContent),
      JSON.stringify(input.followUp),
      JSON.stringify(input.pacing),
      input.createdBy,
      now,
      now,
      input.startedAt ?? null,
      input.completedAt ?? null
    );
    const created = this.getCampaign(id);
    if (!created) throw new Error(`Failed to load created broadcast campaign ${id}`);
    return created;
  }

  getCampaign(campaignId: string): BroadcastCampaign | null {
    const row = this.db
      .query<unknown, [string]>('SELECT * FROM broadcast_campaigns WHERE id = ? LIMIT 1')
      .get(campaignId);
    return row ? this.mapCampaign(row) : null;
  }

  listCampaigns(limit = 50): BroadcastCampaignSummary[] {
    // Integer bounds at the store boundary: SQLite's bound LIMIT rejects
    // fractional or non-finite values outright, so normalize before querying.
    const bounded = Number.isFinite(limit) ? Math.min(Math.max(1, Math.trunc(limit)), 200) : 50;
    const campaigns: BroadcastCampaignSummary[] = [];
    let offset = 0;
    while (campaigns.length < bounded) {
      const rows = this.db
        .query<unknown, [number, number]>('SELECT * FROM broadcast_campaigns ORDER BY created_at DESC LIMIT ? OFFSET ?')
        .all(bounded, offset);
      if (rows.length === 0) break;
      offset += rows.length;
      for (const row of rows) {
        // A malformed pre-existing row must not break listing for every other
        // campaign. It is surfaced loudly here and via findMalformedCampaigns().
        try {
          const campaign = this.mapCampaign(row);
          campaigns.push(Object.assign(campaign, { stats: this.getCampaignStats(campaign.id) }));
          if (campaigns.length >= bounded) break;
        } catch (err) {
          let id = '(unreadable row)';
          try {
            id = readCampaignRow(row).id;
          } catch { /* keep placeholder */ }
          logEvent('warn', 'broadcast_campaign_skipped', { campaignId: id, error: describeErrorDetail(err) });
        }
      }
      if (rows.length < bounded) break;
    }
    return campaigns;
  }

  updateCampaignStatus(campaignId: string, status: BroadcastCampaignStatus, timestamps?: { startedAt?: number; completedAt?: number }): BroadcastCampaign | null {
    const now = Date.now();
    this.db.query(`
      UPDATE broadcast_campaigns
      SET status = ?,
          updated_at = ?,
          started_at = COALESCE(started_at, ?),
          completed_at = COALESCE(?, completed_at)
      WHERE id = ?
    `).run(status, now, timestamps?.startedAt ?? null, timestamps?.completedAt ?? null, campaignId);
    return this.getCampaign(campaignId);
  }

  /**
   * Atomic creation: the parent campaign and its recipients commit in a single
   * transaction, after full write-side validation. A failure anywhere leaves
   * neither campaign nor recipient rows.
   */
  createCampaignWithRecipients(
    input: Omit<BroadcastCampaign, 'id' | 'createdAt' | 'updatedAt'> & { id?: string },
    recipients: Array<{
      chatId: string;
      contactName: string;
      phoneNumber?: string;
      personalizedText: string;
      richContent: BroadcastRichContent;
      status: BroadcastRecipientStatus;
      error?: string;
    }>
  ): { campaign: BroadcastCampaign; recipients: BroadcastRecipient[] } {
    assertValidCampaignInput(input);
    assertValidRecipientInputs(recipients);
    const now = Date.now();
    const id = input.id ?? randomUUID();
    const insertCampaign = this.db.query(`
      INSERT INTO broadcast_campaigns (
        id, name, goal, transport, approval_mode, status,
        audience_filter_json, rich_content_json, follow_up_json, pacing_json,
        created_by, created_at, updated_at, started_at, completed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertRecipient = this.db.query(`
      INSERT OR IGNORE INTO broadcast_recipients (
        id, campaign_id, chat_id, contact_name, phone_number,
        personalized_text, rich_content_json, status, follow_up_count,
        error, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
    `);
    const tx = this.db.transaction(() => {
      insertCampaign.run(
        id,
        input.name,
        input.goal,
        input.transport,
        input.approvalMode,
        input.status,
        JSON.stringify(input.audienceFilter),
        JSON.stringify(input.richContent),
        JSON.stringify(input.followUp),
        JSON.stringify(input.pacing),
        input.createdBy,
        now,
        now,
        input.startedAt ?? null,
        input.completedAt ?? null
      );
      for (const r of recipients) {
        insertRecipient.run(
          randomUUID(),
          id,
          r.chatId,
          r.contactName,
          r.phoneNumber ?? null,
          r.personalizedText,
          JSON.stringify(r.richContent),
          r.status,
          r.error ?? null,
          now,
          now
        );
      }
      const loadedCampaign = this.getCampaign(id);
      if (!loadedCampaign) throw new Error(`Failed to load created broadcast campaign ${id}`);
      return { campaign: loadedCampaign, recipients: this.listRecipients(id) };
    });
    return tx();
  }

  /**
   * Explicit recovery surface for rows written before write-side validation
   * existed: returns every persisted campaign the decoder rejects, with the
   * reason. Rows are reported, never silently altered or deleted.
   */
  findMalformedCampaigns(): Array<{ id: string; error: string }> {
    const rows = this.db.query('SELECT * FROM broadcast_campaigns').all();
    const malformed: Array<{ id: string; error: string }> = [];
    for (const row of rows) {
      try {
        this.mapCampaign(row);
      } catch (err) {
        let id = '(unreadable row)';
        try {
          id = readCampaignRow(row).id;
        } catch { /* keep placeholder */ }
        malformed.push({ id, error: err instanceof Error ? err.message : String(err) });
      }
    }
    return malformed;
  }

  addRecipients(
    campaignId: string,
    recipients: Array<{
      chatId: string;
      contactName: string;
      phoneNumber?: string;
      personalizedText: string;
      richContent: BroadcastRichContent;
      status: BroadcastRecipientStatus;
    }>
  ): BroadcastRecipient[] {
    const now = Date.now();
    const insert = this.db.query(`
      INSERT OR IGNORE INTO broadcast_recipients (
        id, campaign_id, chat_id, contact_name, phone_number,
        personalized_text, rich_content_json, status, follow_up_count,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
    `);
    const tx = this.db.transaction(() => {
      for (const r of recipients) {
        insert.run(
          randomUUID(),
          campaignId,
          r.chatId,
          r.contactName,
          r.phoneNumber ?? null,
          r.personalizedText,
          JSON.stringify(r.richContent),
          r.status,
          now,
          now
        );
      }
    });
    tx();
    return this.listRecipients(campaignId);
  }

  listRecipients(campaignId: string): BroadcastRecipient[] {
    const rows = this.db
      .query<unknown, [string]>('SELECT * FROM broadcast_recipients WHERE campaign_id = ? ORDER BY created_at ASC')
      .all(campaignId);
    return rows.map((row) => this.mapRecipient(row));
  }

  getRecipient(recipientId: string): BroadcastRecipient | null {
    const row = this.db
      .query<unknown, [string]>('SELECT * FROM broadcast_recipients WHERE id = ? LIMIT 1')
      .get(recipientId);
    return row ? this.mapRecipient(row) : null;
  }

  updateRecipientDraft(recipientId: string, patch: { personalizedText?: string; status?: 'draft' | 'approved' | 'skipped' }): BroadcastRecipient | null {
    const now = Date.now();
    const current = this.getRecipient(recipientId);
    if (!current || !['draft', 'skipped', 'approved'].includes(current.status)) return null;
    const campaign = this.getCampaign(current.campaignId);
    if (!campaign || !['draft', 'paused'].includes(campaign.status)) return null;
    if (patch.personalizedText !== undefined && (!patch.personalizedText.trim() || patch.personalizedText.length > 4000 || /\{\{/.test(patch.personalizedText) || scrubCredentials(patch.personalizedText) !== patch.personalizedText)) return null;
    if (patch.status !== undefined && !['draft', 'approved', 'skipped'].includes(patch.status)) return null;
    this.db.query(`
      UPDATE broadcast_recipients
      SET personalized_text = ?, status = ?, updated_at = ?
      WHERE id = ?
    `).run(
      patch.personalizedText ?? current.personalizedText,
      patch.status ?? current.status,
      now,
      recipientId
    );
    return this.getRecipient(recipientId);
  }

  replaceDraft(recipient: BroadcastRecipient, text: string, name: string, content: BroadcastRichContent): BroadcastRecipient | null {
    if (!text.trim() || text.length > 4000 || /\{\{/.test(text) || scrubCredentials(text) !== text) return null;
    const updated = this.db.query(`
      UPDATE broadcast_recipients SET personalized_text=?,contact_name=?,rich_content_json=?,status='draft',updated_at=?
      WHERE id=? AND updated_at=? AND personalized_text=? AND contact_name=? AND status=?
        AND status IN ('draft','approved','skipped')
        AND EXISTS (SELECT 1 FROM broadcast_campaigns c WHERE c.id=broadcast_recipients.campaign_id AND c.status='draft')
    `).run(text,name,JSON.stringify(content),Date.now(),recipient.id,recipient.updatedAt,recipient.personalizedText,recipient.contactName,recipient.status);
    return updated.changes === 1 ? this.getRecipient(recipient.id) : null;
  }

  approveAllDraftRecipients(campaignId: string): void {
    this.db.query(`
      UPDATE broadcast_recipients
      SET status = 'approved', updated_at = ?
      WHERE campaign_id = ? AND status = 'draft'
    `).run(Date.now(), campaignId);
  }

  claimRecipient(recipientId: string): boolean {
    return this.db.query(`
      UPDATE broadcast_recipients SET status='queued', updated_at=?
      WHERE id=? AND status='approved'
        AND EXISTS (SELECT 1 FROM broadcast_campaigns c WHERE c.id=broadcast_recipients.campaign_id AND c.status IN ('approved','running'))
        AND NOT EXISTS (SELECT 1 FROM broadcast_opt_outs o WHERE o.chat_id=broadcast_recipients.chat_id)
    `).run(Date.now(), recipientId).changes === 1;
  }

  countNoInbound(): number {
    const row = this.db.query(`
      SELECT COUNT(*) AS count FROM chats c
      WHERE c.is_group=0 AND c.id NOT LIKE '%@broadcast' AND c.id NOT LIKE '%@g.us'
        AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.chat_id=c.id AND m.is_from_me=0)
    `).get();
    return readSqliteNumber(readSqliteRow(row), 'count');
  }

  getConversationSummaries(chatId: string): string[] {
    return this.db.query<unknown, [string]>(`
      SELECT summary FROM conversation_folds WHERE chat_id=? ORDER BY created_at DESC LIMIT 3
    `).all(chatId).map(row => scrubCredentials(readSqliteText(readSqliteRow(row), 'summary')).slice(0, 1000));
  }

  updateRecipientDelivery(
    recipientId: string,
    patch: {
      status: BroadcastRecipientStatus;
      transportUsed?: 'baileys' | 'meta-cloud';
      providerMessageId?: string;
      sentAt?: number;
      deliveredAt?: number;
      readAt?: number;
      repliedAt?: number;
      followUpCount?: number;
      nextFollowUpAt?: number | null;
      error?: string | null;
    }
  ): BroadcastRecipient | null {
    const current = this.getRecipient(recipientId);
    if (!current) return null;
    // Monotonic delivery state: once the transport confirmed acceptance (sent
    // or beyond), a later failure must not downgrade the recipient back to
    // failed. The error detail is still recorded for reconciliation.
    const status = patch.status === 'failed' && CONFIRMED_DELIVERY_STATUSES.has(current.status)
      ? current.status
      : patch.status;
    const now = Date.now();
    this.db.query(`
      UPDATE broadcast_recipients
      SET status = ?,
          transport_used = COALESCE(?, transport_used),
          provider_message_id = COALESCE(?, provider_message_id),
          sent_at = COALESCE(?, sent_at),
          delivered_at = COALESCE(?, delivered_at),
          read_at = COALESCE(?, read_at),
          replied_at = COALESCE(?, replied_at),
          follow_up_count = COALESCE(?, follow_up_count),
          next_follow_up_at = ?,
          error = ?,
          updated_at = ?
      WHERE id = ?
    `).run(
      status,
      patch.transportUsed ?? null,
      patch.providerMessageId ?? null,
      patch.sentAt ?? null,
      patch.deliveredAt ?? null,
      patch.readAt ?? null,
      patch.repliedAt ?? null,
      patch.followUpCount ?? null,
      patch.nextFollowUpAt === undefined ? (current.nextFollowUpAt ?? null) : patch.nextFollowUpAt,
      patch.error === undefined ? (current.error ?? null) : patch.error,
      now,
      recipientId
    );
    return this.getRecipient(recipientId);
  }

  findRecipientByProviderMessageId(providerMessageId: string): BroadcastRecipient | null {
    const row = this.db
      .query<unknown, [string]>('SELECT * FROM broadcast_recipients WHERE provider_message_id = ? LIMIT 1')
      .get(providerMessageId);
    return row ? this.mapRecipient(row) : null;
  }

  findActiveRecipientsForChat(chatId: string): BroadcastRecipient[] {
    const rows = this.db.query<unknown, [string]>(`
      SELECT * FROM broadcast_recipients
      WHERE chat_id = ? AND status IN ('sent', 'delivered', 'read', 'followed_up')
      ORDER BY sent_at DESC
    `).all(chatId);
    return rows.map((row) => this.mapRecipient(row));
  }

  findDueFollowUps(now = Date.now(), limit = 25): BroadcastRecipient[] {
    const rows = this.db.query<unknown, [number, number]>(`
      SELECT r.* FROM broadcast_recipients r
      INNER JOIN broadcast_campaigns c ON c.id = r.campaign_id
      WHERE r.next_follow_up_at IS NOT NULL
        AND r.next_follow_up_at <= ?
        AND r.replied_at IS NULL
        AND r.status IN ('delivered', 'read', 'followed_up')
        AND c.status IN ('running', 'completed')
      ORDER BY r.next_follow_up_at ASC
      LIMIT ?
    `).all(now, limit);
    return rows.map((row) => this.mapRecipient(row));
  }

  /**
   * #719: per-campaign reply rates over a window, for the outbound low-reply rule. A recipient
   * counts as started when its message went out on the given transport inside the window, and as
   * replied when the reply came after that send. Lowest rate first.
   */
  campaignReplyRates(transport: 'baileys' | 'meta-cloud', since: number, now: number, limit = 5): CampaignReplyRate[] {
    const rows = this.db.query<{ campaign_id: string; name: string; initiated: number; replied: number }, [number, number, string, number]>(`
      SELECT r.campaign_id AS campaign_id, c.name AS name,
        COUNT(DISTINCT r.chat_id) AS initiated,
        COUNT(DISTINCT CASE WHEN r.replied_at IS NOT NULL AND r.replied_at >= r.sent_at AND r.replied_at <= ?1 THEN r.chat_id END) AS replied
      FROM broadcast_recipients r JOIN broadcast_campaigns c ON c.id = r.campaign_id
      WHERE r.sent_at IS NOT NULL AND r.sent_at > ?2 AND r.sent_at <= ?1 AND r.transport_used = ?3
      GROUP BY r.campaign_id, c.name
      ORDER BY CAST(replied AS REAL) / initiated ASC, initiated DESC, r.campaign_id ASC
      LIMIT ?4
    `).all(now, since, transport, Math.max(1, Math.min(limit, 20)));
    return rows.map((row) => ({ campaignId: row.campaign_id, name: row.name, initiatedChats: row.initiated, repliedChats: row.replied }));
  }

  getCampaignStats(campaignId: string): BroadcastCampaignStats {
    const rows = this.db.query<unknown, [string]>(`
      SELECT status, COUNT(*) AS cnt
      FROM broadcast_recipients
      WHERE campaign_id = ?
      GROUP BY status
    `).all(campaignId);

    const stats: BroadcastCampaignStats = {
      total: 0,
      draft: 0,
      approved: 0,
      queued: 0,
      sent: 0,
      delivered: 0,
      read: 0,
      replied: 0,
      followedUp: 0,
      skipped: 0,
      failed: 0,
      optedOut: 0,
    };

    for (const value of rows) {
      const r = readSqliteRow(value);
      const count = readSqliteNumber(r, 'cnt');
      stats.total += count;
      switch (readChoice(r.status, RECIPIENT_STATUSES, 'broadcast recipient status')) {
        case 'draft': stats.draft = count; break;
        case 'approved': stats.approved = count; break;
        case 'queued': stats.queued = count; break;
        case 'sent': stats.sent = count; break;
        case 'delivered': stats.delivered = count; break;
        case 'read': stats.read = count; break;
        case 'replied': stats.replied = count; break;
        case 'followed_up': stats.followedUp = count; break;
        case 'skipped': stats.skipped = count; break;
        case 'failed': stats.failed = count; break;
        case 'opted_out': stats.optedOut = count; break;
      }
    }
    return stats;
  }
}
