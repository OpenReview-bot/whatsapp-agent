import { describe, expect, it } from 'bun:test';
import { deliverBubbles } from '../src/domain/bubble-delivery';
import type { DeliverableIntent } from '../src/domain/bubble-delivery';

// #332: while a multi-bubble reply is going out, a new customer message makes the rest of it
// pointless. The bubbles that have not been dispatched must be withdrawn, never sent, and the ones
// that went out stay.


function intent(id: string): { intent: DeliverableIntent } {
  return { intent: { id, state: 'queued' } };
}

function harness(options: { states?: string[]; newInboundAfter?: number; ownerKeeps?: boolean } = {}) {
  const sent: string[] = [];
  const superseded: string[] = [];
  let inbound = 0;
  let dispatches = 0;
  const states = options.states ?? [];
  return {
    sent,
    superseded,
    arrive: () => { inbound += 1; },
    deps: {
      dispatch: async (intentId: string) => {
        dispatches += 1;
        // The customer writes while the first bubble is going out.
        const state = dispatches > 1 && inbound > 0 && !options.ownerKeeps
          ? 'superseded' : states[dispatches - 1] ?? 'accepted';
        if (options.newInboundAfter !== undefined && dispatches === options.newInboundAfter) inbound += 1;
        if (state === 'superseded') superseded.push(intentId);
        if (state === 'accepted') sent.push(intentId);
        return { intent: { id: intentId, state } };
      },
      supersede: (intentId: string) => { superseded.push(intentId); return true; },
    },
  };
}

const batch = [intent('b1'), intent('b2'), intent('b3')];

describe('turn-taking during delivery (#332)', () => {
  it('withdraws the remaining bubbles when the customer writes mid-delivery', async () => {
    const h = harness({ newInboundAfter: 1 });

    const result = await deliverBubbles(batch, h.deps);

    expect(h.sent).toEqual(['b1']);
    expect(h.superseded).toEqual(['b2', 'b3']);
    expect(result.stoppedAt).toBe('superseded_by_newer_inbound');
    expect(result.sent).toEqual(['b1']);
    expect(result.superseded).toEqual(['b2', 'b3']);
  });

  it('never withdraws the first bubble, even when the customer writes before it is dispatched', async () => {
    const h = harness();
    // The customer writes before the first bubble goes out: bubble 1 still answers them, the rest stop.
    h.arrive();

    const result = await deliverBubbles(batch, h.deps);

    expect(result.sent).toEqual(['b1']);
    expect(h.superseded).toEqual(['b2', 'b3']);
  });

  it('sends every bubble as before when nothing new arrives', async () => {
    const h = harness();

    const result = await deliverBubbles(batch, h.deps);

    expect(result.sent).toEqual(['b1', 'b2', 'b3']);
    expect(h.superseded).toEqual([]);
    expect(result.stoppedAt).toBeUndefined();
  });

  it('keeps every bubble when the owner set cancelOnNewMessage to never', async () => {
    const h = harness({ newInboundAfter: 1, ownerKeeps: true });

    const result = await deliverBubbles(batch, h.deps);

    expect(result.sent).toEqual(['b1', 'b2', 'b3']);
    expect(h.superseded).toEqual([]);
  });

  it('stops and withdraws nothing when a send is not accepted, so a queued bubble is not lost silently', async () => {
    const h = harness({ states: ['accepted', 'uncertain'] });

    const result = await deliverBubbles(batch, h.deps);

    expect(result.sent).toEqual(['b1']);
    expect(result.stoppedAt).toBe('uncertain');
    expect(h.superseded).toEqual([]);
  });

  it('is unchanged for a single-bubble reply', async () => {
    const h = harness();

    const result = await deliverBubbles([intent('only')], h.deps);

    expect(result.sent).toEqual(['only']);
    expect(h.superseded).toEqual([]);
  });
});
