import { discardBody, guardedFetch, type DnsLookup, type GuardedSender } from '../../security/ssrf-guard';
import { parseRetryAfterMs } from '../../crm/webhook-dispatcher';
import { isRecord } from '../../domain/sqlite-values';

/**
 * #504: narrow Chatwoot Application API client — only the calls the
 * mirror needs (inboxes probe, contact search/create, conversation
 * list/create, message create, status toggle). Every request rides the
 * SSRF guard with DNS pinning; the base URL is owner-configured, so
 * private/loopback instances are allowed while metadata/link-local
 * destinations stay blocked. Redirects are refused outright: an API
 * token must never follow a redirect to an unvalidated origin.
 */

export type ChatwootFailureClass = 'permanent' | 'transient' | 'auth';

export type ChatwootResult<T> =
  | { ok: true; status: number; data: T }
  | { ok: false; status?: number; error: string; failureClass: ChatwootFailureClass; retryAfterMs?: number };

export interface ChatwootInbox { id: number; name?: string }
export interface ChatwootContactRef { id: number; identifier?: string; phoneNumber?: string }
export interface ChatwootConversationRef { id: number; sourceId?: string; status?: string }
export interface ChatwootCreatedMessage { id: number; senderId?: number; senderType?: string }

const MAX_RESPONSE_BYTES = 256 * 1024;
const TIMEOUT_MS = 15_000;

function classify(status: number | undefined): ChatwootFailureClass {
  if (status === 401 || status === 403) return 'auth';
  if (status !== undefined && [400, 404, 410, 422].includes(status)) return 'permanent';
  return 'transient';
}

async function readBoundedJson(body: AsyncIterable<Uint8Array> | null): Promise<unknown> {
  if (!body) return undefined;
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of body) {
    total += chunk.byteLength;
    if (total > MAX_RESPONSE_BYTES) {
      await discardBody(body);
      return undefined;
    }
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export class ChatwootClient {
  constructor(private readonly options: {
    baseUrl: string;
    accountId: number;
    apiToken: string;
    fetchImpl?: typeof fetch;
    senderImpl?: GuardedSender;
    lookupImpl?: DnsLookup;
  }) {}

  private async request<T>(
    method: string,
    path: string,
    body: Record<string, unknown> | undefined,
    decode: (data: unknown) => T | undefined,
  ): Promise<ChatwootResult<T>> {
    const url = `${this.options.baseUrl}/api/v1/accounts/${this.options.accountId}${path}`;
    let result;
    try {
      result = await guardedFetch(
        url,
        {
          method,
          headers: {
            'Content-Type': 'application/json',
            'api_access_token': this.options.apiToken,
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        },
        {
          surface: 'chatwoot-bridge',
          blockMode: 'metadata-only',
          allowHttp: true,
          lookupImpl: this.options.lookupImpl,
          senderImpl: this.options.senderImpl,
          fetchImpl: this.options.senderImpl ? undefined : this.options.fetchImpl,
          redirectPolicy: 'none',
          timeoutMs: TIMEOUT_MS,
        },
      );
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'Chatwoot request failed', failureClass: 'transient' };
    }
    if (!result.ok) {
      return {
        ok: false,
        ...(result.status !== undefined ? { status: result.status } : {}),
        error: `Chatwoot destination blocked: ${result.message}`,
        failureClass: 'permanent',
      };
    }
    const data = await readBoundedJson(result.body);
    if (result.status < 200 || result.status >= 300) {
      const retryAfterMs = result.status === 429 || result.status === 503
        ? parseRetryAfterMs(result.headers.get('retry-after'), Date.now())
        : undefined;
      return {
        ok: false,
        status: result.status,
        error: `Chatwoot HTTP ${result.status}`,
        failureClass: classify(result.status),
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      };
    }
    const decoded = decode(data);
    if (decoded === undefined) {
      return { ok: false, status: result.status, error: 'Chatwoot response did not match the expected shape', failureClass: 'transient' };
    }
    return { ok: true, status: result.status, data: decoded };
  }

  /** Connection probe: validates token + account, lists inboxes. */
  async listInboxes(): Promise<ChatwootResult<ChatwootInbox[]>> {
    return this.request('GET', '/inboxes', undefined, (data) => {
      if (!isRecord(data) || !Array.isArray(data.payload)) return undefined;
      const inboxes: ChatwootInbox[] = [];
      for (const item of data.payload) {
        if (!isRecord(item)) continue;
        const id = num(item.id);
        if (id !== undefined) inboxes.push({ id, name: typeof item.name === 'string' ? item.name : undefined });
      }
      return inboxes;
    });
  }

  async searchContacts(query: string): Promise<ChatwootResult<ChatwootContactRef[]>> {
    return this.request('GET', `/contacts/search?q=${encodeURIComponent(query)}`, undefined, (data) => {
      if (!isRecord(data) || !Array.isArray(data.payload)) return undefined;
      const contacts: ChatwootContactRef[] = [];
      for (const item of data.payload) {
        if (!isRecord(item)) continue;
        const id = num(item.id);
        if (id === undefined) continue;
        contacts.push({
          id,
          identifier: typeof item.identifier === 'string' ? item.identifier : undefined,
          phoneNumber: typeof item.phone_number === 'string' ? item.phone_number : undefined,
        });
      }
      return contacts;
    });
  }

  async createContact(input: { name: string; phoneNumber: string; identifier: string; inboxId: number }): Promise<ChatwootResult<ChatwootContactRef>> {
    return this.request('POST', '/contacts', {
      name: input.name,
      phone_number: input.phoneNumber,
      identifier: input.identifier,
      inbox_id: input.inboxId,
    }, (data) => {
      if (!isRecord(data)) return undefined;
      const payload = isRecord(data.payload) ? data.payload : undefined;
      const contact = payload && isRecord(payload.contact) ? payload.contact : undefined;
      const id = contact ? num(contact.id) : num(data.id);
      return id === undefined ? undefined : { id, identifier: input.identifier, phoneNumber: input.phoneNumber };
    });
  }

  async listContactConversations(contactId: number): Promise<ChatwootResult<ChatwootConversationRef[]>> {
    return this.request('GET', `/contacts/${contactId}/conversations`, undefined, (data) => {
      if (!isRecord(data) || !Array.isArray(data.payload)) return undefined;
      const conversations: ChatwootConversationRef[] = [];
      for (const item of data.payload) {
        if (!isRecord(item)) continue;
        const id = num(item.id);
        if (id === undefined) continue;
        const attrs = isRecord(item.additional_attributes) ? item.additional_attributes : undefined;
        conversations.push({
          id,
          sourceId: typeof item.source_id === 'string' ? item.source_id : (attrs && typeof attrs.wa_chat_id === 'string' ? attrs.wa_chat_id : undefined),
          status: typeof item.status === 'string' ? item.status : undefined,
        });
      }
      return conversations;
    });
  }

  async createConversation(input: { inboxId: number; contactId: number; sourceId: string }): Promise<ChatwootResult<ChatwootConversationRef>> {
    return this.request('POST', '/conversations', {
      inbox_id: input.inboxId,
      contact_id: input.contactId,
      source_id: input.sourceId,
      additional_attributes: { wa_chat_id: input.sourceId },
    }, (data) => {
      if (!isRecord(data)) return undefined;
      const id = num(data.id);
      return id === undefined ? undefined : { id, sourceId: input.sourceId, status: 'open' };
    });
  }

  async createMessage(
    conversationId: number,
    input: { content: string; messageType: 'incoming' | 'outgoing'; sourceId?: string },
  ): Promise<ChatwootResult<ChatwootCreatedMessage>> {
    return this.request('POST', `/conversations/${conversationId}/messages`, {
      content: input.content,
      message_type: input.messageType,
      content_type: 'text',
      private: false,
      ...(input.sourceId ? { source_id: input.sourceId } : {}),
    }, (data) => {
      if (!isRecord(data)) return undefined;
      const id = num(data.id);
      if (id === undefined) return undefined;
      const sender = isRecord(data.sender) ? data.sender : undefined;
      return {
        id,
        senderId: sender ? num(sender.id) : undefined,
        senderType: sender && typeof sender.type === 'string' ? sender.type : undefined,
      };
    });
  }

  async toggleStatus(conversationId: number, status: 'open' | 'resolved'): Promise<ChatwootResult<{ status: string }>> {
    return this.request('POST', `/conversations/${conversationId}/toggle_status`, { status }, (data) => {
      if (!isRecord(data)) return { status };
      const payload = isRecord(data.payload) ? data.payload : undefined;
      const current = payload && typeof payload.current_status === 'string' ? payload.current_status : status;
      return { status: current };
    });
  }
}
