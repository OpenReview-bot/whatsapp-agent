import { isIP } from 'node:net';
import { checkOutboundUrl, isPrivateOrReservedIp } from '../../security/ssrf-guard';
import { isRecord } from '../../domain/sqlite-values';

/**
 * #504: Chatwoot bridge configuration. Non-secret settings live in the
 * bridge store (owner-editable); the API token and webhook secret are
 * env-only, handled like every other provider secret — never persisted,
 * never logged, never echoed in API responses.
 */
export interface ChatwootSettings {
  enabled: boolean;
  baseUrl: string;
  accountId: number;
  inboxId: number;
}

export const DEFAULT_CHATWOOT_SETTINGS: ChatwootSettings = {
  enabled: false,
  baseUrl: '',
  accountId: 0,
  inboxId: 0,
};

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
    return { ok: true, value: { enabled, baseUrl: check.url.replace(/\/+$/, ''), accountId, inboxId } };
  }
  return { ok: true, value: { enabled, baseUrl: '', accountId, inboxId } };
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

/** Parse a Chatwoot webhook body defensively; unknown shapes yield null. */
export function parseChatwootWebhook(body: unknown): ChatwootWebhookEvent | null {
  if (!isRecord(body) || typeof body.event !== 'string') return null;
  const conversation = isRecord(body.conversation) ? body.conversation : undefined;
  const sender = isRecord(body.sender) ? body.sender : undefined;
  const account = isRecord(body.account) ? body.account : undefined;
  return {
    event: body.event,
    messageId: numberField(body.id),
    content: typeof body.content === 'string' ? body.content : undefined,
    messageType: normalizeMessageType(body.message_type),
    isPrivate: body.private === true,
    senderId: sender ? numberField(sender.id) : undefined,
    senderType: sender && typeof sender.type === 'string' ? sender.type : undefined,
    conversationId: conversation ? numberField(conversation.id) : numberField(body.conversation_id),
    inboxId: conversation ? numberField(conversation.inbox_id) : undefined,
    accountId: account ? numberField(account.id) : undefined,
  };
}
