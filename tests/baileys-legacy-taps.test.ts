import { afterEach, describe, expect, it } from 'bun:test';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { bookingSelectionId } from '../src/agenda/booking-intent';
import { parseBaileysInteractiveTap } from '../src/domain/interactive-message';
import type { BookingLanePort, BookingOfferView } from '../src/domain/booking-lane';
import { MemoryStore } from '../src/domain/memory-store';
import { WhatsAppSocketClient } from '../src/transport/whatsapp-socket';
import type { ChatMessage } from '../src/domain/types';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

// #461 remainder: Baileys legacy button/template/list/native-flow taps.
// A legacy tap must land in the same typed InteractiveTap contract as the
// Meta path, resolve against the live booking offer with the same
// race-safe claim semantics, and fail closed (honest re-offer, never a
// blind booking) when its id is unknown or stale.

const CHAT = '201000000461@s.whatsapp.net';
const OFFER_ID = '123e4567-e89b-12d3-a456-426614174000';
const SLOT = Date.parse('2026-12-21T09:00:00Z');
const SLOT2 = Date.parse('2026-12-21T10:00:00Z');

describe('parseBaileysInteractiveTap', () => {
  it('parses buttonsResponseMessage with stanza provenance', () => {
    const parsed = parseBaileysInteractiveTap({
      buttonsResponseMessage: {
        selectedButtonId: bookingSelectionId.slot(OFFER_ID, SLOT),
        selectedDisplayText: '09:00',
        contextInfo: { stanzaId: 'PROMPT-1', participant: '201@s.whatsapp.net' },
      },
    });
    expect(parsed?.tap).toEqual({
      tapKind: 'button_reply',
      selectedId: bookingSelectionId.slot(OFFER_ID, SLOT),
      selectedTitle: '09:00',
    });
    expect(parsed?.contextMessageId).toBe('PROMPT-1');
  });

  it('parses templateButtonReplyMessage as a template tap', () => {
    const parsed = parseBaileysInteractiveTap({
      templateButtonReplyMessage: {
        selectedId: bookingSelectionId.confirm(OFFER_ID),
        selectedDisplayText: 'تأكيد الحجز',
        selectedIndex: 0,
        contextInfo: { stanzaId: 'PROMPT-2' },
      },
    });
    expect(parsed?.tap.tapKind).toBe('template_button');
    expect(parsed?.tap.selectedId).toBe(bookingSelectionId.confirm(OFFER_ID));
    expect(parsed?.contextMessageId).toBe('PROMPT-2');
  });

  it('parses listResponseMessage row selections', () => {
    const parsed = parseBaileysInteractiveTap({
      listResponseMessage: {
        title: 'المواعيد',
        singleSelectReply: { selectedRowId: bookingSelectionId.slot(OFFER_ID, SLOT2) },
        contextInfo: { stanzaId: 'PROMPT-3' },
      },
    });
    expect(parsed?.tap.tapKind).toBe('list_reply');
    expect(parsed?.tap.selectedId).toBe(bookingSelectionId.slot(OFFER_ID, SLOT2));
  });

  it('parses native-flow interactive responses from paramsJson', () => {
    const parsed = parseBaileysInteractiveTap({
      interactiveResponseMessage: {
        body: { text: '09:00' },
        nativeFlowResponseMessage: {
          name: 'quick_reply',
          paramsJson: JSON.stringify({ id: bookingSelectionId.slot(OFFER_ID, SLOT) }),
        },
        contextInfo: { stanzaId: 'PROMPT-4' },
      },
    });
    expect(parsed?.tap.tapKind).toBe('button_reply');
    expect(parsed?.tap.selectedId).toBe(bookingSelectionId.slot(OFFER_ID, SLOT));
    expect(parsed?.tap.selectedTitle).toBe('09:00');
  });

  it('fails closed on malformed legacy shapes', () => {
    expect(parseBaileysInteractiveTap({ buttonsResponseMessage: { selectedButtonId: '' } })).toBeNull();
    expect(parseBaileysInteractiveTap({ buttonsResponseMessage: { selectedButtonId: 'has space ' } })).toBeNull();
    expect(parseBaileysInteractiveTap({ buttonsResponseMessage: { selectedButtonId: 'a\u0007b' } })).toBeNull();
    expect(parseBaileysInteractiveTap({ buttonsResponseMessage: { selectedButtonId: 'x'.repeat(300) } })).toBeNull();
    expect(parseBaileysInteractiveTap({ templateButtonReplyMessage: { selectedId: 42 } })).toBeNull();
    expect(parseBaileysInteractiveTap({ listResponseMessage: { singleSelectReply: {} } })).toBeNull();
    expect(parseBaileysInteractiveTap({
      interactiveResponseMessage: { nativeFlowResponseMessage: { paramsJson: 'not json' } },
    })).toBeNull();
    expect(parseBaileysInteractiveTap({
      interactiveResponseMessage: { nativeFlowResponseMessage: { paramsJson: JSON.stringify({ other: 1 }) } },
    })).toBeNull();
    expect(parseBaileysInteractiveTap({
      interactiveResponseMessage: {
        nativeFlowResponseMessage: { paramsJson: JSON.stringify({ id: 'x'.repeat(9000) }) },
      },
    })).toBeNull();
    expect(parseBaileysInteractiveTap({ conversation: 'hello' })).toBeNull();
    expect(parseBaileysInteractiveTap(null)).toBeNull();
  });

  it('falls back to the id as title when no display text rides along', () => {
    const parsed = parseBaileysInteractiveTap({
      buttonsResponseMessage: { selectedButtonId: 'plain-id' },
    });
    expect(parsed?.tap.selectedTitle).toBe('plain-id');
    expect(parsed?.contextMessageId).toBeUndefined();
  });
});

const rawTap = (message: Record<string, unknown>) => JSON.stringify({
  key: { id: 'LEGACY-1', remoteJid: CHAT, fromMe: false },
  message,
  messageTimestamp: Math.floor(Date.now() / 1000),
  pushName: 'Customer',
});

describe('Baileys socket legacy tap ingestion', () => {

  it('delivers a buttonsResponseMessage as a message carrying the unresolved selection', async () => {
    const client = new WhatsAppSocketClient();
    const outcome = await client.replayArchivedMessage(rawTap({
      buttonsResponseMessage: {
        selectedButtonId: bookingSelectionId.slot(OFFER_ID, SLOT),
        selectedDisplayText: '09:00',
        contextInfo: { stanzaId: 'PROMPT-1' },
      },
    }));
    expect(outcome.dropReason).toBeUndefined();
    expect(outcome.message?.text).toBe('09:00');
    expect(outcome.message?.replyToId).toBe('PROMPT-1');
    expect(outcome.message?.interactiveSelection).toMatchObject({
      status: 'no_prompt',
      tapKind: 'button_reply',
      selectedId: bookingSelectionId.slot(OFFER_ID, SLOT),
      promptMessageId: 'PROMPT-1',
    });
  });

  it('drops a malformed legacy tap instead of faking a selection', async () => {
    const client = new WhatsAppSocketClient();
    const outcome = await client.replayArchivedMessage(rawTap({
      buttonsResponseMessage: { selectedButtonId: '' },
    }));
    expect(outcome.message).toBeUndefined();
    expect(outcome.dropReason).toBe('unsupported_message_type');
  });
});

const stores: MemoryStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

function liveOfferView(overrides: Partial<BookingOfferView> = {}): BookingOfferView {
  return {
    id: OFFER_ID, chatId: CHAT, serviceId: 'consult', providerId: 'p1', mode: 'book',
    state: 'offered', slots: [{ startMs: SLOT, endMs: SLOT + 1800_000 }], timeZone: 'UTC',
    expiresMs: Date.now() + 7_200_000, ...overrides,
  };
}

function fakePort(overrides: Partial<BookingLanePort> = {}): BookingLanePort & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    services: () => [{ serviceId: 'consult', providerId: 'p1', durationMin: 30, timeZone: 'UTC' }],
    offerSlots: async () => {
      calls.push('offer');
      return { status: 'offered', offerId: OFFER_ID, slots: [{ startMs: SLOT, endMs: SLOT + 1800_000 }], timeZone: 'UTC' };
    },
    liveOffer: () => liveOfferView(),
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
}

async function legacyTurn(
  selection: NonNullable<ChatMessage['interactiveSelection']>,
  options: { port?: BookingLanePort; text?: string; id?: string } = {},
) {
  const memory = new MemoryStore({ dbPath: ':memory:' });
  stores.push(memory);
  let modelCalls = 0;
  const gemini = {
    generateContent: async () => {
      modelCalls += 1;
      return {
        text: JSON.stringify({
          action: 'reply', intent: 'general_faq', replyText: 'أهلاً بيك', reasoning: 'r', confidence: 0.95,
        }),
      };
    },
  };
  const agent = new ModeratorAgent(llmProviderFromGeminiStub(gemini), memory, {
    brandId: 'default',
    persona: { language: 'ar-EG' },
    router: async () => ({ selectedModel: 'gemini-4-argon', tier: 'standard', confidence: 0, routerLatencyMs: 0, reason: 'test' }),
  });
  if (options.port) agent.setBookingLane(options.port);
  const message: ChatMessage = {
    id: options.id ?? 'legacy-1', chatId: CHAT, sender: CHAT,
    text: options.text ?? selection.selectedTitle, timestamp: Date.now(),
    isFromMe: false, type: 'text', replyToId: selection.promptMessageId,
    interactiveSelection: selection,
  };
  memory.addMessage(message);
  memory.setChatMode(CHAT, 'autopilot');
  const result = await agent.processInboundMessage(message);
  return { ...result, modelCalls };
}

const legacySlotTap = (startMs = SLOT): NonNullable<ChatMessage['interactiveSelection']> => ({
  status: 'no_prompt', tapKind: 'button_reply',
  selectedId: bookingSelectionId.slot(OFFER_ID, startMs), selectedTitle: '09:00',
  promptMessageId: 'PROMPT-1',
});

describe('moderator legacy booking tap resolution', () => {
  it('a legacy slot tap resolves against the live offer and holds the slot', async () => {
    const port = fakePort();
    const result = await legacyTurn(legacySlotTap(), { port });
    expect(result.modelCalls).toBe(0);
    expect(port.calls).toEqual(['claim']);
    expect(result.decision.booking).toMatchObject({ kind: 'hold', appointmentId: 'appt-1' });
    expect(result.decision.interactiveSelection?.status).toBe('matched');
  });

  it('a legacy list tap resolves against a list-shaped live offer', async () => {
    const manySlots = [0, 1, 2, 3].map((n) => ({
      startMs: SLOT + n * 3600_000, endMs: SLOT + n * 3600_000 + 1800_000,
    }));
    const port = fakePort({ liveOffer: () => liveOfferView({ slots: manySlots }) });
    const result = await legacyTurn(
      { ...legacySlotTap(), tapKind: 'list_reply' },
      { port },
    );
    expect(port.calls).toEqual(['claim']);
    expect(result.decision.booking).toMatchObject({ kind: 'hold' });
  });

  it('a buttons tap against a list-shaped offer fails closed and re-offers', async () => {
    const manySlots = [0, 1, 2, 3].map((n) => ({
      startMs: SLOT + n * 3600_000, endMs: SLOT + n * 3600_000 + 1800_000,
    }));
    const port = fakePort({ liveOffer: () => liveOfferView({ slots: manySlots }) });
    const result = await legacyTurn(legacySlotTap(), { port });
    expect(port.calls).toEqual(['offer']);
    expect(result.decision.booking).toMatchObject({ kind: 'offer' });
    expect(result.decision.interactiveSelection?.status).toBe('stale_prompt');
  });

  it('a stale legacy tap (no live offer) re-offers fresh slots and books nothing', async () => {
    const port = fakePort({ liveOffer: () => undefined });
    const result = await legacyTurn(legacySlotTap(), { port });
    expect(port.calls).toEqual(['offer']);
    expect(result.decision.booking).toMatchObject({ kind: 'offer' });
    expect(result.decision.interactiveSelection?.status).toBe('stale_prompt');
  });

  it('an unknown booking id on a live offer re-offers instead of booking', async () => {
    const port = fakePort();
    const result = await legacyTurn(legacySlotTap(SLOT2), { port });
    expect(port.calls).toEqual(['offer']);
    expect(result.decision.booking).toMatchObject({ kind: 'offer' });
  });

  it('two legacy taps racing one slot produce one hold and one re-offer', async () => {
    let claimed = false;
    const port = fakePort({
      claimSlot: async () => {
        if (claimed) return { status: 'slot_taken' };
        claimed = true;
        return { status: 'held', appointmentId: 'appt-1', holdExpiresAtMs: Date.now() + 900_000, startMs: SLOT, timeZone: 'UTC' };
      },
    });
    const first = await legacyTurn(legacySlotTap(), { port, id: 'legacy-race-1' });
    const second = await legacyTurn(legacySlotTap(), { port, id: 'legacy-race-2' });
    expect(first.decision.booking).toMatchObject({ kind: 'hold' });
    expect(second.decision.booking).toMatchObject({ kind: 'offer' });
    expect(port.calls).toEqual(['offer']);
  });

  it('a template confirm tap confirms a held offer', async () => {
    const port = fakePort({
      liveOffer: () => liveOfferView({ state: 'held', claimedStartMs: SLOT }),
    });
    const result = await legacyTurn({
      status: 'no_prompt', tapKind: 'template_button',
      selectedId: bookingSelectionId.confirm(OFFER_ID), selectedTitle: 'تأكيد الحجز',
      promptMessageId: 'PROMPT-9',
    }, { port });
    expect(port.calls).toEqual(['confirm']);
    expect(result.decision.booking).toMatchObject({ kind: 'confirmed' });
  });

  it('a non-booking legacy tap drives no booking action', async () => {
    const port = fakePort();
    const result = await legacyTurn({
      status: 'no_prompt', tapKind: 'button_reply',
      selectedId: 'promo-yes', selectedTitle: 'مهتم', promptMessageId: 'PROMPT-5',
    }, { port });
    expect(port.calls).toEqual([]);
    expect(result.decision.booking).toBeUndefined();
  });
});
