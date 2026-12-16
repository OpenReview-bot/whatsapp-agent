/**
 * #331: one timeline for a reply, planned once per turn instead of growing a wait per feature. The plan
 * says when the inbound is marked read, how long to think before the first bubble, and how long each
 * bubble shows "composing", all inside the owner's ceiling.
 *
 * The plan is pure and seeded by its inputs only: delivery executes it, the tests pin it.
 */
export interface PacingSettings {
  /** Typing speed the indicator imitates. */
  charsPerSecond: number;
  /** The whole plan never runs longer than this; typing time shrinks first when it binds. */
  maxReplyLatencyMs: number;
  /** Mark the inbound message read before the first indicator, when the owner wants receipts. */
  readReceipts: boolean;
  /** Off skips the think and typing waits but keeps the read receipt. */
  simulateTypingDelay: boolean;
}

export const DEFAULT_PACING: PacingSettings = {
  charsPerSecond: 28,
  maxReplyLatencyMs: 12_000,
  readReceipts: true,
  simulateTypingDelay: true
};

export interface PacingBubble {
  /** Time the indicator runs before this bubble is sent. */
  typingMs: number;
  /** Pause after the bubble, before the next indicator. */
  gapMs: number;
}

export interface PacingPlan {
  /** When to mark the inbound read, counted from the start of the plan. -1 when receipts are off. */
  readAtMs: number;
  /** Pause before the first bubble, already net of the time the model spent. */
  thinkMs: number;
  bubbles: PacingBubble[];
  /** readAtMs (when set) plus think plus every bubble and gap. */
  totalMs: number;
}

export interface PacingInput {
  inboundChars: number;
  bubbles: ReadonlyArray<{ chars: number }>;
  /** Time already spent since the burst closed, which counts toward the think pause. */
  elapsedSinceBurstMs: number;
  settings?: Partial<PacingSettings>;
}

const MIN_THINK_MS = 500;
const MAX_THINK_MS = 2000;
const MS_PER_INBOUND_CHAR = 10;
const MIN_TYPING_MS = 800;
const MAX_TYPING_MS = 6000;
const GAP_MS = 250;

const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(high, value));

/**
 * The timeline for this turn. A slow model turn spends the think pause, so a customer does not wait for
 * both; a long reply types longer, up to the per-bubble bound; and the whole thing is cut to the ceiling
 * by shrinking typing first, because the customer noticing a cut indicator is worse than a short one.
 */
/** The typing wait for each bubble, in order, ready for the send path. */
export function pacingDelays(bubbles: ReadonlyArray<unknown>, plan: PacingPlan): number[] {
  return bubbles.map((_, index) => plan.bubbles[index]?.typingMs ?? 0);
}

export function planPacing(input: PacingInput): PacingPlan {
  // A caller that holds only some of the settings leaves the rest at their defaults; a spread would let
  // an explicit undefined overwrite a default with nothing.
  const settings: PacingSettings = {
    charsPerSecond: input.settings?.charsPerSecond ?? DEFAULT_PACING.charsPerSecond,
    maxReplyLatencyMs: input.settings?.maxReplyLatencyMs ?? DEFAULT_PACING.maxReplyLatencyMs,
    readReceipts: input.settings?.readReceipts ?? DEFAULT_PACING.readReceipts,
    simulateTypingDelay: input.settings?.simulateTypingDelay ?? DEFAULT_PACING.simulateTypingDelay
  };
  const readAtMs = settings.readReceipts ? 0 : -1;
  if (!settings.simulateTypingDelay) {
    return { readAtMs, thinkMs: 0, bubbles: input.bubbles.map(() => ({ typingMs: 0, gapMs: 0 })), totalMs: 0 };
  }

  const wanted = clamp(input.inboundChars * MS_PER_INBOUND_CHAR, MIN_THINK_MS, MAX_THINK_MS);
  const elapsed = Math.max(0, input.elapsedSinceBurstMs);
  const remaining = Math.max(0, Math.floor(settings.maxReplyLatencyMs - elapsed));
  const thinkMs = Math.min(remaining, Math.max(0, wanted - elapsed));
  const msPerChar = 1000 / Math.max(1, settings.charsPerSecond);
  const bubbles: PacingBubble[] = input.bubbles.map((bubble, index) => ({
    typingMs: clamp(Math.round(bubble.chars * msPerChar), MIN_TYPING_MS, MAX_TYPING_MS),
    gapMs: index === input.bubbles.length - 1 ? 0 : GAP_MS
  }));

  const available = Math.max(0, remaining - thinkMs);
  const typingTotal = bubbles.reduce((total, bubble) => total + bubble.typingMs, 0);
  const gapTotal = bubbles.reduce((total, bubble) => total + bubble.gapMs, 0);
  const typingBudget = Math.max(0, available - gapTotal);
  const scale = typingTotal > 0 ? Math.min(1, typingBudget / typingTotal) : 0;
  // Floor rather than round to prevent cumulative rounding above the latency ceiling.
  let gapBudget = available;
  for (const bubble of bubbles) {
    bubble.typingMs = Math.floor(bubble.typingMs * scale);
    bubble.gapMs = Math.min(bubble.gapMs, gapBudget);
    gapBudget -= bubble.gapMs;
  }

  const totalMs = bubbles.reduce((total, bubble) => total + bubble.typingMs + bubble.gapMs, thinkMs);
  return { readAtMs, thinkMs, bubbles, totalMs };
}
