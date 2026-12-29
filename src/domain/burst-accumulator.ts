import type { ChatMessage, QuotedMessageInfo } from './types';
import type { InteractiveSelection } from './interactive-message';
import { describeError, hashChatId, logEvent } from '../observability/safe-log';

export interface FusedBurst {
  chatId: string;
  messages: ChatMessage[];
  fusedText: string;
  sender: string;
  senderName?: string;
  timestamp: number;
  lastMessageId: string;
  quotedMessage?: QuotedMessageInfo;
  replyToId?: string;
  /** #418: the newest tap resolution in the burst, so a tap turn stays deterministic. */
  interactiveSelection?: ChatMessage['interactiveSelection'];
}

export interface BurstAccumulatorOptions {
  windowMs?: number;
  debounceMs?: number;
  maxBurstMessages?: number;
  maxWaitMs?: number;
  onBurst?: (burst: FusedBurst) => Promise<void> | void;
  onFlush?: (burst: FusedBurst) => Promise<void> | void;
  /**
   * #496: while the customer is typing, the flush waits for the thought to
   * finish instead of answering half of it. Bounded by maxTypingDeferMs so
   * a stuck presence never stalls the turn.
   */
  typingProbe?: (chatId: string) => boolean;
  maxTypingDeferMs?: number;
  /**
   * #959: while every buffered message is media without a caption (a photo album, a receipt
   * shot), wait this long for the caption or the next photo instead of the normal window, so the
   * album becomes one turn. 0 (the default) keeps today's window for every message.
   */
  mediaHoldMs?: number;
}

const CAPTIONABLE_MEDIA = new Set<ChatMessage['type']>(['image', 'video', 'document', 'sticker']);
// The exact text both transports write for media with no caption (baileys-inbound-parser.ts,
// meta-inbound-media.ts). A caption the customer typed in brackets is still their words.
const PLACEHOLDERS: Partial<Record<ChatMessage['type'], string>> = {
  image: '📷 [صورة]', video: '🎥 [فيديو]', sticker: '🏷️ [ملصق]',
};
const DOCUMENT_PLACEHOLDER_START = '📄 [ملف: ';

/** #959: how long an uncaptioned media burst waits; off unless WA_MEDIA_BURST_COALESCING is on. */
export const MEDIA_BURST_HOLD_MS = 15_000;
export function mediaBurstHoldMs(env: Readonly<Record<string, string | undefined>>): number {
  const value = env.WA_MEDIA_BURST_COALESCING;
  return value === '1' || value === 'true' ? MEDIA_BURST_HOLD_MS : 0;
}

/** #959: a photo, video, file or sticker the customer sent without any words of their own. */
export function isUncaptionedMedia(message: Pick<ChatMessage, 'type' | 'text'>): boolean {
  if (!CAPTIONABLE_MEDIA.has(message.type)) return false;
  const text = message.text?.trim() ?? '';
  if (text === '') return true;
  // A file name may hold brackets of its own, so only the start and the closing bracket count.
  if (message.type === 'document') return text.startsWith(DOCUMENT_PLACEHOLDER_START) && text.endsWith(']');
  return text === PLACEHOLDERS[message.type];
}

export interface DrainOptions {
  /** Upper bound on how long drain waits for already-started callbacks. */
  deadlineMs?: number;
}

export interface DrainResult {
  /** True when every buffered burst was flushed and every started callback finished. */
  completed: boolean;
  /** Chats whose callback was still running when the deadline elapsed. */
  inFlightChats: string[];
}

export class BurstAccumulator {
  private windowMs: number;
  private maxBurstMessages: number;
  private onBurstCallback: (burst: FusedBurst) => Promise<void> | void;
  private typingProbe?: (chatId: string) => boolean;
  private maxTypingDeferMs: number;
  private mediaHoldMs: number;
  private buffers = new Map<string, ChatMessage[]>();
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private typingDeferredMs = new Map<string, number>();
  /** #959: when a media-only burst must flush, set by its first message and never pushed back. */
  private mediaHoldDeadlines = new Map<string, number>();
  private inFlight = new Map<Promise<void>, string>();
  private intakeStopped = false;

  constructor(options: BurstAccumulatorOptions) {
    this.windowMs = options.windowMs ?? options.debounceMs ?? 2000;
    this.maxBurstMessages = options.maxBurstMessages ?? 6;
    this.onBurstCallback = options.onBurst ?? options.onFlush ?? (() => {});
    this.typingProbe = options.typingProbe;
    this.maxTypingDeferMs = options.maxTypingDeferMs ?? 8_000;
    this.mediaHoldMs = Math.max(0, options.mediaHoldMs ?? 0);
  }

  /**
   * Pushes a new inbound message into the chat's burst window.
   * Returns false when intake has been stopped (shutdown in progress): the
   * caller keeps ownership of the message's durable job and a later recovery
   * pass will drive it, so rejecting here never loses work.
   */
  push(msg: ChatMessage): boolean {
    if (this.intakeStopped) return false;
    const chatId = msg.chatId;
    const current = this.buffers.get(chatId) ?? [];
    current.push(msg);
    this.buffers.set(chatId, current);

    // Cancel existing debounce timer for this chat
    if (this.timers.has(chatId)) {
      clearTimeout(this.timers.get(chatId));
      this.timers.delete(chatId);
    }

    // If buffer reaches max messages, flush immediately
    if (current.length >= this.maxBurstMessages) {
      void this.flush(chatId);
      return true;
    }

    this.armTimer(chatId);
    return true;
  }

  /**
   * Arms the debounce timer. When it fires while the customer is still
   * typing (#496), the flush waits one more window at a time until typing
   * clears or the deferral cap is spent; a fresh message resets the budget
   * through the normal debounce path.
   */
  private armTimer(chatId: string, typingRetry = false): void {
    const timer = setTimeout(() => {
      this.timers.delete(chatId);
      const deferred = this.typingDeferredMs.get(chatId) ?? 0;
      if (this.typingProbe?.(chatId) && deferred < this.maxTypingDeferMs &&
          (this.buffers.get(chatId)?.length ?? 0) > 0) {
        this.typingDeferredMs.set(chatId, deferred + this.windowMs);
        this.armTimer(chatId, true);
        return;
      }
      this.typingDeferredMs.delete(chatId);
      void this.flush(chatId);
    }, typingRetry ? this.windowMs : this.waitFor(chatId));
    this.timers.set(chatId, timer);
  }

  /**
   * #959: a media-only burst waits until a deadline fixed by its first message, so later photos
   * and typing retries never stretch it past the durable claim of the first job. Any message with
   * words of its own ends the hold and the normal window applies.
   */
  private waitFor(chatId: string): number {
    const buffered = this.buffers.get(chatId) ?? [];
    if (this.mediaHoldMs <= this.windowMs || buffered.length === 0 || !buffered.every(isUncaptionedMedia)) {
      this.mediaHoldDeadlines.delete(chatId);
      return this.windowMs;
    }
    const now = Date.now();
    const deadline = this.mediaHoldDeadlines.get(chatId) ?? now + this.mediaHoldMs;
    this.mediaHoldDeadlines.set(chatId, deadline);
    return Math.max(0, deadline - now);
  }

  /** Stops accepting new messages. Buffered and in-flight work is unaffected. */
  stopIntake(): void {
    this.intakeStopped = true;
  }

  /** Number of debounce timers still armed (observability for shutdown). */
  get timerCount(): number {
    return this.timers.size;
  }

  /** Number of callbacks currently running (observability for shutdown). */
  get inFlightCount(): number {
    return this.inFlight.size;
  }

  /** Chats with a callback currently running. */
  get inFlightChats(): string[] {
    return Array.from(new Set(this.inFlight.values()));
  }

  /**
   * Flushes and delivers the accumulated burst for a chat
   */
  async flush(chatId: string): Promise<FusedBurst | null> {
    if (this.timers.has(chatId)) {
      clearTimeout(this.timers.get(chatId));
      this.timers.delete(chatId);
    }
    this.typingDeferredMs.delete(chatId);
    this.mediaHoldDeadlines.delete(chatId);

    const messages = this.buffers.get(chatId);
    if (!messages || messages.length === 0) {
      this.buffers.delete(chatId);
      return null;
    }

    this.buffers.delete(chatId);

    // Combine texts into one coherent multi-line turn
    const textLines = messages
      .map((m) => m.text?.trim())
      .filter((t) => Boolean(t) && t !== '[رسالة]');

    const fusedText = textLines.join('\n');
    const lastMsg = messages[messages.length - 1];
    if (!lastMsg) return null;

    // Preserve any quoted message found in the burst (preferring the latest)
    let quotedMessage: QuotedMessageInfo | undefined = undefined;
    let replyToId: string | undefined = undefined;

    for (let i = messages.length - 1; i >= 0; i--) {
      const candidate = messages[i];
      if (!candidate) continue;
      if (candidate.quotedMessage) {
        quotedMessage = candidate.quotedMessage;
        replyToId = candidate.replyToId || quotedMessage?.id;
        break;
      } else if (candidate.replyToId) {
        replyToId = candidate.replyToId;
        break;
      }
    }

    // #418: the newest tap in the burst is the selection this turn answers.
    let interactiveSelection: InteractiveSelection | undefined;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const selection = messages[i]?.interactiveSelection;
      if (selection) {
        interactiveSelection = selection;
        break;
      }
    }

    const burst: FusedBurst = {
      chatId,
      messages,
      fusedText: fusedText || lastMsg.text,
      sender: lastMsg.sender,
      senderName: lastMsg.senderName,
      timestamp: lastMsg.timestamp,
      lastMessageId: lastMsg.id,
      quotedMessage,
      replyToId,
      ...(interactiveSelection ? { interactiveSelection } : {})
    };

    const callback = (async () => {
      try {
        await this.onBurstCallback(burst);
      } catch (err: unknown) {
        logEvent('error', 'burst_callback_error', { chat: hashChatId(chatId), error: describeError(err) });
      }
    })();
    this.inFlight.set(callback, chatId);
    try {
      await callback;
    } finally {
      this.inFlight.delete(callback);
    }

    return burst;
  }

  /**
   * Returns whether a chat has messages currently accumulating
   */
  hasPending(chatId: string): boolean {
    return (this.buffers.get(chatId)?.length ?? 0) > 0;
  }

  /**
   * Flushes every buffered burst, then waits for callbacks that were already
   * running (including ones started before this call) until they finish or
   * the deadline elapses. Idempotent: a second call while the first is still
   * settling observes the same in-flight set.
   */
  async drain(options: DrainOptions = {}): Promise<DrainResult> {
    // Start every pending flush concurrently; flush registers its callback in
    // the in-flight set synchronously before its first await, so by the time
    // these promises exist the tracking below observes every started callback,
    // including ones started before this drain call.
    const chatIds = Array.from(this.buffers.keys());
    const flushes = chatIds.map((chatId) => this.flush(chatId));
    const allSettled = Promise.allSettled(flushes);

    let timedOut = false;
    if (options.deadlineMs === undefined) {
      await allSettled;
    } else {
      const deadline = new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), options.deadlineMs));
      timedOut = (await Promise.race([allSettled.then(() => 'done' as const), deadline])) === 'timeout';
    }

    const inFlightChats = timedOut ? this.inFlightChats : [];
    this.destroy();
    return { completed: !timedOut, inFlightChats };
  }

  /**
   * Cleans all active timers
   */
  destroy() {
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
    this.typingDeferredMs.clear();
    this.mediaHoldDeadlines.clear();
    this.buffers.clear();
  }
}
