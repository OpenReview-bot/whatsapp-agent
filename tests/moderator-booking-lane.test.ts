import { afterEach, describe, expect, it } from 'bun:test';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { parseModeratorDecision } from '../src/ai/moderator-decision';
import { bookingSelectionId } from '../src/agenda/booking-intent';
import type { BookingLanePort } from '../src/domain/booking-lane';
import { MemoryStore } from '../src/domain/memory-store';
import type { ChatMessage, PolicyConfig } from '../src/domain/types';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

// #461 remainder: the moderator booking lane. Booking intent is detected in
// code (system intent booking_request), slots are offered as interactive
// choices from verified availability only, and a tap holds then confirms
// through the agenda. The model may only name a service id; it never invents
// a time. False-positive text and stale taps book nothing.

const stores: MemoryStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

const CHAT = '201000000461@s.whatsapp.net';
const OFFER_ID = '123e4567-e89b-12d3-a456-426614174000';
const SLOT = Date.parse('2026-12-21T09:00:00Z');

function fakePort(overrides: Partial<BookingLanePort> = {}): BookingLanePort & { calls: string[] } {
  const calls: string[] = [];
  const port: BookingLanePort & { calls: string[] } = {
    calls,
    services: () => [{ serviceId: 'consult', providerId: 'p1', durationMin: 30, timeZone: 'UTC' }],
    offerSlots: async () => {
      calls.push('offer');
      return { status: 'offered', offerId: OFFER_ID, slots: [{ startMs: SLOT, endMs: SLOT + 1800_000 }], timeZone: 'UTC' };
    },
    liveOffer: () => undefined,
    claimSlot: async () => {
      calls.push('claim');
      return { status: 'held', appointmentId: 'appt-1', holdExpiresAtMs: Date.now() + 900_000, startMs: SLOT, timeZone: 'UTC' };
    },
    confirmHold: async () => {
      calls.push('confirm');
      return { status: 'confirmed', startMs: SLOT, timeZone: 'UTC' };
    },
    releaseHold: async () => {
      calls.push('release');
      return { status: 'released' };
    },
    joinWaitlist: async () => {
      calls.push('waitlist');
      return { status: 'joined' };
    },
    nextAppointment: () => undefined,
    cancelAppointment: async () => {
      calls.push('cancel');
      return { status: 'cancelled' };
    },
    isOptedOut: () => false,
    ...overrides,
  };
  return port;
}

interface TurnOptions {
  port?: BookingLanePort;
  modelReply?: Record<string, unknown>;
  mode?: 'autopilot' | 'copilot' | 'human';
  policy?: PolicyConfig;
  selection?: ChatMessage['interactiveSelection'];
}

async function turn(text: string, options: TurnOptions = {}) {
  const memory = new MemoryStore({ dbPath: ':memory:' });
  stores.push(memory);
  let modelCalls = 0;
  const gemini = {
    generateContent: async () => {
      modelCalls += 1;
      return {
        text: JSON.stringify(options.modelReply ?? {
          action: 'reply', intent: 'general_faq', replyText: 'أهلاً بيك', reasoning: 'r', confidence: 0.95,
        }),
      };
    },
  };
  const agent = new ModeratorAgent(llmProviderFromGeminiStub(gemini), memory, {
    brandId: 'default',
    persona: { language: 'ar-EG' },
    policy: options.policy,
    router: async () => ({ selectedModel: 'gemini-4-argon', tier: 'standard', confidence: 0, routerLatencyMs: 0, reason: 'test' }),
  });
  if (options.port) agent.setBookingLane(options.port);
  const message: ChatMessage = {
    id: 'm-461', chatId: CHAT, sender: CHAT, text, timestamp: Date.now(),
    isFromMe: false, type: 'text',
    ...(options.selection ? { interactiveSelection: options.selection } : {}),
  };
  memory.addMessage(message);
  memory.setChatMode(CHAT, options.mode ?? 'autopilot');
  const result = await agent.processInboundMessage(message);
  return { ...result, modelCalls, memory };
}

describe('moderator booking lane (#461)', () => {
  it('a booking request offers verified slots as interactive choices with no model call', async () => {
    const port = fakePort();
    const result = await turn('عايز احجز موعد', { port });
    expect(result.modelCalls).toBe(0);
    expect(result.decision.intent).toBe('booking_request');
    expect(result.decision.action).toBe('reply');
    expect(result.shouldSendImmediately).toBe(true);
    expect(result.decision.interactive?.kind).toBe('buttons');
    expect(result.decision.booking).toMatchObject({ kind: 'offer', offerId: OFFER_ID });
    expect(port.calls).toEqual(['offer']);
  });

  it('false-positive text never reaches the booking lane', async () => {
    const port = fakePort();
    const result = await turn('انا حجزت امبارح خلاص شكرا', { port });
    expect(port.calls).toEqual([]);
    expect(result.decision.intent).not.toBe('booking_request');
  });

  it('without a booking port the turn follows the ordinary model path', async () => {
    const result = await turn('عايز احجز موعد');
    expect(result.modelCalls).toBeGreaterThan(0);
    expect(result.decision.intent).not.toBe('booking_request');
  });

  it('copilot holds the offer as a draft carrying the interactive payload', async () => {
    const port = fakePort();
    const result = await turn('عايز احجز موعد', { port, mode: 'copilot' });
    expect(result.shouldSendImmediately).toBe(false);
    expect(result.draftCreated?.interactive?.kind).toBe('buttons');
    expect(result.decision.intent).toBe('booking_request');
  });

  it('human mode holds the turn and creates no offer', async () => {
    const port = fakePort();
    const result = await turn('عايز احجز موعد', { port, mode: 'human' });
    expect(result.shouldSendImmediately).toBe(false);
    expect(port.calls).toEqual([]);
    expect(result.decision.booking).toMatchObject({ kind: 'held' });
  });

  it('an opted-out chat stands the lane down to the model path', async () => {
    const port = fakePort({ isOptedOut: () => true });
    const result = await turn('عايز احجز موعد', { port });
    expect(port.calls).toEqual([]);
    expect(result.modelCalls).toBeGreaterThan(0);
  });

  it('sync-stale availability offers nothing and says the owner will confirm', async () => {
    const port = fakePort({ offerSlots: async () => ({ status: 'sync_stale' }) });
    const result = await turn('عايز احجز موعد', { port });
    expect(result.decision.intent).toBe('booking_request');
    expect(result.decision.interactive).toBeUndefined();
    expect(result.decision.replyText).toContain('هيأكد');
    expect(result.decision.booking).toMatchObject({ kind: 'unverified' });
  });

  it('no free slots offers the waitlist instead of inventing a time', async () => {
    const port = fakePort({ offerSlots: async () => ({ status: 'no_slots' }) });
    const result = await turn('عايز احجز موعد', { port });
    expect(result.decision.interactive?.kind).toBe('buttons');
    expect(result.decision.booking).toMatchObject({ kind: 'waitlist_offer' });
  });

  it('a matched slot tap holds the slot and asks for confirmation with buttons', async () => {
    const port = fakePort();
    const result = await turn('الاثنين 09:00', {
      port,
      selection: {
        status: 'matched', tapKind: 'button_reply', selectedId: bookingSelectionId.slot(OFFER_ID, SLOT),
        selectedTitle: 'الاثنين 09:00', promptMessageId: 'wamid.P1', promptIntentId: 'intent-1',
      },
    });
    expect(result.modelCalls).toBe(0);
    expect(port.calls).toEqual(['claim']);
    expect(result.decision.intent).toBe('booking_request');
    expect(result.decision.interactive?.kind).toBe('buttons');
    expect(result.decision.booking).toMatchObject({ kind: 'hold', appointmentId: 'appt-1' });
  });

  it('a confirm tap confirms the hold; a taken slot re-offers fresh slots', async () => {
    const port = fakePort();
    const confirmed = await turn('تأكيد الحجز', {
      port,
      selection: {
        status: 'matched', tapKind: 'button_reply', selectedId: bookingSelectionId.confirm(OFFER_ID),
        selectedTitle: 'تأكيد الحجز', promptMessageId: 'wamid.P2', promptIntentId: 'intent-2',
      },
    });
    expect(port.calls).toEqual(['confirm']);
    expect(confirmed.decision.booking).toMatchObject({ kind: 'confirmed' });
    expect(confirmed.decision.replyText).toContain('تم تأكيد');

    const takenPort = fakePort({
      claimSlot: async () => ({ status: 'slot_taken' }),
    });
    const reoffered = await turn('الاثنين 09:00', {
      port: takenPort,
      selection: {
        status: 'matched', tapKind: 'button_reply', selectedId: bookingSelectionId.slot(OFFER_ID, SLOT),
        selectedTitle: 'الاثنين 09:00', promptMessageId: 'wamid.P1', promptIntentId: 'intent-1',
      },
    });
    expect(takenPort.calls).toEqual(['offer']);
    expect(reoffered.decision.booking).toMatchObject({ kind: 'offer', reoffered: true });
  });

  it('a release tap says the slot was released only when the agenda released it', async () => {
    const tap = {
      status: 'matched' as const, tapKind: 'button_reply' as const, selectedId: bookingSelectionId.release(OFFER_ID),
      selectedTitle: 'إلغاء', promptMessageId: 'wamid.P3', promptIntentId: 'intent-3',
    };
    const port = fakePort();
    const released = await turn('إلغاء', { port, selection: tap });
    expect(port.calls).toEqual(['release']);
    expect(released.decision.booking).toMatchObject({ kind: 'released', offerId: OFFER_ID });
    expect(released.decision.replyText).toContain('اتلغى');

    const stalePort = fakePort({ releaseHold: async () => ({ status: 'stale' }) });
    const stale = await turn('إلغاء', { port: stalePort, selection: tap });
    expect(stale.decision.booking).toMatchObject({ kind: 'stale', offerId: OFFER_ID });
    expect(stale.decision.replyText).toContain('مفيش حاجة تتلغى');
  });

  it('a draft tap policy holds a booking-changing tap before any lane call', async () => {
    const policy: PolicyConfig = {
      version: 1, defaultAction: 'reply', minConfidence: 0,
      rules: [{ id: 'taps', intent: 'interactive_selection', effect: 'require_approval', action: 'draft' }],
    };
    for (const selectedId of [bookingSelectionId.slot(OFFER_ID, SLOT), bookingSelectionId.confirm(OFFER_ID), bookingSelectionId.release(OFFER_ID)]) {
      const port = fakePort();
      const result = await turn('tap', {
        port, policy,
        selection: {
          status: 'matched', tapKind: 'button_reply', selectedId,
          selectedTitle: 'tap', promptMessageId: 'wamid.P4', promptIntentId: 'intent-4',
        },
      });
      expect(port.calls).toEqual([]);
      expect(result.decision.booking).toMatchObject({ kind: 'held' });
      expect(result.shouldSendImmediately).toBe(false);
    }
  });

  it('a numbered text reply resolves against the live offer on the Baileys fallback', async () => {
    const port = fakePort({
      liveOffer: () => ({
        id: OFFER_ID, chatId: CHAT, serviceId: 'consult', providerId: 'p1', mode: 'book',
        state: 'offered', slots: [{ startMs: SLOT, endMs: SLOT + 1800_000 }], timeZone: 'UTC',
        expiresMs: Date.now() + 3600_000,
      }),
    });
    const result = await turn('١', { port });
    expect(port.calls).toEqual(['claim']);
    expect(result.decision.booking).toMatchObject({ kind: 'hold' });
  });

  it('a bare number with no live offer stays ordinary text', async () => {
    const port = fakePort();
    const result = await turn('1', { port });
    expect(port.calls).toEqual([]);
    expect(result.decision.intent).not.toBe('booking_request');
  });

  it('the model may only name a service id; an unknown id holds as a draft', async () => {
    const port = fakePort();
    const known = await turn('ممكن نتكلم عن الاستشارة؟', {
      port,
      modelReply: {
        action: 'reply', intent: 'general_faq', replyText: 'تمام', reasoning: 'r', confidence: 0.9,
        bookingSelection: { serviceId: 'consult', providerId: 'p1' },
      },
    });
    expect(port.calls).toEqual(['offer']);
    expect(known.decision.intent).toBe('booking_request');
    expect(known.decision.interactive).toBeDefined();

    const unknownPort = fakePort();
    const unknown = await turn('ممكن نتكلم عن الاستشارة؟', {
      port: unknownPort,
      modelReply: {
        action: 'reply', intent: 'general_faq', replyText: 'تمام', reasoning: 'r', confidence: 0.9,
        bookingSelection: { serviceId: 'invented-service', providerId: 'p9' },
      },
    });
    expect(unknownPort.calls).toEqual([]);
    expect(unknown.decision.action).toBe('draft');
    expect(unknown.decision.reasoning).toContain('invented-service');
  });

  it('the decision schema rejects a bookingSelection carrying anything but ids', () => {
    const base = { action: 'reply', intent: 'general_faq', replyText: 'x', reasoning: 'r', confidence: 0.9 };
    const withTime = parseModeratorDecision(JSON.stringify({
      ...base, bookingSelection: { serviceId: 'consult', providerId: 'p1', startMs: SLOT },
    }));
    expect(withTime.ok).toBe(false);
    const clean = parseModeratorDecision(JSON.stringify({
      ...base, bookingSelection: { serviceId: 'consult', providerId: 'p1' },
    }));
    expect(clean.ok).toBe(true);
    if (clean.ok) expect(clean.value.bookingSelection).toEqual({ serviceId: 'consult', providerId: 'p1' });
  });

  it('a cancel request asks before cancelling the next appointment', async () => {
    const port = fakePort({
      nextAppointment: () => ({ appointmentId: 'appt-9', startMs: SLOT, timeZone: 'UTC', serviceId: 'consult', providerId: 'p1' }),
    });
    const result = await turn('عايز الغي الحجز', { port });
    expect(result.decision.booking).toMatchObject({ kind: 'cancel_prompt', appointmentId: 'appt-9' });
    expect(result.decision.interactive?.kind).toBe('buttons');
    expect(port.calls).toEqual([]);
  });
});
