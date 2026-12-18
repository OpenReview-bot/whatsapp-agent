import { isRecord } from '../domain/sqlite-values';

/**
 * #500: normalization of Baileys call events (`sock.ev.on('call', …)`).
 *
 * The socket layer hands raw provider payloads here; anything that does not
 * carry a well-formed call id, caller, and known status is dropped (null) so
 * a malformed payload can never crash the socket loop or trigger a reject.
 * Chat-id canonicalization (LID → phone) stays with the socket client, which
 * owns the LID mapping machinery; this module only shapes the event.
 */

export type BaileysCallStatus =
  | 'offer'
  | 'ringing'
  | 'preaccept'
  | 'transport'
  | 'relaylatency'
  | 'timeout'
  | 'reject'
  | 'accept'
  | 'terminate';

const CALL_STATUSES: readonly BaileysCallStatus[] = [
  'offer', 'ringing', 'preaccept', 'transport', 'relaylatency',
  'timeout', 'reject', 'accept', 'terminate',
];

/** Call ids are provider tokens; anything longer is not a call id. */
export const MAX_CALL_ID_LENGTH = 128;
const MAX_JID_LENGTH = 128;

export interface NormalizedCallEvent {
  callId: string;
  /** Chat the call belongs to (canonicalized by the socket client before delivery). */
  chatId: string;
  /** Raw caller JID exactly as Baileys reported it; `rejectCall` needs this form. */
  callFrom: string;
  /** Phone number Baileys paired with a LID caller, when it sent one. */
  callerPn?: string;
  isVideo: boolean;
  isGroup: boolean;
  groupJid?: string;
  status: BaileysCallStatus;
  /** Event time in epoch milliseconds. */
  timestamp: number;
  offline: boolean;
}

function boundedText(value: unknown, max: number): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= max ? value : undefined;
}

function eventTimestamp(value: unknown, now: number): number {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) && ms > 0 ? ms : now;
  }
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  return now;
}

/**
 * Shapes one raw Baileys call payload, or returns null when it cannot be
 * trusted: fail closed means no record, no reject, no fallback — the caller
 * logs the drop and the socket loop moves on.
 */
export function normalizeCallEvent(raw: unknown, now = Date.now()): NormalizedCallEvent | null {
  if (!isRecord(raw)) return null;
  const callId = boundedText(raw.id, MAX_CALL_ID_LENGTH);
  const callFrom = boundedText(raw.from, MAX_JID_LENGTH);
  const status = typeof raw.status === 'string'
    ? CALL_STATUSES.find((candidate) => candidate === raw.status)
    : undefined;
  if (!callId || !callFrom || !status) return null;
  const groupJid = boundedText(raw.groupJid, MAX_JID_LENGTH);
  const rawChatId = boundedText(raw.chatId, MAX_JID_LENGTH);
  const chatId = groupJid ?? rawChatId ?? callFrom;
  const isGroup = raw.isGroup === true || groupJid !== undefined || chatId.endsWith('@g.us');
  const callerPn = boundedText(raw.callerPn, MAX_JID_LENGTH);
  return {
    callId,
    chatId,
    callFrom,
    ...(callerPn ? { callerPn } : {}),
    isVideo: raw.isVideo === true,
    isGroup,
    ...(groupJid ? { groupJid } : {}),
    status,
    timestamp: eventTimestamp(raw.date, now),
    offline: raw.offline === true,
  };
}

/** The alt JID `canonicalizeJid` can resolve a LID caller through, when Baileys sent a phone. */
export function callerPnJid(callerPn: string | undefined): string | undefined {
  if (!callerPn) return undefined;
  if (callerPn.includes('@')) return callerPn;
  return /^\d{5,20}$/.test(callerPn) ? `${callerPn}@s.whatsapp.net` : undefined;
}
