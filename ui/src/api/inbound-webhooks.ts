import { ApiError } from './client';

export type WebhookSourceType = 'generic' | 'salla' | 'zid' | 'shopify' | 'woocommerce';
export type NormalizedEventType = 'order.created' | 'order.updated' | 'order.shipped' | 'cart.abandoned' | 'custom';
export type WebhookQueueStatus = 'pending' | 'processing' | 'sent' | 'cancelled' | 'failed';
export type WebhookRenderMode = 'template' | 'ai_draft';

export interface WebhookEventRule {
  enabled: boolean;
  delaySeconds: number;
  mode: WebhookRenderMode;
  templateAr: string;
  templateEn: string;
  codTemplateAr?: string;
  codTemplateEn?: string;
  aiPrompt?: string;
  codConfirmEnabled?: boolean;
}

export type WebhookEventRulesMap = Partial<Record<NormalizedEventType, WebhookEventRule>>;

export interface SafeWebhookEndpointSummary {
  id: string;
  name: string;
  sourceType: WebhookSourceType;
  maskedSecretToken: string;
  tokenSuffix: string;
  hasHmacSecret: boolean;
  maskedHmacSecret?: string;
  eventRules: WebhookEventRulesMap;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface WebhookQueueStats {
  pending: number;
  processing: number;
  sent: number;
  cancelled: number;
  failed: number;
  total: number;
}

export interface WebhookSourcePreset {
  id: WebhookSourceType;
  nameAr: string;
  nameEn: string;
  descriptionAr: string;
  descriptionEn: string;
  signatureHeader: string;
  samplePayload: Record<string, unknown>;
}

export interface OutboundEventJob {
  id: string;
  endpointId: string;
  idempotencyKey: string;
  phoneE164: string;
  eventType: NormalizedEventType;
  normalizedPayload: {
    referenceNumber?: string;
    customerName?: string;
    totalAmount?: number | string;
    currency?: string;
    isCashOnDelivery?: boolean;
  };
  renderedMessage: string | null;
  scheduledAt: number;
  status: WebhookQueueStatus;
  attempts: number;
  lastError: string | null;
  createdAt: number;
  sentAt: number | null;
}

export interface WebhookEndpointsResponse {
  endpoints: SafeWebhookEndpointSummary[];
  stats: WebhookQueueStats;
  presets: WebhookSourcePreset[];
}

export interface CreatedWebhookResponse {
  endpoint: SafeWebhookEndpointSummary;
  secretToken: string;
  webhookPath: string;
}

export interface SimulateWebhookResponse {
  simulated: boolean;
  duplicate?: boolean;
  jobId?: string;
  status?: string;
  scheduledAt?: number;
  cancelledAbandonedCount?: number;
  renderedPreview?: string | null;
}

const SOURCE_TYPES: readonly WebhookSourceType[] = ['generic', 'salla', 'zid', 'shopify', 'woocommerce'];
const EVENT_TYPES: readonly NormalizedEventType[] = ['order.created', 'order.updated', 'order.shipped', 'cart.abandoned', 'custom'];
const QUEUE_STATUSES: readonly WebhookQueueStatus[] = ['pending', 'processing', 'sent', 'cancelled', 'failed'];

function isRec(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function asStr(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function asNum(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function parseSource(value: unknown): WebhookSourceType {
  for (const item of SOURCE_TYPES) { if (item === value) return item; }
  return 'generic';
}

function parseEvent(value: unknown): NormalizedEventType {
  for (const item of EVENT_TYPES) { if (item === value) return item; }
  return 'custom';
}

function parseStatus(value: unknown): WebhookQueueStatus {
  for (const item of QUEUE_STATUSES) { if (item === value) return item; }
  return 'failed';
}

function parseStats(value: unknown): WebhookQueueStats {
  if (!isRec(value)) return { pending: 0, processing: 0, sent: 0, cancelled: 0, failed: 0, total: 0 };
  return {
    pending: asNum(value.pending),
    processing: asNum(value.processing),
    sent: asNum(value.sent),
    cancelled: asNum(value.cancelled),
    failed: asNum(value.failed),
    total: asNum(value.total),
  };
}

function parseRules(value: unknown): WebhookEventRulesMap {
  if (!isRec(value)) return {};
  const out: WebhookEventRulesMap = {};
  for (const [k, v] of Object.entries(value)) {
    if (!isRec(v) || !EVENT_TYPES.some((t) => t === k)) continue;
    const key = parseEvent(k);
    const rule: WebhookEventRule = {
      enabled: v.enabled !== false,
      delaySeconds: asNum(v.delaySeconds),
      mode: v.mode === 'ai_draft' ? 'ai_draft' : 'template',
      templateAr: asStr(v.templateAr),
      templateEn: asStr(v.templateEn),
    };
    if (typeof v.codTemplateAr === 'string') rule.codTemplateAr = v.codTemplateAr;
    if (typeof v.codTemplateEn === 'string') rule.codTemplateEn = v.codTemplateEn;
    if (typeof v.aiPrompt === 'string') rule.aiPrompt = v.aiPrompt;
    if (typeof v.codConfirmEnabled === 'boolean') rule.codConfirmEnabled = v.codConfirmEnabled;
    out[key] = rule;
  }
  return out;
}

function parseEndpoint(value: unknown): SafeWebhookEndpointSummary {
  const r = isRec(value) ? value : {};
  const out: SafeWebhookEndpointSummary = {
    id: asStr(r.id),
    name: asStr(r.name),
    sourceType: parseSource(r.sourceType),
    maskedSecretToken: asStr(r.maskedSecretToken, '••••••••'),
    tokenSuffix: asStr(r.tokenSuffix),
    hasHmacSecret: r.hasHmacSecret === true,
    eventRules: parseRules(r.eventRules),
    enabled: r.enabled !== false,
    createdAt: asNum(r.createdAt),
    updatedAt: asNum(r.updatedAt),
  };
  if (typeof r.maskedHmacSecret === 'string') out.maskedHmacSecret = r.maskedHmacSecret;
  return out;
}

function parsePreset(value: unknown): WebhookSourcePreset | null {
  if (!isRec(value)) return null;
  return {
    id: parseSource(value.id),
    nameAr: asStr(value.nameAr),
    nameEn: asStr(value.nameEn),
    descriptionAr: asStr(value.descriptionAr),
    descriptionEn: asStr(value.descriptionEn),
    signatureHeader: asStr(value.signatureHeader),
    samplePayload: isRec(value.samplePayload) ? value.samplePayload : {},
  };
}

function parseJob(value: unknown): OutboundEventJob | null {
  if (!isRec(value)) return null;
  const payload = isRec(value.normalizedPayload) ? value.normalizedPayload : {};
  return {
    id: asStr(value.id),
    endpointId: asStr(value.endpointId),
    idempotencyKey: asStr(value.idempotencyKey),
    phoneE164: asStr(value.phoneE164),
    eventType: parseEvent(value.eventType),
    normalizedPayload: {
      referenceNumber: typeof payload.referenceNumber === 'string' ? payload.referenceNumber : undefined,
      customerName: typeof payload.customerName === 'string' ? payload.customerName : undefined,
      totalAmount: typeof payload.totalAmount === 'number' || typeof payload.totalAmount === 'string' ? payload.totalAmount : undefined,
      currency: typeof payload.currency === 'string' ? payload.currency : undefined,
      isCashOnDelivery: typeof payload.isCashOnDelivery === 'boolean' ? payload.isCashOnDelivery : undefined,
    },
    renderedMessage: typeof value.renderedMessage === 'string' ? value.renderedMessage : null,
    scheduledAt: asNum(value.scheduledAt),
    status: parseStatus(value.status),
    attempts: asNum(value.attempts),
    lastError: typeof value.lastError === 'string' ? value.lastError : null,
    createdAt: asNum(value.createdAt),
    sentAt: typeof value.sentAt === 'number' ? value.sentAt : null,
  };
}

async function requestJson(url: string, init?: RequestInit): Promise<Record<string, unknown>> {
  const res = await fetch(url, { credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, ...init });
  const text = await res.text();
  let parsed: unknown = null;
  if (text) {
    try { parsed = JSON.parse(text); } catch { throw new ApiError('Invalid JSON response', res.status); }
  }
  if (!res.ok) {
    const errRecord = isRec(parsed) ? parsed : {};
    const msg = typeof errRecord.error === 'string' ? errRecord.error : `HTTP ${res.status}`;
    const code = typeof errRecord.code === 'string' ? errRecord.code : undefined;
    throw new ApiError(msg, res.status, code);
  }
  if (!isRec(parsed)) throw new ApiError('Unexpected response shape');
  return parsed;
}

export const inboundWebhooksApi = {
  async list(signal?: AbortSignal): Promise<WebhookEndpointsResponse> {
    const data = await requestJson('/api/webhooks/endpoints', { signal });
    const endpoints = Array.isArray(data.endpoints) ? data.endpoints.map(parseEndpoint) : [];
    const presets = Array.isArray(data.presets) ? data.presets.map(parsePreset).filter((p): p is WebhookSourcePreset => p !== null) : [];
    return { endpoints, stats: parseStats(data.stats), presets };
  },
  async create(input: { name: string; sourceType: WebhookSourceType; hmacSecret?: string; eventRules?: WebhookEventRulesMap }): Promise<CreatedWebhookResponse> {
    const data = await requestJson('/api/webhooks/endpoints', { method: 'POST', body: JSON.stringify(input) });
    return { endpoint: parseEndpoint(data.endpoint), secretToken: asStr(data.secretToken), webhookPath: asStr(data.webhookPath) };
  },
  async update(id: string, patch: { name?: string; enabled?: boolean; hmacSecret?: string | null; eventRules?: WebhookEventRulesMap }): Promise<{ endpoint: SafeWebhookEndpointSummary }> {
    const data = await requestJson(`/api/webhooks/endpoints/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(patch) });
    return { endpoint: parseEndpoint(data.endpoint) };
  },
  async rotateToken(id: string): Promise<CreatedWebhookResponse> {
    const data = await requestJson(`/api/webhooks/endpoints/${encodeURIComponent(id)}/rotate-token`, { method: 'POST' });
    return { endpoint: parseEndpoint(data.endpoint), secretToken: asStr(data.secretToken), webhookPath: asStr(data.webhookPath) };
  },
  async simulate(id: string, input: { phone: string; eventType: NormalizedEventType; isCashOnDelivery: boolean }): Promise<SimulateWebhookResponse> {
    const data = await requestJson(`/api/webhooks/endpoints/${encodeURIComponent(id)}/simulate`, { method: 'POST', body: JSON.stringify(input) });
    return {
      simulated: data.simulated === true,
      duplicate: data.duplicate === true,
      jobId: typeof data.jobId === 'string' ? data.jobId : undefined,
      status: typeof data.status === 'string' ? data.status : undefined,
      scheduledAt: typeof data.scheduledAt === 'number' ? data.scheduledAt : undefined,
      cancelledAbandonedCount: typeof data.cancelledAbandonedCount === 'number' ? data.cancelledAbandonedCount : undefined,
      renderedPreview: typeof data.renderedPreview === 'string' ? data.renderedPreview : null,
    };
  },
  async listQueue(limit = 50, signal?: AbortSignal): Promise<{ jobs: OutboundEventJob[]; stats: WebhookQueueStats }> {
    const data = await requestJson(`/api/webhooks/endpoints/queue?limit=${limit}`, { signal });
    const jobs = Array.isArray(data.jobs) ? data.jobs.map(parseJob).filter((j): j is OutboundEventJob => j !== null) : [];
    return { jobs, stats: parseStats(data.stats) };
  },
  async retryJob(jobId: string): Promise<{ ok: boolean }> {
    const data = await requestJson(`/api/webhooks/endpoints/queue/${encodeURIComponent(jobId)}/retry`, { method: 'POST' });
    return { ok: data.ok === true };
  },
  async cancelJob(jobId: string): Promise<{ ok: boolean }> {
    const data = await requestJson(`/api/webhooks/endpoints/queue/${encodeURIComponent(jobId)}/cancel`, { method: 'POST' });
    return { ok: data.ok === true };
  },
  async remove(id: string): Promise<{ ok: boolean }> {
    const data = await requestJson(`/api/webhooks/endpoints/${encodeURIComponent(id)}`, { method: 'DELETE' });
    return { ok: data.ok === true };
  },
};
