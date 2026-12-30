/**
 * #201 slice 2 (pick 4A): `bun run cli events` tails the running agent's own
 * event stream (`/api/events`) with the operator's dashboard credential, so a
 * terminal sees inbound messages, receipts and connection changes without a
 * browser. It resumes from an event id through the stream's #213 cursor.
 *
 * What it prints is deliberately thin: who, which message and what changed.
 * Message text is never printed, and pairing material (QR payload, pairing
 * code) is never printed or kept, so a terminal log cannot carry a session.
 */

export interface SseEvent {
  event: string;
  data: string;
  id?: string;
}

/** Incremental `text/event-stream` parser: feed chunks, collect complete events. */
export class SseParser {
  private buffer = '';

  push(chunk: string): SseEvent[] {
    this.buffer += chunk.replaceAll('\r\n', '\n');
    const events: SseEvent[] = [];
    let boundary = this.buffer.indexOf('\n\n');
    while (boundary !== -1) {
      const block = this.buffer.slice(0, boundary);
      this.buffer = this.buffer.slice(boundary + 2);
      const parsed = parseBlock(block);
      if (parsed) events.push(parsed);
      boundary = this.buffer.indexOf('\n\n');
    }
    return events;
  }
}

function parseBlock(block: string): SseEvent | undefined {
  let event = 'message';
  let id: string | undefined;
  const data: string[] = [];
  for (const line of block.split('\n')) {
    if (line === '' || line.startsWith(':')) continue;
    const colon = line.indexOf(':');
    const name = colon === -1 ? line : line.slice(0, colon);
    const value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '');
    if (name === 'event') event = value;
    else if (name === 'data') data.push(value);
    else if (name === 'id') id = value;
  }
  if (data.length === 0 && event === 'message') return undefined;
  return { event, data: data.join('\n'), ...(id !== undefined ? { id } : {}) };
}

/** Events shown by default: inbound and outbound messages, receipts, failures and connection state. */
export const DEFAULT_TAIL_EVENTS: ReadonlySet<string> = new Set([
  'connected', 'resync_required', 'new_message', 'message_status', 'message_delivery_failed', 'state_change',
  'transport_alert', 'transport_alert_resolved',
]);

function field(data: unknown, key: string): string | undefined {
  if (!data || typeof data !== 'object') return undefined;
  const value: unknown = Reflect.get(data, key);
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' ? String(value) : undefined;
}

/** One line per event, without message text or pairing material. */
export function formatTailEvent(event: SseEvent): string {
  let data: unknown;
  try {
    data = event.data ? JSON.parse(event.data) : undefined;
  } catch {
    data = undefined;
  }
  const parts: string[] = [event.event];
  const add = (label: string, value: string | undefined) => {
    if (value !== undefined && value !== '') parts.push(`${label}=${value}`);
  };
  switch (event.event) {
    case 'new_message':
      add('chat', field(data, 'chatId'));
      add('message', field(data, 'id'));
      parts.push(field(data, 'isFromMe') === 'true' ? 'outbound' : 'inbound');
      break;
    case 'message_status':
    case 'message_delivery_failed':
      add('chat', field(data, 'chatId'));
      add('message', field(data, 'messageId'));
      add('status', field(data, 'status'));
      break;
    case 'state_change':
      // The state object can carry the QR payload and the pairing code; only the state name leaves.
      add('state', field(data, 'state'));
      break;
    case 'resync_required':
      add('reason', field(data, 'reason'));
      break;
    default:
      break;
  }
  if (event.id) parts.push(`(id ${event.id})`);
  return parts.join(' ');
}

export interface TailOptions {
  address: string;
  token?: string;
  since?: string;
  all?: boolean;
  write: (line: string) => void;
  /** #1055: raw event hook for NDJSON watch + cursor tracking. */
  onEvent?: (event: SseEvent) => void;
  fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
  signal?: AbortSignal;
}

/** Tails until the stream ends. Resolves with an operator-facing error, or undefined when it ended cleanly. */
export async function tailEvents(options: TailOptions): Promise<string | undefined> {
  const fetchImpl = options.fetchImpl ?? ((url: string, init: RequestInit) => fetch(url, init));
  const headers: Record<string, string> = { accept: 'text/event-stream' };
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  if (options.since) headers['last-event-id'] = options.since;
  let response: Response;
  try {
    response = await fetchImpl(`http://${options.address}/api/events`, {
      headers, redirect: 'error', ...(options.signal ? { signal: options.signal } : {}),
    });
  } catch {
    return `No agent answered at ${options.address}. Start it, or set PORT/HOST to where it listens.`;
  }
  if (response.status === 401 || response.status === 403) {
    return 'The agent refused the event stream. Set AGENT_DASHBOARD_TOKEN to the dashboard token in this shell or .env.';
  }
  if (!response.ok || !response.body) return `The agent answered ${response.status} for its event stream.`;
  const parser = new SseParser();
  const decoder = new TextDecoder();
  const reader = response.body.getReader();
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      for (const event of parser.push(decoder.decode(chunk.value, { stream: true }))) {
        if (options.all || DEFAULT_TAIL_EVENTS.has(event.event)) {
          options.onEvent?.(event);
          options.write(formatTailEvent(event));
        }
      }
    }
  } catch (error) {
    if (options.signal?.aborted) return undefined;
    return `The event stream broke: ${error instanceof Error ? error.message : String(error)}`;
  } finally {
    reader.releaseLock();
  }
  return undefined;
}
