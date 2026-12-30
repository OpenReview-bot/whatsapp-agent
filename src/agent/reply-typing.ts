import type { ChatMessage } from '../domain/types';

/** #986: shows "typing" to a customer while their reply is still being generated. */

export interface ChatPresencePort {
  sendChatPresence(chatId: string, state: 'composing' | 'paused'): Promise<void>;
}

export interface ReplyTyping {
  /** Clears "typing". Safe to call more than once; only the first call sends anything. */
  stop(): Promise<void>;
}

export interface ReplyTypingDeps {
  readonly transportMode: string;
  readonly whatsappClient: ChatPresencePort | undefined;
  readonly memoryStore: { getChat(chatId: string): { agentMode?: string } | undefined };
}

export interface ReplyTypingTimers {
  /** WhatsApp drops "typing" after roughly 10 to 25 seconds, so it is sent again on this interval. */
  refreshMs?: number;
  /** A turn that outlives this stops showing "typing" on its own, so a stuck turn never types forever. */
  maxMs?: number;
  /** Runs fn every ms until the returned function is called. */
  every?: (fn: () => void, ms: number) => () => void;
  now?: () => number;
}

const DEFAULT_REFRESH_MS = 8_000;
const DEFAULT_MAX_MS = 120_000;

function everyInterval(fn: () => void, ms: number): () => void {
  const handle = setInterval(fn, ms);
  return () => clearInterval(handle);
}

/**
 * Starts "typing" for a reply turn when one will go out automatically: Baileys only (the Cloud
 * API has no presence), never in a group, and only for an autopilot chat, so a customer is not
 * told someone is typing in a chat where nobody will answer on their own. No reply text is
 * shown before it is checked; this only sends the presence signal.
 */
export function startReplyTyping(deps: ReplyTypingDeps, message: Pick<ChatMessage, 'chatId'>, timers: ReplyTypingTimers = {}): ReplyTyping | undefined {
  const port = deps.whatsappClient;
  if (deps.transportMode !== 'baileys' || !port) return undefined;
  if (message.chatId.endsWith('@g.us')) return undefined;
  if ((deps.memoryStore.getChat(message.chatId)?.agentMode ?? 'autopilot') !== 'autopilot') return undefined;
  const every = timers.every ?? everyInterval;
  const now = timers.now ?? Date.now;
  const startedAt = now();
  const maxMs = timers.maxMs ?? DEFAULT_MAX_MS;
  let stopped = false;
  const send = (state: 'composing' | 'paused'): Promise<void> => port.sendChatPresence(message.chatId, state);
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    cancel();
    await send('paused');
  };
  const cancel = every(() => {
    if (now() - startedAt >= maxMs) { void stop(); return; }
    void send('composing');
  }, timers.refreshMs ?? DEFAULT_REFRESH_MS);
  void send('composing');
  return { stop };
}

/**
 * #508: with an owner reply delay the reply is scheduled for later, so "typing" shown while the
 * model works would stop and leave the customer looking at silence for up to the whole range.
 * The planned typing wait right before the first bubble shows "typing" instead.
 */
export function replyDelayDefersTyping(persona: { replyDelayMaxSeconds?: number }): boolean {
  return (persona.replyDelayMaxSeconds ?? 0) > 0;
}
