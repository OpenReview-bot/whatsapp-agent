import { normalizePhoneToChatId } from '../crm/phone';
import type { AttributionStore } from './store';

/**
 * #463: Meta Lead Ads intake. A lead form submission arrives as a `leadgen`
 * webhook change carrying ids only; the answers live behind a Graph fetch
 * with the page access token. The intake is deliberately narrow:
 *
 * - Dedupe first: the leadgen id is recorded before any fetch, so Meta's
 *   redeliveries cannot intake one lead twice, and a fetch failure leaves a
 *   retryable row instead of a lost lead.
 * - Staff isolation (FL-066): a roster number never becomes a CRM lead.
 * - Consent (FL-088): the evidence is Meta's own form submission, named by
 *   leadgen id — never a client assertion. The intake callback records it.
 * - Attribution: the lead becomes a page-origin touch whose click id is the
 *   leadgen id (kind `leadgen`), so campaign reporting and the Lead-event
 *   path work without inventing a WhatsApp click that never happened.
 * - No lead field values reach logs (FL-087): results carry counts only.
 */
export interface LeadgenChange {
  leadgenId: string;
  pageId?: string;
  formId?: string;
  adId?: string;
  adgroupId?: string;
  createdTime?: number;
}

const MAX_CHANGES = 25;
const META_ID = /^\d{1,30}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function metaId(value: unknown): string | undefined {
  return typeof value === 'string' && META_ID.test(value) ? value : undefined;
}

/** Extracts the leadgen changes from a Meta webhook body; everything else is ignored. */
export function parseLeadgenChanges(body: unknown): LeadgenChange[] {
  if (!isRecord(body) || !Array.isArray(body.entry)) return [];
  const changes: LeadgenChange[] = [];
  for (const entry of body.entry) {
    if (!isRecord(entry) || !Array.isArray(entry.changes)) continue;
    for (const change of entry.changes) {
      if (changes.length >= MAX_CHANGES) return changes;
      if (!isRecord(change) || change.field !== 'leadgen' || !isRecord(change.value)) continue;
      const leadgenId = metaId(change.value.leadgen_id);
      if (!leadgenId) continue;
      const createdTime = change.value.created_time;
      changes.push({
        leadgenId,
        ...(metaId(change.value.page_id) ? { pageId: metaId(change.value.page_id) } : {}),
        ...(metaId(change.value.form_id) ? { formId: metaId(change.value.form_id) } : {}),
        ...(metaId(change.value.ad_id) ? { adId: metaId(change.value.ad_id) } : {}),
        ...(metaId(change.value.adgroup_id) ? { adgroupId: metaId(change.value.adgroup_id) } : {}),
        ...(typeof createdTime === 'number' && Number.isSafeInteger(createdTime) && createdTime > 0
          ? { createdTime } : {}),
      });
    }
  }
  return changes;
}

export interface LeadFieldData {
  name?: string;
  email?: string;
  phone?: string;
  /** Every bounded field the form carried, keyed by Meta's field name. */
  fields: Record<string, string>;
}

const MAX_FIELDS = 32;
const MAX_FIELD_LENGTH = 512;

function boundedFieldValue(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  let cleaned = '';
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code > 31 && code !== 127) cleaned += char;
  }
  cleaned = cleaned.trim();
  return cleaned && cleaned.length <= MAX_FIELD_LENGTH ? cleaned : undefined;
}

/** Parses a Graph lead response's field_data into bounded contact fields. */
export function parseLeadFieldData(payload: unknown): LeadFieldData | undefined {
  if (!isRecord(payload) || !Array.isArray(payload.field_data)) return undefined;
  const fields: Record<string, string> = {};
  for (const item of payload.field_data) {
    if (Object.keys(fields).length >= MAX_FIELDS) break;
    if (!isRecord(item) || typeof item.name !== 'string' || !Array.isArray(item.values)) continue;
    const value = boundedFieldValue(item.values[0]);
    if (value) fields[item.name] = value;
  }
  if (!Object.keys(fields).length) return undefined;
  const pick = (...names: string[]): string | undefined => {
    for (const name of names) if (fields[name]) return fields[name];
    return undefined;
  };
  return {
    ...(pick('full_name', 'name') ? { name: pick('full_name', 'name') } : {}),
    ...(pick('email') ? { email: pick('email') } : {}),
    ...(pick('phone_number', 'phone') ? { phone: pick('phone_number', 'phone') } : {}),
    fields,
  };
}

export interface LeadIntake {
  chatId: string;
  name?: string;
  phone: string;
  email?: string;
  leadgenId: string;
  adId?: string;
  formId?: string;
  fields: Record<string, string>;
  /** The consent evidence: Meta's form submission, named by leadgen id. */
  consent: { source: 'meta_lead_ads'; evidence: string };
}

export interface LeadAdsDeps {
  store: AttributionStore;
  brandId: string;
  /** Fetches one lead's answers from Graph; throws on transport failure. */
  fetchLead: (leadgenId: string) => Promise<unknown>;
  /** Creates or updates the CRM lead. Called once per intaken lead. */
  intakeLead: (lead: LeadIntake) => void;
  /** FL-066: roster/staff chats never become CRM leads. */
  isStaffChatId?: (chatId: string) => boolean;
  now?: () => number;
}

export interface LeadAdsResult {
  received: number;
  intaken: number;
  duplicates: number;
  refused: number;
  failed: number;
}

/**
 * Processes one verified Lead Ads webhook body. Every change ends in exactly
 * one counted outcome; a fetch failure is retryable by redelivery, every
 * other outcome is terminal for that leadgen id.
 */
export async function processLeadAdsWebhook(deps: LeadAdsDeps, body: unknown): Promise<LeadAdsResult> {
  const now = deps.now?.() ?? Date.now();
  const result: LeadAdsResult = { received: 0, intaken: 0, duplicates: 0, refused: 0, failed: 0 };
  for (const change of parseLeadgenChanges(body)) {
    result.received += 1;
    const recorded = deps.store.recordLeadAd({
      leadgenId: change.leadgenId, brandId: deps.brandId,
      ...(change.adId ? { adId: change.adId } : {}),
      ...(change.formId ? { formId: change.formId } : {}),
      now,
    });
    if (recorded.state === 'intaken' || recorded.state === 'refused') {
      result.duplicates += 1;
      continue;
    }
    let parsed: LeadFieldData | undefined;
    try {
      parsed = parseLeadFieldData(await deps.fetchLead(change.leadgenId));
    } catch {
      deps.store.markLeadAd(change.leadgenId, 'fetch_failed', undefined, now);
      result.failed += 1;
      continue;
    }
    const phone = parsed?.phone;
    const normalized = phone ? normalizePhoneToChatId(phone) : null;
    if (!parsed || !phone || !normalized) {
      deps.store.markLeadAd(change.leadgenId, 'refused', undefined, now);
      result.refused += 1;
      continue;
    }
    const chatId = normalized.chatId;
    if (deps.isStaffChatId?.(chatId)) {
      deps.store.markLeadAd(change.leadgenId, 'refused', chatId, now);
      result.refused += 1;
      continue;
    }
    deps.intakeLead({
      chatId,
      ...(parsed.name ? { name: parsed.name } : {}),
      phone,
      ...(parsed.email ? { email: parsed.email } : {}),
      leadgenId: change.leadgenId,
      ...(change.adId ? { adId: change.adId } : {}),
      ...(change.formId ? { formId: change.formId } : {}),
      fields: parsed.fields,
      consent: { source: 'meta_lead_ads', evidence: `leadgen:${change.leadgenId}` },
    });
    deps.store.recordTouch({
      brandId: deps.brandId,
      chatId,
      platform: 'meta',
      clickId: change.leadgenId,
      clickIdKind: 'leadgen',
      ...(change.adId ? { sourceId: change.adId } : {}),
      sourceType: 'ad',
      capturedAt: change.createdTime ? change.createdTime * 1000 : now,
    });
    deps.store.markLeadAd(change.leadgenId, 'intaken', chatId, now);
    result.intaken += 1;
  }
  return result;
}

/**
 * The Graph lead fetch: field_data for one leadgen id with the page access
 * token. The token rides the Authorization header, never the URL, and a
 * failure surfaces as a bare throw the caller counts — no body text escapes.
 */
export function createGraphLeadFetcher(config: {
  pageAccessToken: string;
  apiVersion?: string;
  fetchImpl?: (input: string, init: { method: string; headers: Record<string, string> }) => Promise<{
    ok: boolean;
    status: number;
    json: () => Promise<unknown>;
  }>;
}): (leadgenId: string) => Promise<unknown> {
  const apiVersion = config.apiVersion ?? 'v27.0';
  const doFetch = config.fetchImpl ?? (async (input: string, init: { method: string; headers: Record<string, string> }) => {
    const response = await fetch(input, init);
    return { ok: response.ok, status: response.status, json: () => response.json() };
  });
  return async (leadgenId: string) => {
    const url = `https://graph.facebook.com/${apiVersion}/${encodeURIComponent(leadgenId)}?fields=field_data,created_time,ad_id,form_id`;
    const response = await doFetch(url, {
      method: 'GET',
      headers: { authorization: `Bearer ${config.pageAccessToken}` },
    });
    if (!response.ok) throw new Error(`graph lead fetch ${response.status}`);
    return response.json();
  };
}
