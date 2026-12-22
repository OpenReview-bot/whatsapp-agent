import { isIP } from 'node:net';
import { checkOutboundUrl, isPrivateOrReservedIp } from '../../security/ssrf-guard';
import { isRecord } from '../../domain/sqlite-values';

/**
 * #504: Chatwoot bridge configuration. Non-secret settings live in the
 * bridge store (owner-editable); the API token and webhook secret are
 * env-only, handled like every other provider secret — never persisted,
 * never logged, never echoed in API responses.
 */
export type ChatwootChatKind = 'direct' | 'lid' | 'group';

/** #504 final: one multi-inbox routing rule; the first match wins. */
export interface ChatwootInboxRoute {
  inboxId: number;
  match: {
    /** Canonical CRM tag the chat must carry at conversation creation. */
    tag?: string;
    /** Direct-chat phone prefix (digits, e.g. a country code). */
    phonePrefix?: string;
    /** Chat kind the route applies to. */
    chatKind?: ChatwootChatKind;
  };
}

export interface ChatwootSettings {
  enabled: boolean;
  baseUrl: string;
  accountId: number;
  inboxId: number;
  /** #504 depth: Chatwoot user id the local 'owner' assignee maps to (0 = unmapped). */
  defaultAgentId: number;
  /** #504 depth: local assignee ('owner' or roster UUID) -> Chatwoot user id. */
  agentMap: Record<string, number>;
  /** #504 depth: per-surface sync toggles, all on unless the owner opts out. */
  mediaMirror: boolean;
  labelsSync: boolean;
  assignmentSync: boolean;
  statusSync: boolean;
  /** #504 final: multi-inbox routes evaluated at conversation creation. */
  inboxRoutes: ChatwootInboxRoute[];
  /**
   * #504 final: group mirroring is opt-in — group transcripts include
   * third-party participants, so the owner enables it explicitly.
   */
  groupMirror: boolean;
  /** #504 final: @lid direct chats mirror through identifier contacts. */
  lidMirror: boolean;
  /** #504 final: honor Chatwoot snooze timing (reopen at expiry). */
  snoozeSync: boolean;
}

export const DEFAULT_CHATWOOT_SETTINGS: ChatwootSettings = {
  enabled: false,
  baseUrl: '',
  accountId: 0,
  inboxId: 0,
  defaultAgentId: 0,
  agentMap: {},
  mediaMirror: true,
  labelsSync: true,
  assignmentSync: true,
  statusSync: true,
  inboxRoutes: [],
  groupMirror: false,
  lidMirror: true,
  snoozeSync: true,
};

const ROSTER_MEMBER_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Settings as accepted at save boundaries: depth fields default when omitted. */
export type ChatwootSettingsInput = Pick<ChatwootSettings, 'enabled' | 'baseUrl' | 'accountId' | 'inboxId'>
  & Partial<Omit<ChatwootSettings, 'enabled' | 'baseUrl' | 'accountId' | 'inboxId'>>;

export function withChatwootDefaults(input: ChatwootSettingsInput): ChatwootSettings {
  return {
    ...DEFAULT_CHATWOOT_SETTINGS,
    ...input,
    agentMap: Object.assign({}, input.agentMap),
    inboxRoutes: (input.inboxRoutes ?? []).map((route) => ({ inboxId: route.inboxId, match: { ...route.match } })),
  };
}

const DIRECT_CHAT_ID = /^\d{5,20}@s\.whatsapp\.net$/;
const LID_CHAT_ID = /^\d{5,20}@lid$/;
const GROUP_CHAT_ID = /^\d{5,30}@g\.us$/;

/** #504 final: the bridgeable chat kinds; anything else never mirrors. */
export function chatwootChatKind(chatId: string): ChatwootChatKind | undefined {
  if (DIRECT_CHAT_ID.test(chatId)) return 'direct';
  if (LID_CHAT_ID.test(chatId)) return 'lid';
  if (GROUP_CHAT_ID.test(chatId)) return 'group';
  return undefined;
}

/** Whether settings allow mirroring this chat kind at all. */
export function chatwootKindEnabled(settings: ChatwootSettings, kind: ChatwootChatKind): boolean {
  if (kind === 'group') return settings.groupMirror;
  if (kind === 'lid') return settings.lidMirror;
  return true;
}

/**
 * #504 final: resolve the inbox for a new conversation. Routes evaluate
 * in order against the chat kind, the direct-chat phone prefix, and the
 * chat's canonical CRM tags; the first full match wins, else the
 * configured default inbox. Existing conversations never move.
 */
export function resolveChatwootInbox(
  settings: ChatwootSettings,
  input: { chatId: string; tags: readonly string[] },
): number {
  const kind = chatwootChatKind(input.chatId);
  const digits = kind === 'direct' ? input.chatId.replace(/@s\.whatsapp\.net$/, '') : '';
  const tags = new Set(normalizeLabelSet(input.tags));
  for (const route of settings.inboxRoutes) {
    const { tag, phonePrefix, chatKind } = route.match;
    if (chatKind !== undefined && chatKind !== kind) continue;
    if (phonePrefix !== undefined && !digits.startsWith(phonePrefix)) continue;
    if (tag !== undefined && !tags.has(tag)) continue;
    return route.inboxId;
  }
  return settings.inboxId;
}

/** A local assignee key is the reserved owner or a roster-shaped member id (#419). */
export function isValidAgentMapKey(value: string): boolean {
  return value === 'owner' || ROSTER_MEMBER_ID_RE.test(value);
}

export interface ChatwootEnvConfig {
  apiToken?: string;
  webhookSecret?: string;
}

export function chatwootEnvConfig(env: Record<string, string | undefined> = process.env): ChatwootEnvConfig {
  const apiToken = env.CHATWOOT_API_TOKEN?.trim();
  const webhookSecret = env.CHATWOOT_WEBHOOK_SECRET?.trim();
  return {
    ...(apiToken ? { apiToken } : {}),
    ...(webhookSecret ? { webhookSecret } : {}),
  };
}

function isLoopbackOrPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.home.arpa')) return true;
  // isPrivateOrReservedIp fails closed on unparseable input, so only IP
  // literals may use it; a DNS name is public unless it is internal-named.
  return isIP(host) !== 0 && isPrivateOrReservedIp(host);
}

/**
 * Settings boundary validation. The base URL is an owner-configured
 * destination: private/loopback Chatwoot instances are legitimate
 * (self-hosted helpdesks), metadata/link-local never are, and plain
 * HTTP is accepted only for loopback/private hosts so the API token
 * never crosses a public network in cleartext.
 */
export function validateChatwootSettings(
  input: unknown,
): { ok: true; value: ChatwootSettings } | { ok: false; error: string } {
  if (!isRecord(input)) return { ok: false, error: 'Settings must be an object' };
  const { enabled, baseUrl, accountId, inboxId } = input;
  if (typeof enabled !== 'boolean') return { ok: false, error: 'enabled must be a boolean' };
  // #504 depth fields: validated whenever present, defaulted when absent.
  const defaultAgentId = input.defaultAgentId === undefined ? 0 : input.defaultAgentId;
  if (typeof defaultAgentId !== 'number' || !Number.isInteger(defaultAgentId) || defaultAgentId < 0 || defaultAgentId > 1_000_000_000) {
    return { ok: false, error: 'defaultAgentId must be a non-negative integer' };
  }
  const agentMap: Record<string, number> = {};
  if (input.agentMap !== undefined) {
    if (!isRecord(input.agentMap)) return { ok: false, error: 'agentMap must be an object' };
    const entries = Object.entries(input.agentMap);
    if (entries.length > 50) return { ok: false, error: 'agentMap supports at most 50 entries' };
    for (const [key, value] of entries) {
      if (!isValidAgentMapKey(key)) return { ok: false, error: `agentMap key must be 'owner' or a roster member id: ${key.slice(0, 40)}` };
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 1_000_000_000) {
        return { ok: false, error: `agentMap value for ${key.slice(0, 40)} must be a positive integer Chatwoot user id` };
      }
      agentMap[key] = value;
    }
  }
  const toggles: Record<'mediaMirror' | 'labelsSync' | 'assignmentSync' | 'statusSync' | 'groupMirror' | 'lidMirror' | 'snoozeSync', boolean> = {
    mediaMirror: true, labelsSync: true, assignmentSync: true, statusSync: true,
    groupMirror: false, lidMirror: true, snoozeSync: true,
  };
  const toggleKeys: Array<keyof typeof toggles> = ['mediaMirror', 'labelsSync', 'assignmentSync', 'statusSync', 'groupMirror', 'lidMirror', 'snoozeSync'];
  for (const key of toggleKeys) {
    const value = input[key];
    if (value !== undefined) {
      if (typeof value !== 'boolean') return { ok: false, error: `${key} must be a boolean` };
      toggles[key] = value;
    }
  }
  // #504 final: multi-inbox routes — bounded, each rule needs a positive
  // inbox and at least one match field so a route can never silently
  // swallow every chat.
  const inboxRoutes: ChatwootInboxRoute[] = [];
  if (input.inboxRoutes !== undefined) {
    if (!Array.isArray(input.inboxRoutes)) return { ok: false, error: 'inboxRoutes must be an array' };
    if (input.inboxRoutes.length > 20) return { ok: false, error: 'inboxRoutes supports at most 20 routes' };
    for (const [index, raw] of input.inboxRoutes.entries()) {
      if (!isRecord(raw)) return { ok: false, error: `inboxRoutes[${index}] must be an object` };
      const routeInboxId = raw.inboxId;
      if (typeof routeInboxId !== 'number' || !Number.isInteger(routeInboxId) || routeInboxId < 1 || routeInboxId > 1_000_000_000) {
        return { ok: false, error: `inboxRoutes[${index}].inboxId must be a positive integer` };
      }
      if (!isRecord(raw.match)) return { ok: false, error: `inboxRoutes[${index}].match must be an object` };
      const match: ChatwootInboxRoute['match'] = {};
      if (raw.match.tag !== undefined) {
        if (typeof raw.match.tag !== 'string') return { ok: false, error: `inboxRoutes[${index}].match.tag must be a string` };
        const tag = normalizeLabelSet([raw.match.tag])[0];
        if (!tag) return { ok: false, error: `inboxRoutes[${index}].match.tag must be a non-empty label` };
        match.tag = tag;
      }
      if (raw.match.phonePrefix !== undefined) {
        if (typeof raw.match.phonePrefix !== 'string' || !/^\d{1,15}$/.test(raw.match.phonePrefix)) {
          return { ok: false, error: `inboxRoutes[${index}].match.phonePrefix must be 1-15 digits` };
        }
        match.phonePrefix = raw.match.phonePrefix;
      }
      if (raw.match.chatKind !== undefined) {
        if (raw.match.chatKind !== 'direct' && raw.match.chatKind !== 'lid' && raw.match.chatKind !== 'group') {
          return { ok: false, error: `inboxRoutes[${index}].match.chatKind must be direct, lid, or group` };
        }
        match.chatKind = raw.match.chatKind;
      }
      if (match.tag === undefined && match.phonePrefix === undefined && match.chatKind === undefined) {
        return { ok: false, error: `inboxRoutes[${index}].match needs at least one of tag, phonePrefix, chatKind` };
      }
      inboxRoutes.push({ inboxId: routeInboxId, match });
    }
  }
  const depth = { defaultAgentId, agentMap, ...toggles, inboxRoutes };
  if (typeof accountId !== 'number' || !Number.isInteger(accountId) || accountId < 0 || accountId > 1_000_000_000) {
    return { ok: false, error: 'accountId must be a non-negative integer' };
  }
  if (typeof inboxId !== 'number' || !Number.isInteger(inboxId) || inboxId < 0 || inboxId > 1_000_000_000) {
    return { ok: false, error: 'inboxId must be a non-negative integer' };
  }
  if (typeof baseUrl !== 'string' || baseUrl.length > 500) return { ok: false, error: 'baseUrl must be a string up to 500 characters' };
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  if (enabled || trimmed) {
    const check = checkOutboundUrl(trimmed, { blockMode: 'metadata-only', allowHttp: true });
    if (!check.ok) return { ok: false, error: `baseUrl: ${check.message}` };
    const parsed = new URL(check.url);
    if (parsed.protocol === 'http:' && !isLoopbackOrPrivateHost(parsed.hostname)) {
      return { ok: false, error: 'baseUrl must use HTTPS for public hosts (HTTP is allowed only for loopback/private Chatwoot instances)' };
    }
    if (enabled && (accountId < 1 || inboxId < 1)) {
      return { ok: false, error: 'accountId and inboxId are required while the bridge is enabled' };
    }
    return { ok: true, value: { enabled, baseUrl: check.url.replace(/\/+$/, ''), accountId, inboxId, ...depth } };
  }
  return { ok: true, value: { enabled, baseUrl: '', accountId, inboxId, ...depth } };
}

/** One attachment on a Chatwoot message webhook (#504 depth). */
export interface ChatwootAttachment {
  id?: number;
  /** Chatwoot file_type: 'image' | 'audio' | 'video' | 'file' | 'location' | ... */
  fileType?: string;
  fileSize?: number;
  dataUrl?: string;
  /** #504 final: reported file name, when the delivery carries one. */
  fileName?: string;
  /** #504 remainder (location attachments): Chatwoot coordinates_lat. */
  coordinatesLat?: number;
  /** #504 remainder (location attachments): Chatwoot coordinates_long. */
  coordinatesLong?: number;
  /** #504 remainder (location attachments): Chatwoot fallback_title. */
  locationTitle?: string;
}

/** The slice of a Chatwoot webhook delivery the bridge acts on. */
export interface ChatwootWebhookEvent {
  event: string;
  messageId?: number;
  content?: string;
  /** Normalized: 'incoming' | 'outgoing' | 'activity' | 'template' | raw string. */
  messageType?: string;
  isPrivate: boolean;
  senderId?: number;
  senderType?: string;
  conversationId?: number;
  inboxId?: number;
  accountId?: number;
  /** #504 depth: attachments on message_created deliveries. */
  attachments: ChatwootAttachment[];
  /** #504 depth (conversation_updated): the new status, when the delivery reports one. */
  conversationStatus?: string;
  /** #504 depth (conversation_updated): the full label set, when reported. */
  labels?: string[];
  /** #504 depth (conversation_updated): new assignee; null = unassigned, undefined = not reported. */
  assigneeId?: number | null;
  /** #504 final (conversation_updated): snooze expiry as epoch ms, when reported. */
  snoozedUntil?: number;
}

function numberField(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function normalizeMessageType(value: unknown): string | undefined {
  if (typeof value === 'string') return value.toLowerCase();
  if (value === 0) return 'incoming';
  if (value === 1) return 'outgoing';
  if (value === 2) return 'activity';
  if (value === 3) return 'template';
  return undefined;
}

/**
 * #504 depth: the canonical label set both sides sync against — trimmed,
 * control-stripped, case-folded, deduped, sorted, bounded. Loop prevention
 * compares canonical sets, so casing or ordering differences between CRM
 * tags and Chatwoot labels can never ping-pong.
 */
export function normalizeLabelSet(names: readonly string[]): string[] {
  const seen = new Set<string>();
  for (const raw of names) {
    const cleaned = raw.split('').filter((ch) => ch >= ' ' && ch !== '\u007f').join('').trim().toLowerCase().slice(0, 64);
    if (cleaned) seen.add(cleaned);
    if (seen.size >= 20) break;
  }
  return [...seen].toSorted();
}

/** A coordinate as a finite number, or a bounded numeric string; else undefined. */
function coordinateField(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.length <= 32) {
    const parsed = Number(value);
    if (value.trim() !== '' && Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function parseAttachments(value: unknown): ChatwootAttachment[] {
  if (!Array.isArray(value)) return [];
  const out: ChatwootAttachment[] = [];
  for (const item of value.slice(0, 8)) {
    if (!isRecord(item)) continue;
    out.push({
      id: numberField(item.id),
      fileType: typeof item.file_type === 'string' ? item.file_type.toLowerCase() : undefined,
      fileSize: numberField(item.file_size),
      dataUrl: typeof item.data_url === 'string' ? item.data_url : undefined,
      fileName: typeof item.file_name === 'string' ? item.file_name : undefined,
      coordinatesLat: coordinateField(item.coordinates_lat),
      coordinatesLong: coordinateField(item.coordinates_long),
      locationTitle: typeof item.fallback_title === 'string' ? item.fallback_title.slice(0, 400) : undefined,
    });
  }
  return out;
}

function parseLabels(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === 'string');
}

/**
 * conversation_updated carries `changed_attributes`: a list of single-key
 * objects mapping the attribute to [previous, current]. Read the current
 * side for status/labels/assignee_id; fall back to top-level fields when
 * the delivery reports them without a change list.
 */
function changedAttribute(body: Record<string, unknown>, key: string): { present: boolean; current: unknown } {
  const list = body.changed_attributes;
  if (Array.isArray(list)) {
    for (const item of list) {
      if (!isRecord(item) || !(key in item)) continue;
      const pair = item[key];
      return { present: true, current: Array.isArray(pair) ? pair[1] : pair };
    }
  }
  return { present: false, current: undefined };
}

/** Parse a Chatwoot webhook body defensively; unknown shapes yield null. */
export function parseChatwootWebhook(body: unknown): ChatwootWebhookEvent | null {
  if (!isRecord(body) || typeof body.event !== 'string') return null;
  const conversation = isRecord(body.conversation) ? body.conversation : undefined;
  const sender = isRecord(body.sender) ? body.sender : undefined;
  const account = isRecord(body.account) ? body.account : undefined;
  const isConversationEvent = body.event === 'conversation_updated' || body.event === 'conversation_created';

  let conversationStatus: string | undefined;
  let labels: string[] | undefined;
  let assigneeId: number | null | undefined;
  let snoozedUntil: number | undefined;
  if (isConversationEvent) {
    const snoozeChange = changedAttribute(body, 'snoozed_until');
    snoozedUntil = parseSnoozedUntil(
      snoozeChange.present ? snoozeChange.current : (body.snoozed_until ?? conversation?.snoozed_until),
    );
    const statusChange = changedAttribute(body, 'status');
    conversationStatus = statusChange.present && typeof statusChange.current === 'string'
      ? statusChange.current
      : typeof body.status === 'string' ? body.status : undefined;
    const labelChange = changedAttribute(body, 'labels');
    labels = labelChange.present ? parseLabels(labelChange.current) : parseLabels(body.labels);
    const assigneeChange = changedAttribute(body, 'assignee_id');
    if (assigneeChange.present) {
      assigneeId = typeof assigneeChange.current === 'number' ? assigneeChange.current : null;
    } else {
      const meta = isRecord(body.meta) ? body.meta : undefined;
      const assignee = meta && isRecord(meta.assignee) ? meta.assignee : undefined;
      const metaId = assignee ? numberField(assignee.id) : undefined;
      assigneeId = metaId;
    }
  }

  return {
    event: body.event,
    messageId: isConversationEvent ? undefined : numberField(body.id),
    content: typeof body.content === 'string' ? body.content : undefined,
    messageType: normalizeMessageType(body.message_type),
    isPrivate: body.private === true,
    senderId: sender ? numberField(sender.id) : undefined,
    senderType: sender && typeof sender.type === 'string' ? sender.type : undefined,
    conversationId: conversation ? numberField(conversation.id) : isConversationEvent ? numberField(body.id) : numberField(body.conversation_id),
    inboxId: conversation ? numberField(conversation.inbox_id) : numberField(body.inbox_id),
    accountId: account ? numberField(account.id) : undefined,
    attachments: parseAttachments(body.attachments),
    conversationStatus,
    labels,
    assigneeId,
    snoozedUntil,
  };
}

/** Chatwoot reports snoozed_until as an ISO timestamp (or epoch); normalize to ms. */
function parseSnoozedUntil(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
  }
  return undefined;
}
