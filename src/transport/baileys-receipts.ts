/**
 * Baileys delivery receipt mapping, moved out of whatsapp-socket.ts (#270) with no behavior change:
 * message status and receipt kinds (#492) and per-viewer receipts on our own Status posts (#499).
 */
import { WAMessageStatus } from '@whiskeysockets/baileys';
import { isRecord } from '../domain/sqlite-values';
import type { ChatMessage } from '../domain/types';

export interface WhatsAppMessageStatusEvent {
  chatId: string;
  messageId: string;
  status: NonNullable<ChatMessage['status']>;
  /** #492: receipt granularity for the event catalog; `played` still persists as `read`. */
  receipt?: 'sent' | 'delivered' | 'read' | 'played';
}

export function mapWhatsAppReceiptKind(status: number | null | undefined): WhatsAppMessageStatusEvent['receipt'] {
  switch (status) {
    case WAMessageStatus.SERVER_ACK: return 'sent';
    case WAMessageStatus.DELIVERY_ACK: return 'delivered';
    case WAMessageStatus.READ: return 'read';
    case WAMessageStatus.PLAYED: return 'played';
    default: return undefined;
  }
}

/** #499: one viewer's receipt on our own Status post. */
export interface WhatsAppStatusReceiptEvent {
  messageId: string;
  viewerJid: string;
  kind: 'delivered' | 'viewed';
  at: number;
}

function receiptTimestampMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    // Baileys receipt timestamps are unix seconds; tolerate ms too.
    return value < 10_000_000_000 ? value * 1000 : value;
  }
  if (isRecord(value) && typeof value.low === 'number' && typeof value.high === 'number') {
    const seconds = (value.low >>> 0) + value.high * 4_294_967_296;
    return seconds > 0 ? seconds * 1000 : undefined;
  }
  return undefined;
}

/**
 * #499: fold a Baileys receipt on a status@broadcast key into a per-viewer
 * status receipt. The viewer is key.participant; readTimestamp (or played)
 * means viewed, receiptTimestamp means delivered. Anything else — a chat
 * receipt, a missing participant, an empty receipt — maps to undefined so
 * status stats can never be invented from unrelated traffic.
 */
export function mapStatusReceipt(
  key: { remoteJid?: string | null; participant?: string | null; id?: string | null },
  receipt: { receiptTimestamp?: unknown; readTimestamp?: unknown; playedTimestamp?: unknown },
): WhatsAppStatusReceiptEvent | undefined {
  if (key.remoteJid !== 'status@broadcast' || !key.id || !key.participant) return undefined;
  const viewedAt = receiptTimestampMs(receipt.readTimestamp) ?? receiptTimestampMs(receipt.playedTimestamp);
  if (viewedAt !== undefined) {
    return { messageId: key.id, viewerJid: key.participant, kind: 'viewed', at: viewedAt };
  }
  const deliveredAt = receiptTimestampMs(receipt.receiptTimestamp);
  if (deliveredAt !== undefined) {
    return { messageId: key.id, viewerJid: key.participant, kind: 'delivered', at: deliveredAt };
  }
  return undefined;
}

/** #499: messages.update on a status key carries no timestamps; map its status. */
export function mapStatusUpdateReceipt(
  key: { remoteJid?: string | null; participant?: string | null; id?: string | null },
  status: number | null | undefined,
  now = Date.now(),
): WhatsAppStatusReceiptEvent | undefined {
  if (key.remoteJid !== 'status@broadcast' || !key.id || !key.participant) return undefined;
  if (status === WAMessageStatus.READ || status === WAMessageStatus.PLAYED) {
    return { messageId: key.id, viewerJid: key.participant, kind: 'viewed', at: now };
  }
  if (status === WAMessageStatus.DELIVERY_ACK) {
    return { messageId: key.id, viewerJid: key.participant, kind: 'delivered', at: now };
  }
  return undefined;
}

export function mapWhatsAppMessageStatus(status: number | null | undefined): ChatMessage['status'] | undefined {
  switch (status) {
    case WAMessageStatus.PENDING: return 'pending';
    case WAMessageStatus.SERVER_ACK: return 'sent';
    case WAMessageStatus.DELIVERY_ACK: return 'delivered';
    case WAMessageStatus.READ:
    case WAMessageStatus.PLAYED: return 'read';
    default: return undefined;
  }
}
