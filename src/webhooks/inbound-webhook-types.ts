export type WebhookSourceType = 'generic' | 'salla' | 'zid' | 'shopify' | 'woocommerce';

export type NormalizedEventType =
  | 'order.created'
  | 'order.updated'
  | 'order.shipped'
  | 'cart.abandoned'
  | 'custom';

export type WebhookQueueStatus = 'pending' | 'processing' | 'sent' | 'cancelled' | 'failed';

export type WebhookRenderMode = 'template' | 'ai_draft';

export const WEBHOOK_SECRET_MASK = '••••••••';

export const WEBHOOK_SOURCE_TYPES: readonly WebhookSourceType[] = [
  'generic',
  'salla',
  'zid',
  'shopify',
  'woocommerce',
];

export const NORMALIZED_EVENT_TYPES: readonly NormalizedEventType[] = [
  'order.created',
  'order.updated',
  'order.shipped',
  'cart.abandoned',
  'custom',
];

export interface NormalizedCommerceEvent {
  eventType: NormalizedEventType;
  externalId: string;
  referenceNumber?: string;
  customerName?: string;
  customerPhone: string;
  currency?: string;
  totalAmount?: number | string;
  paymentMethod?: string;
  isCashOnDelivery?: boolean;
  itemsSummary?: string;
  checkoutOrTrackingUrl?: string;
  shippingAddress?: string;
  rawSummary?: Record<string, unknown>;
}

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

export interface WebhookEndpointRecord {
  id: string;
  name: string;
  sourceType: WebhookSourceType;
  secretToken: string;
  hmacSecretEnc: string | null;
  eventRules: WebhookEventRulesMap;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
}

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

export interface OutboundEventJob {
  id: string;
  endpointId: string;
  idempotencyKey: string;
  phoneE164: string;
  eventType: NormalizedEventType;
  normalizedPayload: NormalizedCommerceEvent;
  renderedMessage: string | null;
  scheduledAt: number;
  status: WebhookQueueStatus;
  attempts: number;
  lastError: string | null;
  createdAt: number;
  sentAt: number | null;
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

export function isWebhookSourceType(value: unknown): value is WebhookSourceType {
  return typeof value === 'string' && WEBHOOK_SOURCE_TYPES.some((item) => item === value);
}

export function isNormalizedEventType(value: unknown): value is NormalizedEventType {
  return typeof value === 'string' && NORMALIZED_EVENT_TYPES.some((item) => item === value);
}
