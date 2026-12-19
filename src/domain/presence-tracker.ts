/**
 * #496: the customer's live typing state, fed by Baileys presence updates.
 *
 * Presence is ephemeral by design: it is never persisted, a typing state
 * expires on its own so a stuck indicator can never stall a reply, and the
 * map is bounded with O(1) eviction (FL-050). The burst accumulator and the
 * send path consult it to hold a reply while the customer is mid-thought.
 */
export type ContactPresence = 'available' | 'unavailable' | 'composing' | 'recording' | 'paused';

/** A composing/recording state older than this reads as finished typing. */
export const PRESENCE_TYPING_TTL_MS = 12_000;
const DEFAULT_MAX_ENTRIES = 512;

interface PresenceEntry {
  presence: ContactPresence;
  atMs: number;
}

export class PresenceTracker {
  private readonly entries = new Map<string, PresenceEntry>();

  constructor(private readonly maxEntries: number = DEFAULT_MAX_ENTRIES) {}

  /**
   * Records one presence update. Returns true when the chat's presence value
   * changed, so callers emit catalog events on transitions, not on repeats.
   */
  record(chatId: string, presence: ContactPresence, atMs: number): boolean {
    const previous = this.entries.get(chatId);
    const changed = previous?.presence !== presence;
    if (!previous && this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    // Re-insert so eviction order follows recency, not first sighting.
    this.entries.delete(chatId);
    this.entries.set(chatId, { presence, atMs });
    return changed;
  }

  /** True while the customer is composing or recording, inside the TTL. */
  isTyping(chatId: string, nowMs: number): boolean {
    const entry = this.entries.get(chatId);
    if (!entry) return false;
    if (entry.presence !== 'composing' && entry.presence !== 'recording') return false;
    return nowMs - entry.atMs <= PRESENCE_TYPING_TTL_MS;
  }

  presenceOf(chatId: string): ContactPresence | undefined {
    return this.entries.get(chatId)?.presence;
  }

  get size(): number {
    return this.entries.size;
  }
}
