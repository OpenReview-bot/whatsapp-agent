/**
 * #332: a multi-bubble reply belongs to the turn that produced it. While its bubbles are going out,
 * the customer may write again; the rest of the old reply then talks over them. This walks the batch
 * one bubble at a time and, before every bubble after the first, asks whether a newer inbound message
 * has arrived. If one has, the remaining bubbles are withdrawn from the ledger as `superseded` so they
 * are never sent, and the caller can start the next turn with a history that shows what did go out.
 *
 * The first bubble is never withdrawn: its typing already started and it answers the message the turn
 * was working on.
 */
/** Only what this loop needs from an intent; the ledger owns everything else. */
export interface DeliverableIntent {
  id: string;
  state: string;
}

export interface BubbleDeliveryDeps {
  dispatch: (intentId: string) => Promise<{ intent: DeliverableIntent }>;
  /** Withdraw a bubble that was never dispatched. */
  supersede: (intentId: string, reason: string) => void;
  /** The newest inbound message time on the chat, or 0 when there is none. */
  latestInboundAt: () => number;
  /** When the message this reply answers arrived. */
  answeredAt: number;
  onAccepted?: (intentId: string) => void;
  /** Owner setting; 'never' keeps every bubble as it is today. */
  cancelOnNewMessage?: 'remaining_bubbles' | 'never';
}

export interface BubbleDeliveryResult {
  sent: string[];
  superseded: string[];
  stoppedAt?: string;
}

const SENT = new Set(['accepted', 'delivered', 'read']);

export async function deliverBubbles(
  batch: ReadonlyArray<{ intent: DeliverableIntent }>,
  deps: BubbleDeliveryDeps,
): Promise<BubbleDeliveryResult> {
  const sent: string[] = [];
  const superseded: string[] = [];
  for (const [index, part] of batch.entries()) {
    if (index > 0 && deps.cancelOnNewMessage !== 'never' && deps.latestInboundAt() > deps.answeredAt) {
      // The customer moved on: withdraw everything that has not been dispatched yet.
      for (const rest of batch.slice(index)) {
        deps.supersede(rest.intent.id, 'superseded_by_newer_inbound');
        superseded.push(rest.intent.id);
      }
      return { sent, superseded, stoppedAt: 'superseded_by_newer_inbound' };
    }
    const result = await deps.dispatch(part.intent.id);
    if (!SENT.has(result.intent.state)) {
      return { sent, superseded, stoppedAt: result.intent.state };
    }
    sent.push(part.intent.id);
    deps.onAccepted?.(part.intent.id);
  }
  return { sent, superseded };
}
