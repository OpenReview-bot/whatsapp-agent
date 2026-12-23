import type { ChatwootInboxRoute } from './chatwoot-types';

/** #270: chatwoot bridge record types and JSON helpers, split out of chatwoot-store.ts. */

export interface ChatwootMapping {
  chatId: string;
  contactId?: number;
  conversationId?: number;
  /** #504 final: the inbox this conversation lives in (routed at creation). */
  inboxId?: number;
  /** #504 final: Chatwoot snooze expiry (epoch ms) while the chat is snoozed. */
  snoozeUntil?: number;
  lastStatus?: string;
  /** #504 depth: last label set both sides agreed on (canonical), and who set it. */
  labels?: string[];
  labelsOrigin?: 'whatsapp' | 'chatwoot';
  /** #504 depth: last synced local assignee (null = unassigned), and who set it. */
  assigneeLocal?: string | null;
  assigneeOrigin?: 'whatsapp' | 'chatwoot';
  /** #504 depth: who produced lastStatus (loop prevention for inbound applies). */
  statusOrigin?: 'whatsapp' | 'chatwoot';
  createdAt: number;
  updatedAt: number;
}

/** #504 depth: one auditable sync decision. Detail never carries message content. */
export interface ChatwootSyncAudit {
  id: string;
  chatId: string;
  kind: 'labels' | 'assignment' | 'status' | 'media' | 'reaction' | 'template' | 'snooze' | 'route' | 'location' | 'contact' | 'live-location';
  origin: 'whatsapp' | 'chatwoot';
  detail: string;
  createdAt: number;
}

export interface ChatwootStagedMedia {
  id: string;
  chatId: string;
  waMessageId: string;
  kind: string;
  mimeType: string;
  fileName: string;
  bytes: Uint8Array;
  createdAt: number;
  expiresAt: number;
}

export interface ChatwootSyncCounts {
  labelsSynced: number;
  assignmentsSynced: number;
  statusSynced: number;
  mediaMirrored: number;
  mediaFailed: number;
  unmappedAssignments: number;
  /** #504 final counters. */
  reactionsMirrored: number;
  /** #504 remainder counters. */
  reactionRemovalsMirrored: number;
  locationsMirrored: number;
  /** #504 inbound-pin counters: customer pins mirrored / held for invalid coordinates. */
  inboundLocationsMirrored: number;
  inboundLocationsBlocked: number;
  /** #504 inbound-card counters: customer cards mirrored / held for invalid fields. */
  inboundContactCardsMirrored: number;
  inboundContactCardsBlocked: number;
  /**
   * #504 live-location counters: mirrored messages (starts, updates and
   * settlements), settlements inside that count, updates coalesced by
   * the rate bound, out-of-order updates dropped as stale, and shares
   * held for invalid coordinates.
   */
  liveUpdatesMirrored: number;
  liveLocationsEnded: number;
  liveUpdatesCoalesced: number;
  liveUpdatesStale: number;
  inboundLiveBlocked: number;
  templatesMirrored: number;
  snoozesExpired: number;
}

/** #504: mirror-side live-share state (ordering, rate bound, settlement). */
export interface ChatwootLiveSession {
  chatId: string;
  senderId: string;
  /** 'incoming' customer shares; 'outgoing' owner shares (senderId 'owner'). */
  direction: 'incoming' | 'outgoing';
  /** Group attribution for settlement messages the sweep enqueues. */
  senderName?: string;
  anchorWaMessageId: string;
  lastSequence: number;
  /** Position of the last mirrored message: the moved-enough baseline. */
  mirroredLatitude: number;
  mirroredLongitude: number;
  /** Latest accepted position, mirrored or coalesced. */
  lastLatitude: number;
  lastLongitude: number;
  lastMirroredAt: number;
  lastUpdateAt: number;
  startedAt: number;
  expiresAt?: number;
  endedAt?: number;
}

export interface ChatwootMessageMapping {
  waMessageId: string;
  chatwootMessageId: number;
  chatId: string;
  origin: 'mirror' | 'chatwoot';
  createdAt: number;
}

export type ChatwootDeliveryState = 'pending' | 'failed' | 'delivered' | 'dead';

export interface ChatwootDelivery {
  id: string;
  idempotencyKey: string;
  event: string;
  chatId: string;
  payload: Record<string, unknown>;
  state: ChatwootDeliveryState;
  attemptCount: number;
  nextAttemptAt?: number;
  claimToken?: string;
  lastError?: string;
  enqueuedAt: number;
  deliveredAt?: number;
  updatedAt: number;
}

export interface ChatwootHealth {
  pending: number;
  failed: number;
  dead: number;
  delivered: number;
  mappings: number;
  /** #504 depth: inbound media bytes staged for upload (count + total bytes). */
  stagedMedia: number;
  stagedMediaBytes: number;
  /** #504 final: conversations currently snoozed in Chatwoot, and overdue ones. */
  snoozed: number;
  overdueSnoozes: number;
  lastSyncAt?: number;
  pausedReason?: string;
  lastError?: string;
}

export interface ChatwootBridgeState {
  pausedReason?: string;
  pausedAt?: number;
  lastError?: string;
  lastSyncAt?: number;
  botSenderId?: number;
}

export type ChatwootInboundState = 'received' | 'rejected' | 'processed' | 'ignored' | 'failed';

export interface ChatwootInboundRecord {
  id: string;
  deliveryKey: string;
  state: ChatwootInboundState;
  detail?: string;
  receivedAt: number;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function syncOrigin(value: string | null): 'whatsapp' | 'chatwoot' | undefined {
  return value === 'whatsapp' || value === 'chatwoot' ? value : undefined;
}

/** Stored routes are re-validated on read; malformed rows drop, never guess. */
export function parseInboxRoutes(raw: string): ChatwootInboxRoute[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const routes: ChatwootInboxRoute[] = [];
    for (const item of parsed.slice(0, 20)) {
      if (!isRecord(item) || typeof item.inboxId !== 'number' || !Number.isInteger(item.inboxId) || item.inboxId < 1) continue;
      if (!isRecord(item.match)) continue;
      const match: ChatwootInboxRoute['match'] = {};
      if (typeof item.match.tag === 'string' && item.match.tag) match.tag = item.match.tag;
      if (typeof item.match.phonePrefix === 'string' && /^\d{1,15}$/.test(item.match.phonePrefix)) match.phonePrefix = item.match.phonePrefix;
      if (item.match.chatKind === 'direct' || item.match.chatKind === 'lid' || item.match.chatKind === 'group') match.chatKind = item.match.chatKind;
      if (match.tag === undefined && match.phonePrefix === undefined && match.chatKind === undefined) continue;
      routes.push({ inboxId: item.inboxId, match });
    }
    return routes;
  } catch {
    return [];
  }
}

export function parsePayload(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string') return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export const INBOUND_RETENTION_MS = 30 * 24 * 3_600_000;
/** Staged inbound media outlives the mirror queue age (24h) by a small margin, then expires. */
export const MEDIA_STAGE_TTL_MS = 25 * 3_600_000;

/** A chatwoot_mappings row as getMapping reads it. */
export interface ChatwootMappingRow {
  chat_id: string;
  contact_id: number | null;
  conversation_id: number | null;
  inbox_id: number | null;
  snooze_until: number | null;
  last_status: string | null;
  labels_json: string | null;
  labels_origin: string | null;
  assignee_local: string | null;
  assignee_origin: string | null;
  status_origin: string | null;
  created_at: number;
  updated_at: number;
}

/** Decodes a chatwoot_mappings row; labels that don't parse read as unset. */
export function mappingFromRow(row: ChatwootMappingRow): ChatwootMapping {
  let labels: string[] | undefined;
  if (row.labels_json) {
    try {
      const parsed: unknown = JSON.parse(row.labels_json);
      if (Array.isArray(parsed)) labels = parsed.filter((item): item is string => typeof item === 'string');
    } catch { labels = undefined; }
  }
  const origin = syncOrigin;
  return {
    chatId: row.chat_id,
    contactId: row.contact_id ?? undefined,
    conversationId: row.conversation_id ?? undefined,
    inboxId: row.inbox_id ?? undefined,
    snoozeUntil: row.snooze_until ?? undefined,
    lastStatus: row.last_status ?? undefined,
    labels,
    labelsOrigin: origin(row.labels_origin),
    // assignee_origin doubles as the "synced at least once" marker: before
    // any sync, assigneeLocal stays undefined rather than claiming unassigned.
    assigneeLocal: row.assignee_origin ? (row.assignee_local ?? null) : undefined,
    assigneeOrigin: origin(row.assignee_origin),
    statusOrigin: origin(row.status_origin),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function toDelivery(row: Record<string, unknown>): ChatwootDelivery {
  return {
    id: String(row.id),
    idempotencyKey: String(row.idempotency_key),
    event: String(row.event),
    chatId: String(row.chat_id),
    payload: parsePayload(row.payload_json),
    state: row.state === 'failed' || row.state === 'delivered' || row.state === 'dead' ? row.state : 'pending',
    attemptCount: Number(row.attempt_count ?? 0),
    nextAttemptAt: row.next_attempt_at !== null && row.next_attempt_at !== undefined ? Number(row.next_attempt_at) : undefined,
    claimToken: typeof row.claim_token === 'string' ? row.claim_token : undefined,
    lastError: typeof row.last_error === 'string' ? row.last_error : undefined,
    enqueuedAt: Number(row.enqueued_at ?? row.updated_at ?? 0),
    deliveredAt: row.delivered_at !== null && row.delivered_at !== undefined ? Number(row.delivered_at) : undefined,
    updatedAt: Number(row.updated_at ?? 0),
  };
}
