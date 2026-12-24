import { createHash } from 'node:crypto';
import type { SendIntentService } from '../../domain/send-intent-service';
import type { AgentMode } from '../../domain/types';
import type { DnsLookup, GuardedSender } from '../../security/ssrf-guard';
import type {
  ChatwootDelivery,
  ChatwootHealth,
  ChatwootMapping,
  ChatwootStore,
  ChatwootSyncCounts,
} from './chatwoot-store';
import { resolveChatwootInbox, type ChatwootAttachment, type ChatwootSettings } from './chatwoot-types';
import type { ContactCardPayload } from '../../domain/location-contact-message';
import type { MediaDescriptor } from '../../media/media-store';

/** Dependencies, results, limits and formatting helpers of the Chatwoot bridge. */

export const MAX_WEBHOOK_BODY_BYTES = 262_144;
export const SIGNATURE_FRESHNESS_SECONDS = 300;
export const SENT_STATES = new Set(['accepted', 'delivered', 'read']);

export interface ChatwootBridgeDeps {
  store: ChatwootStore;
  apiToken?: string;
  webhookSecret?: string;
  fetchImpl?: typeof fetch;
  senderImpl?: GuardedSender;
  lookupImpl?: DnsLookup;
  contactName: (chatId: string) => string | undefined;
  getDelivery: () => SendIntentService | undefined;
  setChatMode: (chatId: string, mode: AgentMode) => void;
  expireHeldDrafts: (chatId: string) => string[];
  onMirrorDead?: (delivery: ChatwootDelivery) => void;
  /** #504 depth: CRM tag surface for labels sync. Absent = labels sync inert. */
  getContactTags?: (chatId: string) => string[];
  setContactTags?: (chatId: string, names: string[]) => void;
  /** #504 depth: #419 lifecycle surface for assignment/status sync (actor 'helpdesk'). */
  assignConversation?: (chatId: string, assignee: string | null, actor: 'helpdesk') => { ok: boolean; changed?: boolean };
  setConversationStatus?: (chatId: string, status: 'open' | 'pending' | 'resolved', actor: 'helpdesk') => { ok: boolean; changed?: boolean; reason?: string };
  /** #504 depth: outbound image fetch for URL-carried sends (default: guarded fetch + sniff). */
  fetchOutboundImage?: (mediaUrl: string) => Promise<{ bytes: Buffer; mimetype: string }>;
  /**
   * #504 final: admit downloaded Chatwoot attachment bytes into the
   * allowlisted media store (#584) so document/voice/video reply-back
   * rides the same ledger guards as every media send. Throws a typed
   * refusal ({ code }) for unsupported content.
   */
  admitReplyMedia?: (input: { fileName: string; bytes: Uint8Array; forVoice: boolean }) => Promise<MediaDescriptor>;
}

export interface ChatwootDrainSummary {
  attempted: number;
  delivered: number;
  failed: number;
  dead: number;
  expired: number;
  skipped?: 'disabled' | 'not_configured' | 'paused';
}

export interface ChatwootStatus {
  enabled: boolean;
  configured: boolean;
  tokenPresent: boolean;
  webhookSecretPresent: boolean;
  replyBackEnabled: boolean;
  pausedReason?: string;
  lastError?: string;
  lastSyncAt?: number;
  botSenderId?: number;
  settings: ChatwootSettings;
  health: ChatwootHealth;
  /** #504 depth: lifetime sync counters from the audit trail. */
  sync: ChatwootSyncCounts;
}

export interface ChatwootWebhookResult {
  status: 200 | 400 | 401 | 413 | 503;
  outcome: 'sent' | 'synced' | 'duplicate' | 'ignored' | 'rejected' | 'failed' | 'disabled' | 'too_large';
  detail?: string;
}

export interface MirrorAttachment {
  mediaKind: string;
  mimeType?: string;
  fileName?: string;
  /** Outbound image sends: the public URL the send pipeline fetched from. */
  mediaUrl?: string;
}

export type MirrorInstruction =
  | { kind: 'message'; direction: 'incoming' | 'outgoing'; text: string; waMessageId?: string; attachment?: MirrorAttachment; template?: boolean }
  | { kind: 'reaction'; direction: 'incoming' | 'outgoing'; emoji: string; removed?: boolean; waMessageId?: string; targetWaMessageId?: string; senderName?: string }
  | { kind: 'location'; direction: 'incoming' | 'outgoing'; waMessageId?: string; latitude?: number; longitude?: number; name?: string; address?: string; hasName?: boolean; hasAddress?: boolean; text?: string; invalid?: boolean; senderName?: string }
  | { kind: 'contact-card'; direction: 'incoming'; waMessageId?: string; cards?: ContactCardPayload[]; droppedCount?: number; text?: string; invalid?: boolean; senderName?: string }
  | { kind: 'live-location'; direction: 'incoming' | 'outgoing'; phase: 'start' | 'update' | 'end'; waMessageId?: string; sequenceNumber?: number; latitude?: number; longitude?: number; caption?: string; accuracyInMeters?: number; speedInMps?: number; durationSeconds?: number; startedAt?: number; updatedAt?: number; expired?: boolean; inactive?: boolean; text?: string; invalid?: boolean; senderName?: string }
  | { kind: 'status'; status: 'open' | 'resolved' | 'pending' }
  | { kind: 'labels' }
  | { kind: 'assignment'; assignee: string | null }
  | { kind: 'ensure' };

/** #504 live mirroring bounds: updates mirror at most once a minute... */
export const LIVE_MIN_INTERVAL_MS = 60_000;
/** ...when the pin moved at least this far from the last mirrored one... */
export const LIVE_MIN_MOVE_M = 25;
/** ...or as a heartbeat once this long passed without a mirrored update. */
export const LIVE_HEARTBEAT_MS = 300_000;
/** A share silent this long settles as ended (lost final update). */
export const LIVE_INACTIVITY_END_MS = 1_800_000;

export const STAGEABLE_MEDIA_KINDS = new Set(['image', 'audio', 'video', 'document', 'voice', 'sticker']);

export function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function isRecordPayload(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function digitsOf(chatId: string): string {
  return chatId.replace(/@s\.whatsapp\.net$/, '');
}

export function stableKey(parts: string[]): string {
  return parts.join(':');
}

export function hashText(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

/**
 * The admission file name for a Chatwoot attachment: the reported name
 * or the download URL's basename, reduced to one safe segment. Content
 * sniffing decides the real type; the name only disambiguates
 * containers (zip-family documents, m4a audio).
 */
export function attachmentFileName(attachment: ChatwootAttachment, mediaKind: string): string {
  const fromUrl = (() => {
    try {
      const path = new URL(attachment.dataUrl ?? '').pathname;
      return decodeURIComponent(path.split('/').at(-1) ?? '');
    } catch {
      return '';
    }
  })();
  const raw = attachment.fileName ?? fromUrl;
  const safe = raw.replace(/[^\w.\- ]/g, '_').replace(/^\.+/, '').slice(0, 120);
  if (safe && safe.includes('.')) return safe;
  const fallback = mediaKind === 'audio' ? 'voice-note.ogg' : mediaKind === 'video' ? 'video.mp4' : 'attachment.bin';
  return safe ? `${safe}${fallback.slice(fallback.lastIndexOf('.'))}` : fallback;
}

/** Structured agent-facing lines for one validated contact card. */
export function contactCardLines(card: ContactCardPayload, index: number, total: number): string[] {
  const lines = [total > 1 ? `Contact card ${index + 1} of ${total}: ${card.displayName}` : `Contact card: ${card.displayName}`];
  for (const phone of card.phones) {
    lines.push(phone.type ? `Phone (${phone.type}): ${phone.phone}` : `Phone: ${phone.phone}`);
  }
  if (card.organization) lines.push(`Organization: ${card.organization}`);
  if (card.title) lines.push(`Title: ${card.title}`);
  for (const email of card.emails ?? []) lines.push(`Email: ${email}`);
  if (card.url) lines.push(`Website: ${card.url}`);
  if (card.address) {
    const parts = [card.address.street, card.address.city, card.address.region, card.address.postalCode, card.address.country]
      .filter((part): part is string => Boolean(part));
    if (parts.length > 0) lines.push(`Address: ${parts.join(', ')}`);
  }
  return lines;
}

/** Honest position age for live mirrors: how old the pin is at delivery. */
export function liveAgeLabel(ageMs: number): string {
  const seconds = Math.floor(ageMs / 1000);
  if (seconds < 45) return 'just now';
  if (seconds < 3600) return `${Math.max(1, Math.round(seconds / 60))} min ago`;
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.round((seconds % 3600) / 60);
  return minutes > 0 ? `${hours}h ${minutes}m ago` : `${hours}h ago`;
}

/** Sharing-window label for live starts (900 → "15 min", 28800 → "8 h"). */
export function liveDurationLabel(durationSeconds: number): string {
  if (durationSeconds < 3600) return `${Math.max(1, Math.round(durationSeconds / 60))} min`;
  const hours = durationSeconds / 3600;
  return `${Number.isInteger(hours) ? hours : hours.toFixed(1)} h`;
}

/** The inbox a chat's conversation belongs to: recorded custody wins. */
export function mappingInbox(
  mapping: ChatwootMapping | undefined,
  settings: ChatwootSettings,
  chatId: string,
  tags: readonly string[],
): number {
  return mapping?.inboxId ?? resolveChatwootInbox(settings, { chatId, tags });
}
