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
  supersede: (intentId: string, reason: string) => boolean;
  onAccepted?: (intentId: string) => void;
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
    const result = await deps.dispatch(part.intent.id);
    if (result.intent.state === 'superseded') {
      superseded.push(part.intent.id);
      for (const rest of batch.slice(index + 1)) {
        if (deps.supersede(rest.intent.id, 'superseded_by_newer_inbound')) superseded.push(rest.intent.id);
      }
      return { sent, superseded, stoppedAt: 'superseded_by_newer_inbound' };
    }
    if (!SENT.has(result.intent.state)) return { sent, superseded, stoppedAt: result.intent.state };
    sent.push(part.intent.id);
    deps.onAccepted?.(part.intent.id);
  }
  return { sent, superseded };
}
