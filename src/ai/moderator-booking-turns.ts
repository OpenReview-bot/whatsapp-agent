/**
 * Booking lane turns for ModeratorAgent, moved out of moderator-agent.ts (#270) with no behavior
 * change: booking intents, slot offers, interactive and legacy taps, held bookings and the booking
 * result. Every turn reads the agent's current persona, policy and booking lane.
 */
import { BOOKING_REQUEST_INTENT, INTERACTIVE_SELECTION_INTENT } from '../domain/moderator-intents';
import {
  isBookingSelectionId, parseBookingSelectionId,
  type BookingLanePort, type BookingOfferView, type BookingTrace, type BookableService,
} from '../domain/booking-lane';
import { interactiveChoices, parseInteractiveTextReply, type InteractivePayload, type InteractiveSelection } from '../domain/interactive-message';
import {
  bookingCopy, bookingLocale, buildCancelAppointmentPayload, buildConfirmHoldPayload,
  buildManageAppointmentPayload, buildServicePickerPayload, buildSlotOfferPayload,
  buildWaitlistOfferPayload, detectBookingIntent, formatBookingStart,
  type BookingIntent, type BookingLocale,
} from '../agenda/booking-intent';
import { evaluatePermission } from '../domain/permission-engine';
import { planReplyBubbles } from '../domain/reply-pacing';
import type { MemoryStore } from '../domain/memory-store';
import type { AgentDecision, AgentDraft, AgentMode, AutonomyAction, ChatMessage, ModeratorPersona, PolicyConfig } from '../domain/types';
import { resolveDisclosurePolicy, withDisclosure } from './disclosure-policy';
import { logEvent } from '../observability/safe-log';

/** #333: how many recent messages a closing turn may look back over to read the agent's last turn. */
export const ACKNOWLEDGEMENT_LOOKBACK = 30;

/** What booking turns read from ModeratorAgent, at call time. */
export interface ModeratorBookingHost {
  readonly persona: ModeratorPersona;
  readonly policy: PolicyConfig;
  readonly bookingLane: BookingLanePort | undefined;
  readonly now: () => number;
  readonly memoryStore: MemoryStore;
}


/** Taps that change a booking through the lane: holding, confirming, releasing, joining a waitlist, cancelling, moving. */
const BOOKING_MUTATING_TAPS: ReadonlySet<string> = new Set([
  'slot', 'confirm', 'release', 'waitlist', 'cancel_appointment', 'reschedule_appointment',
]);
export class ModeratorBookingTurns {
  constructor(private readonly host: ModeratorBookingHost) {}

  /** #461: bookable services, or none when the agenda cannot answer. */
  bookingServicesSafe(): BookableService[] {
    try {
      return this.host.bookingLane?.services() ?? [];
    } catch {
      return [];
    }
  }

  /**
   * #461 policy parity (the #333/#641 pattern): a rule written for the lane's
   * own intent decides it; without one the general_faq rule does, and
   * anything but a reply there leaves the turn on the model path.
   */
  private bookingPolicyAction(intent: string, inboundText: string): { action: AutonomyAction; ruled: boolean } {
    const ownRules = this.host.policy.rules.filter((rule) => rule.intent === intent);
    const ruled = ownRules.length > 0;
    const action = evaluatePermission(ruled ? { ...this.host.policy, rules: ownRules } : this.host.policy, {
      intent: ruled ? intent : 'general_faq', confidence: 1, requestedAction: 'reply', inboundText
    }).action;
    return { action, ruled };
  }

  /** #461: a held booking decision — no offer, no send, the owner reads why. */
  private bookingHeld(reasoning: string, action: AutonomyAction = 'human'):
    { decision: AgentDecision; shouldSendImmediately: boolean } {
    logEvent('info', 'booking_turn', { kind: 'held', action });
    return {
      decision: {
        action, intent: BOOKING_REQUEST_INTENT, booking: { kind: 'held' },
        reasoning, confidence: 1, simulatedDelayMs: 0
      },
      shouldSendImmediately: false
    };
  }

  /**
   * #461: turns a booking outcome into the turn result under the chat's mode
   * and the lane policy: autopilot sends, copilot and draft policies hold
   * the prompt as a draft (approval sends the choices), human/ignore hold.
   */
  private bookingResult(
    message: ChatMessage,
    agentMode: AgentMode,
    action: AutonomyAction,
    dryRun: boolean,
    input: { replyText: string; payload?: InteractivePayload; booking: BookingTrace; reasoning: string }
  ): { decision: AgentDecision; draftCreated?: AgentDraft; shouldSendImmediately: boolean } {
    const disclosure = resolveDisclosurePolicy(this.host.persona.disclosure);
    const replyText = withDisclosure(input.payload?.body ?? input.replyText, disclosure, this.host.persona, {
      firstReplyInChat: false
    });
    logEvent('info', 'booking_turn', { kind: input.booking.kind, action, mode: agentMode });
    if (action === 'human' || action === 'ignore' || agentMode === 'human') {
      return this.bookingHeld(input.reasoning, action === 'ignore' ? 'ignore' : 'human');
    }
    if (agentMode === 'copilot' || action === 'draft') {
      const draftCreated: AgentDraft = {
        id: `draft_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
        chatId: message.chatId,
        incomingMessageId: message.id,
        incomingText: message.text || message.transcription || '',
        proposedReply: replyText,
        ...(input.payload ? { interactive: input.payload } : {}),
        reasoning: input.reasoning,
        confidence: 1,
        status: 'pending',
        createdAt: Date.now()
      };
      if (!dryRun) this.host.memoryStore.saveDraft(draftCreated);
      return {
        decision: {
          action: 'draft', intent: BOOKING_REQUEST_INTENT, replyText,
          ...(input.payload ? { interactive: input.payload } : {}),
          booking: input.booking, reasoning: input.reasoning, confidence: 1, simulatedDelayMs: 0
        },
        draftCreated,
        shouldSendImmediately: false
      };
    }
    return {
      decision: {
        action: 'reply', intent: BOOKING_REQUEST_INTENT, replyText,
        ...(input.payload ? { interactive: input.payload } : {}),
        booking: input.booking, reasoning: input.reasoning, confidence: 1,
        simulatedDelayMs: planReplyBubbles(replyText, this.host.persona, message.id)
          .reduce((total, bubble) => total + bubble.simulatedDelayMs, 0)
      },
      shouldSendImmediately: true
    };
  }

  /** #461: maps an agenda offer result to reply text, payload and trace. */
  bookingOfferOutcome(
    offered: Awaited<ReturnType<BookingLanePort['offerSlots']>>,
    service: BookableService,
    locale: BookingLocale,
    bodyPrefix?: string
  ): { replyText: string; payload?: InteractivePayload; booking: BookingTrace } {
    const copy = bookingCopy(locale);
    if (offered.status === 'offered') {
      const payload = buildSlotOfferPayload({
        offerId: offered.offerId, slots: offered.slots, timeZone: offered.timeZone, locale,
        ...(bodyPrefix ? { body: bodyPrefix } : {})
      });
      return {
        replyText: payload.body, payload,
        booking: { kind: 'offer', offerId: offered.offerId, ...(bodyPrefix ? { reoffered: true } : {}) }
      };
    }
    if (offered.status === 'no_slots') {
      const payload = buildWaitlistOfferPayload({ serviceId: service.serviceId, providerId: service.providerId, locale });
      return { replyText: payload.body, payload, booking: { kind: 'waitlist_offer' } };
    }
    if (offered.status === 'no_hours') {
      return { replyText: copy.noHours, booking: { kind: 'no_hours' } };
    }
    return { replyText: copy.unverified, booking: { kind: 'unverified' } };
  }

  /** #461: runs the offer flow for one resolved service and returns the turn. */
  private async bookingOfferTurn(
    message: ChatMessage, agentMode: AgentMode, action: AutonomyAction, dryRun: boolean,
    service: BookableService, locale: BookingLocale,
    options: { mode?: 'book' | 'reschedule'; appointmentId?: string; bodyPrefix?: string; reasoning: string }
  ): Promise<{ decision: AgentDecision; draftCreated?: AgentDraft; shouldSendImmediately: boolean }> {
    const port = this.host.bookingLane;
    if (!port) return this.bookingHeld('Booking lane unavailable');
    const offered = await port.offerSlots({
      chatId: message.chatId, serviceId: service.serviceId, providerId: service.providerId,
      mode: options.mode, appointmentId: options.appointmentId, persist: !dryRun,
    });
    const outcome = this.bookingOfferOutcome(offered, service, locale, options.bodyPrefix);
    return this.bookingResult(message, agentMode, action, dryRun, { ...outcome, reasoning: options.reasoning });
  }

  /**
   * #461: the deterministic booking lane. Booking taps, numbered-text picks
   * against a live offer, and booking-intent text are answered here with no
   * model call; everything else returns undefined for the ordinary path.
   * Group chats, opted-out chats and chats with an unsettled outbound reply
   * stand down (the automation stand-down parity of #415/#333).
   */
  async bookingTurn(
    message: ChatMessage,
    inboundText: string,
    agentMode: AgentMode,
    dryRun: boolean
  ): Promise<{ decision: AgentDecision; draftCreated?: AgentDraft; shouldSendImmediately: boolean } | undefined> {
    const port = this.host.bookingLane;
    if (!port || message.isFromMe) return undefined;
    if (!/^\d{5,20}@s\.whatsapp\.net$/.test(message.chatId)) return undefined;
    const services = this.bookingServicesSafe();
    if (services.length === 0) return undefined;
    try {
      if (port.isOptedOut(message.chatId)) return undefined;
    } catch {
      return undefined;
    }
    // Stand-down parity: a reply bubble of this turn is still unsettled (an
    // automation or the owner may have answered), so the lane must not act.
    const history = this.host.memoryStore.getMessages(message.chatId, ACKNOWLEDGEMENT_LOOKBACK);
    const earlier = history.filter((entry) => entry.id !== message.id && entry.timestamp <= message.timestamp);
    const turnStart = earlier.findLast((entry) => !entry.isFromMe)?.timestamp ?? 0;
    const unsettled = this.host.memoryStore.getSendLedger().getOutstanding(message.chatId)
      .some((intent) => intent.state !== 'failed' && intent.createdAt >= turnStart);
    if (unsettled) return undefined;

    const selection = message.interactiveSelection;
    if (selection && isBookingSelectionId(selection.selectedId)) {
      // #461: a Baileys legacy tap arrives unresolved (no_prompt) because
      // Baileys prompts ride as numbered text with no ledger prompt to
      // bind; resolve it against live booking state before the tap turn.
      const resolved = selection.status === 'no_prompt'
        ? this.resolveLegacyBookingTap(message, selection, services)
        : selection;
      return this.bookingTapTurn(message, resolved, agentMode, dryRun, services);
    }
    if (!message.quotedMessage && !message.replyToId) {
      const textSelection = this.bookingTextSelection(message, inboundText);
      if (textSelection) return this.bookingTapTurn(message, textSelection, agentMode, dryRun, services);
    }
    const intent = detectBookingIntent(inboundText, services);
    if (!intent) return undefined;
    return this.bookingIntentTurn(message, inboundText, intent, services, agentMode, dryRun);
  }

  /** #461: the payload a chat's live offer currently presents, if any. */
  private liveOfferPayload(message: ChatMessage): InteractivePayload | undefined {
    const port = this.host.bookingLane;
    if (!port) return undefined;
    let live: BookingOfferView | undefined;
    try {
      live = port.liveOffer(message.chatId);
    } catch {
      return undefined;
    }
    if (!live) return undefined;
    const locale = bookingLocale(this.host.persona.language);
    return live.state === 'held'
      ? buildConfirmHoldPayload({
          offerId: live.id, startMs: live.claimedStartMs ?? live.slots[0]?.startMs ?? 0,
          timeZone: live.timeZone, locale, holdMinutes: 15,
        })
      : buildSlotOfferPayload({ offerId: live.id, slots: live.slots, timeZone: live.timeZone, locale });
  }

  /**
   * #461: the Baileys numbered-text fallback. A bare number, an exact slot
   * title or a selection id resolves against the chat's live offer only —
   * with no live offer the same text stays ordinary conversation.
   */
  private bookingTextSelection(message: ChatMessage, inboundText: string): InteractiveSelection | undefined {
    const payload = this.liveOfferPayload(message);
    if (!payload) return undefined;
    const choice = parseInteractiveTextReply(inboundText, payload);
    if (!choice) return undefined;
    return {
      status: 'matched', tapKind: 'text_fallback', selectedId: choice.id, selectedTitle: choice.title,
    };
  }

  /**
   * #461: a Baileys legacy tap (buttons/template/list/native-flow) resolves
   * against the booking payloads live right now — the live offer, the
   * service picker, and the next appointment's manage/cancel prompts. An
   * exact id on a live payload matches with the canonical title; anything
   * else is stale and re-offers, so an unknown or lapsed id books nothing.
   * Tap-kind parity mirrors the Meta resolver: list payloads take list
   * taps, button payloads take button or template taps.
   */
  private resolveLegacyBookingTap(
    message: ChatMessage, selection: InteractiveSelection, services: BookableService[]
  ): InteractiveSelection {
    const port = this.host.bookingLane;
    if (!port) return selection;
    const locale = bookingLocale(this.host.persona.language);
    const payloads: InteractivePayload[] = [];
    const livePayload = this.liveOfferPayload(message);
    if (livePayload) payloads.push(livePayload);
    payloads.push(buildServicePickerPayload({ services, locale }));
    try {
      const next = port.nextAppointment(message.chatId);
      if (next) {
        payloads.push(buildManageAppointmentPayload({
          appointmentId: next.appointmentId, startMs: next.startMs, timeZone: next.timeZone, locale,
        }));
        payloads.push(buildCancelAppointmentPayload({
          appointmentId: next.appointmentId, startMs: next.startMs, timeZone: next.timeZone, locale,
        }));
      }
    } catch {
      // A failing appointment read leaves manage/cancel taps stale, never matched.
    }
    for (const payload of payloads) {
      const choice = interactiveChoices(payload).find((entry) => entry.id === selection.selectedId);
      if (!choice) continue;
      const kindMatches = payload.kind === 'list'
        ? selection.tapKind === 'list_reply'
        : selection.tapKind === 'button_reply' || selection.tapKind === 'template_button';
      if (!kindMatches) return { ...selection, status: 'stale_prompt' };
      return {
        status: 'matched', tapKind: selection.tapKind, selectedId: choice.id, selectedTitle: choice.title,
        ...(choice.description ? { selectedDescription: choice.description } : {}),
        ...(selection.promptMessageId ? { promptMessageId: selection.promptMessageId } : {}),
      };
    }
    return { ...selection, status: 'stale_prompt' };
  }

  /** #461: a booking-intent turn — offer, manage, cancel or reschedule. */
  private async bookingIntentTurn(
    message: ChatMessage, inboundText: string, intent: BookingIntent,
    services: BookableService[], agentMode: AgentMode, dryRun: boolean
  ): Promise<{ decision: AgentDecision; draftCreated?: AgentDraft; shouldSendImmediately: boolean } | undefined> {
    const port = this.host.bookingLane;
    if (!port) return undefined;
    const { action, ruled } = this.bookingPolicyAction(BOOKING_REQUEST_INTENT, inboundText);
    if (!ruled && action !== 'reply') return undefined;
    if (agentMode === 'human' || action === 'human' || action === 'ignore') {
      return this.bookingHeld(
        `Booking request (${intent.kind}) held: ${agentMode === 'human' ? 'human mode' : `booking policy ${action}`}`,
        action === 'ignore' ? 'ignore' : 'human');
    }
    const locale = bookingLocale(this.host.persona.language);
    const copy = bookingCopy(locale);

    if (intent.kind === 'cancel' || intent.kind === 'manage') {
      const next = port.nextAppointment(message.chatId);
      if (!next) {
        return this.bookingResult(message, agentMode, action, dryRun, {
          replyText: copy.noAppointment, booking: { kind: 'no_appointment' },
          reasoning: `Booking ${intent.kind}: no upcoming appointment for this chat`,
        });
      }
      const payload = intent.kind === 'cancel'
        ? buildCancelAppointmentPayload({ appointmentId: next.appointmentId, startMs: next.startMs, timeZone: next.timeZone, locale })
        : buildManageAppointmentPayload({ appointmentId: next.appointmentId, startMs: next.startMs, timeZone: next.timeZone, locale });
      return this.bookingResult(message, agentMode, action, dryRun, {
        replyText: payload.body, payload,
        booking: { kind: intent.kind === 'cancel' ? 'cancel_prompt' : 'manage', appointmentId: next.appointmentId },
        reasoning: `Booking ${intent.kind}: asking about the ${formatBookingStart(next.startMs, next.timeZone, locale)} appointment`,
      });
    }

    const hinted = intent.serviceId
      ? services.find(s => s.serviceId === intent.serviceId && s.providerId === intent.providerId)
      : undefined;
    const service = hinted ?? (services.length === 1 ? services[0] : undefined);
    if (!service) {
      const payload = buildServicePickerPayload({ services, locale });
      return this.bookingResult(message, agentMode, action, dryRun, {
        replyText: payload.body, payload, booking: { kind: 'service_picker' },
        reasoning: 'Booking request: several services are bookable and none was named',
      });
    }
    if (intent.kind === 'reschedule') {
      const next = port.nextAppointment(message.chatId);
      if (next) {
        return this.bookingOfferTurn(message, agentMode, action, dryRun, service, locale, {
          mode: 'reschedule', appointmentId: next.appointmentId,
          reasoning: `Booking reschedule: offering verified slots to move the ${formatBookingStart(next.startMs, next.timeZone, locale)} appointment`,
        });
      }
    }
    return this.bookingOfferTurn(message, agentMode, action, dryRun, service, locale, {
      reasoning: `Booking request: offering verified ${service.serviceId} slots`,
    });
  }

  /**
   * #461: a booking tap (native, template, legacy Baileys or numbered
   * text). The selection id resolves against the agenda's offer store
   * before anything is held; stale taps re-offer fresh verified slots,
   * forged ids book nothing. The resolved selection rides the decision so
   * ingress can emit the same catalog outcome the Meta path emits.
   */
  private async bookingTapTurn(
    message: ChatMessage, selection: InteractiveSelection,
    agentMode: AgentMode, dryRun: boolean, services: BookableService[]
  ): Promise<{ decision: AgentDecision; draftCreated?: AgentDraft; shouldSendImmediately: boolean }> {
    const result = await this.bookingTapTurnInner(message, selection, agentMode, dryRun, services);
    result.decision.interactiveSelection = selection;
    return result;
  }

  private async bookingTapTurnInner(
    message: ChatMessage, selection: InteractiveSelection,
    agentMode: AgentMode, dryRun: boolean, services: BookableService[]
  ): Promise<{ decision: AgentDecision; draftCreated?: AgentDraft; shouldSendImmediately: boolean }> {
    const port = this.host.bookingLane;
    if (!port) return this.bookingHeld('Booking lane unavailable');
    const locale = bookingLocale(this.host.persona.language);
    const copy = bookingCopy(locale);
    const parsed = parseBookingSelectionId(selection.selectedId);
    if (!parsed) {
      logEvent('warn', 'booking_turn', { kind: 'forged_selection' });
      return {
        decision: {
          action: 'ignore', intent: BOOKING_REQUEST_INTENT, booking: { kind: 'stale' },
          reasoning: 'Booking selection id did not parse; nothing was booked', confidence: 1, simulatedDelayMs: 0
        },
        shouldSendImmediately: false
      };
    }
    const { action } = this.bookingPolicyAction(INTERACTIVE_SELECTION_INTENT, selection.selectedTitle);
    if (agentMode === 'human' || action === 'human' || action === 'ignore') {
      return this.bookingHeld(
        `Booking tap (${parsed.kind}) held: ${agentMode === 'human' ? 'human mode' : `tap policy ${action}`}`,
        action === 'ignore' ? 'ignore' : 'human');
    }
    if (dryRun) return this.bookingHeld('Booking tap previewed in a dry run; nothing was booked');
    // An explicit draft policy for taps means the owner reviews them, so a tap that would change
    // the booking is held before any lane call: rejecting a draft could not undo the change.
    if (action === 'draft' && selection.status === 'matched' && BOOKING_MUTATING_TAPS.has(parsed.kind)) {
      return this.bookingHeld(`Booking tap (${parsed.kind}) held for the owner: tap policy draft; nothing was booked`);
    }

    if (selection.status !== 'matched') {
      if (selection.status === 'unknown_selection' || selection.status === 'no_prompt') {
        return {
          decision: {
            action: 'ignore', intent: BOOKING_REQUEST_INTENT, booking: { kind: 'stale' },
            reasoning: `Booking tap did not resolve (${selection.status}); nothing was booked`,
            confidence: 1, simulatedDelayMs: 0
          },
          shouldSendImmediately: false
        };
      }
      const service = services.length === 1 ? services[0] : undefined;
      if (!service) {
        const payload = buildServicePickerPayload({ services, locale });
        return this.bookingResult(message, agentMode, action, dryRun, {
          replyText: payload.body, payload, booking: { kind: 'service_picker' },
          reasoning: `Booking tap was ${selection.status}; asking which service to re-offer`,
        });
      }
      return this.bookingOfferTurn(message, agentMode, action, dryRun, service, locale, {
        bodyPrefix: copy.staleOffer,
        reasoning: `Booking tap was ${selection.status}; re-offering fresh verified slots`,
      });
    }

    const liveBefore = (() => {
      try { return port.liveOffer(message.chatId); } catch { return undefined; }
    })();
    const liveService = liveBefore
      ? services.find(s => s.serviceId === liveBefore.serviceId && s.providerId === liveBefore.providerId)
      : undefined;

    switch (parsed.kind) {
      case 'slot': {
        const claim = await port.claimSlot({ offerId: parsed.offerId, chatId: message.chatId, startMs: parsed.startMs });
        if (claim.status === 'held') {
          const holdMinutes = Math.max(1, Math.round((claim.holdExpiresAtMs - this.host.now()) / 60_000));
          const payload = buildConfirmHoldPayload({
            offerId: parsed.offerId, startMs: claim.startMs, timeZone: claim.timeZone, locale, holdMinutes,
          });
          return this.bookingResult(message, agentMode, action, dryRun, {
            replyText: payload.body, payload,
            booking: { kind: 'hold', offerId: parsed.offerId, appointmentId: claim.appointmentId },
            reasoning: `Booking tap: held ${formatBookingStart(claim.startMs, claim.timeZone, locale)} pending confirmation`,
          });
        }
        if (claim.status === 'rescheduled') {
          return this.bookingResult(message, agentMode, action, dryRun, {
            replyText: copy.rescheduled(formatBookingStart(claim.startMs, claim.timeZone, locale)),
            booking: { kind: 'rescheduled', offerId: parsed.offerId, appointmentId: claim.appointmentId },
            reasoning: `Booking tap: appointment moved to ${formatBookingStart(claim.startMs, claim.timeZone, locale)}`,
          });
        }
        if (claim.status === 'calendar_unverified') {
          return this.bookingResult(message, agentMode, action, dryRun, {
            replyText: copy.unverified, booking: { kind: 'unverified', offerId: parsed.offerId },
            reasoning: 'Booking tap: calendar could not verify the slot; nothing was promised',
          });
        }
        const service = liveService ?? (services.length === 1 ? services[0] : undefined);
        if (!service) {
          const payload = buildServicePickerPayload({ services, locale });
          return this.bookingResult(message, agentMode, action, dryRun, {
            replyText: payload.body, payload, booking: { kind: 'service_picker' },
            reasoning: `Booking tap: slot claim read ${claim.status}; asking which service to re-offer`,
          });
        }
        return this.bookingOfferTurn(message, agentMode, action, dryRun, service, locale, {
          mode: liveBefore?.mode, appointmentId: liveBefore?.appointmentId,
          bodyPrefix: claim.status === 'slot_taken' ? copy.slotTaken : copy.staleOffer,
          reasoning: `Booking tap: slot claim read ${claim.status}; re-offering fresh verified slots`,
        });
      }
      case 'confirm': {
        const confirmed = await port.confirmHold({ offerId: parsed.offerId, chatId: message.chatId });
        if (confirmed.status === 'confirmed') {
          return this.bookingResult(message, agentMode, action, dryRun, {
            replyText: copy.confirmed(formatBookingStart(confirmed.startMs, confirmed.timeZone, locale), confirmed.meetingUrl),
            booking: { kind: 'confirmed', offerId: parsed.offerId },
            reasoning: `Booking tap: confirmed ${formatBookingStart(confirmed.startMs, confirmed.timeZone, locale)}`,
          });
        }
        if (confirmed.status === 'calendar_unverified') {
          return this.bookingResult(message, agentMode, action, dryRun, {
            replyText: copy.unverified, booking: { kind: 'unverified', offerId: parsed.offerId },
            reasoning: 'Booking tap: calendar could not verify the confirmation; the hold stands',
          });
        }
        const service = liveService ?? (services.length === 1 ? services[0] : undefined);
        if (!service) {
          return this.bookingResult(message, agentMode, action, dryRun, {
            replyText: copy.holdExpired, booking: { kind: 'stale', offerId: parsed.offerId },
            reasoning: 'Booking tap: the hold expired before confirmation',
          });
        }
        return this.bookingOfferTurn(message, agentMode, action, dryRun, service, locale, {
          bodyPrefix: copy.holdExpired,
          reasoning: 'Booking tap: the hold expired before confirmation; re-offering fresh verified slots',
        });
      }
      case 'release': {
        const released = await port.releaseHold({ offerId: parsed.offerId, chatId: message.chatId });
        if (released.status === 'stale') {
          return this.bookingResult(message, agentMode, action, dryRun, {
            replyText: copy.releaseStale, booking: { kind: 'stale', offerId: parsed.offerId },
            reasoning: 'Booking tap: release read stale; the hold had already ended',
          });
        }
        return this.bookingResult(message, agentMode, action, dryRun, {
          replyText: copy.released, booking: { kind: 'released', offerId: parsed.offerId },
          reasoning: 'Booking tap: the customer released the held slot',
        });
      }
      case 'service': {
        const service = services.find(s => s.serviceId === parsed.serviceId && s.providerId === parsed.providerId);
        if (!service) {
          return this.bookingResult(message, agentMode, action, dryRun, {
            replyText: copy.noHours, booking: { kind: 'no_hours' },
            reasoning: `Booking tap: service ${parsed.serviceId} is no longer bookable`,
          });
        }
        return this.bookingOfferTurn(message, agentMode, action, dryRun, service, locale, {
          reasoning: `Booking tap: offering verified ${service.serviceId} slots`,
        });
      }
      case 'waitlist': {
        const joined = await port.joinWaitlist({ chatId: message.chatId, serviceId: parsed.serviceId, providerId: parsed.providerId });
        return this.bookingResult(message, agentMode, action, dryRun, {
          replyText: joined.status === 'joined' ? copy.waitlistJoined : copy.noHours,
          booking: { kind: joined.status === 'joined' ? 'waitlist_joined' : 'no_hours' },
          reasoning: `Booking tap: waitlist join read ${joined.status}`,
        });
      }
      case 'decline': {
        return this.bookingResult(message, agentMode, action, dryRun, {
          replyText: copy.declined, booking: { kind: 'declined' },
          reasoning: 'Booking tap: the customer declined the waitlist',
        });
      }
      case 'cancel_appointment': {
        const cancelled = await port.cancelAppointment({ chatId: message.chatId, appointmentId: parsed.appointmentId });
        return this.bookingResult(message, agentMode, action, dryRun, {
          replyText: cancelled.status === 'cancelled' ? copy.cancelled
            : cancelled.status === 'calendar_unverified' ? copy.unverified : copy.noAppointment,
          booking: {
            kind: cancelled.status === 'cancelled' ? 'cancelled'
              : cancelled.status === 'calendar_unverified' ? 'unverified' : 'no_appointment',
            appointmentId: parsed.appointmentId,
          },
          reasoning: `Booking tap: cancellation read ${cancelled.status}`,
        });
      }
      case 'keep_appointment': {
        const next = port.nextAppointment(message.chatId);
        return this.bookingResult(message, agentMode, action, dryRun, {
          replyText: next ? copy.kept(formatBookingStart(next.startMs, next.timeZone, locale)) : copy.noAppointment,
          booking: { kind: 'manage', appointmentId: parsed.appointmentId },
          reasoning: 'Booking tap: the customer kept the appointment',
        });
      }
      case 'reschedule_appointment': {
        const next = port.nextAppointment(message.chatId);
        const service = next
          ? services.find(s => s.serviceId === next.serviceId && s.providerId === next.providerId)
          : undefined;
        if (!next || next.appointmentId !== parsed.appointmentId || !service) {
          return this.bookingResult(message, agentMode, action, dryRun, {
            replyText: copy.noAppointment, booking: { kind: 'no_appointment' },
            reasoning: 'Booking tap: the appointment to reschedule is no longer upcoming',
          });
        }
        return this.bookingOfferTurn(message, agentMode, action, dryRun, service, locale, {
          mode: 'reschedule', appointmentId: next.appointmentId,
          reasoning: `Booking tap: offering verified slots to move the ${formatBookingStart(next.startMs, next.timeZone, locale)} appointment`,
        });
      }
      default: {
        return this.bookingHeld('Booking tap kind was not recognized; nothing was booked');
      }
    }
  }
}
