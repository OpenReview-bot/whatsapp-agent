import {
  type McpToolDefinition,
  optionalBoolean,
  optionalNumber,
  requireService,
  requiredString,
} from '../tool-registry';
import { agendaSettingsTools } from './agenda-settings-tools';

// #461: booking tools over the owner agenda. Every tool goes through the
// verified paths (fresh calendar read on hold/confirm/reschedule, fail-closed
// calendar_unverified), so the MCP surface can never offer a slot the REST
// surface would refuse. Mutating tools are not readOnly: the mutating-tool
// approval gate applies exactly as it does to sends.
function requiredMs(value: unknown, field: string): number {
  const ms = optionalNumber(value, field);
  if (ms === undefined || !Number.isSafeInteger(ms) || ms <= 0) {
    throw new Error(`${field} must be a positive epoch-millisecond integer`);
  }
  return ms;
}

export const agendaTools: McpToolDefinition[] = [
  {
    name: 'whatsapp_find_free_slots',
    description: 'Find verified free appointment slots for a service/provider in a time range. Merges local reservations with the bound external calendar (Google/Microsoft) when configured; when a person filter is configured for the binding or schedule, external events block only when they verifiably involve a listed person (organizer or non-declined attendee) and the result carries the effective personFilter — unverifiable party data still blocks. Returns status sync_stale with no slots when calendar availability cannot be verified, no_hours_published when no schedule is published, and no_slots when published hours are fully booked. Times are epoch milliseconds; slots carry the schedule timezone.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        serviceId: { type: 'string', description: 'Configured service id' },
        providerId: { type: 'string', description: 'Configured provider id' },
        fromMs: { type: 'number', description: 'Range start, epoch milliseconds' },
        toMs: { type: 'number', description: 'Range end, epoch milliseconds (max 7 days)' },
      },
      required: ['serviceId', 'providerId', 'fromMs', 'toMs'],
    },
    handler: async (args, ctx) => {
      const agenda = requireService(ctx.ownerAgenda, 'Owner agenda');
      return agenda.slotsVerified(
        requiredString(args.serviceId, 'serviceId'), requiredString(args.providerId, 'providerId'),
        requiredMs(args.fromMs, 'fromMs'), requiredMs(args.toMs, 'toMs'));
    },
  },
  {
    name: 'whatsapp_book_appointment',
    description: 'Book an appointment for a known direct contact in one call: fresh calendar verification, time-boxed hold, confirmation, and idempotent calendar write-back. When the calendar binding has meetings enabled, the confirmed appointment carries a Meet/Teams join link (meetingUrl, meetingState created); meetingState unavailable means the provider refused conferencing but the booking stands. When the service carries payment terms, the hold is payment_pending instead of confirmed: the result carries the payment view with the hosted checkout link to relay to the customer, and the booking confirms only when the provider\'s signed payment webhook verifies (or the owner marks it paid) — never tell the customer the booking is confirmed before then. Fails when the slot is unavailable or calendar availability cannot be verified (the owner must confirm manually in that case). contactId must be a known direct WhatsApp chat id.',
    annotations: { destructiveHint: false, idempotentHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        serviceId: { type: 'string', description: 'Configured service id' },
        providerId: { type: 'string', description: 'Configured provider id' },
        contactId: { type: 'string', description: 'Known direct contact chat id (…@s.whatsapp.net)' },
        startMs: { type: 'number', description: 'Slot start, epoch milliseconds (from whatsapp_find_free_slots)' },
      },
      required: ['serviceId', 'providerId', 'contactId', 'startMs'],
    },
    handler: async (args, ctx) => {
      const agenda = requireService(ctx.ownerAgenda, 'Owner agenda');
      const held = await agenda.holdVerified({
        serviceId: requiredString(args.serviceId, 'serviceId'),
        providerId: requiredString(args.providerId, 'providerId'),
        contactId: requiredString(args.contactId, 'contactId'),
        startMs: requiredMs(args.startMs, 'startMs'),
      });
      if (!held.appointment) {
        throw new Error(held.error === 'calendar_unverified'
          ? 'Calendar availability could not be verified; the owner must confirm this booking'
          : 'Appointment slot unavailable');
      }
      const payment = agenda.paymentView(held.appointment);
      if (payment && payment.state === 'payment_pending') {
        // Priced service: the hold stands payment_pending; relay the
        // hosted checkout link — the signed webhook confirms.
        return { appointment: held.appointment, payment };
      }
      const confirmed = await agenda.confirmVerified(held.appointment.id);
      if (!confirmed.appointment) {
        throw new Error(confirmed.error === 'calendar_unverified'
          ? 'Calendar availability could not be verified; the owner must confirm this booking'
          : confirmed.error === 'payment_pending'
            ? 'Booking is payment_pending; the customer must complete the checkout link first'
            : 'Appointment could not be confirmed');
      }
      return { appointment: confirmed.appointment, payment: agenda.paymentView(confirmed.appointment) };
    },
  },
  {
    name: 'whatsapp_reschedule_appointment',
    description: 'Move a held or confirmed appointment to a new start time with fresh calendar verification and calendar write-back. The freed slot is offered to the waitlist.',
    annotations: { destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appointmentId: { type: 'string', description: 'Appointment id' },
        startMs: { type: 'number', description: 'New slot start, epoch milliseconds' },
      },
      required: ['appointmentId', 'startMs'],
    },
    handler: async (args, ctx) => {
      const agenda = requireService(ctx.ownerAgenda, 'Owner agenda');
      const moved = await agenda.rescheduleVerified(
        requiredString(args.appointmentId, 'appointmentId'), requiredMs(args.startMs, 'startMs'));
      if (!moved.appointment) {
        throw new Error(moved.error === 'calendar_unverified'
          ? 'Calendar availability could not be verified; the owner must confirm this change'
          : 'Appointment could not be rescheduled');
      }
      return { appointment: moved.appointment };
    },
  },
  {
    name: 'whatsapp_cancel_appointment',
    description: 'Cancel a held or confirmed appointment, delete its external calendar event, and offer the freed slot to the waitlist.',
    annotations: { destructiveHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        appointmentId: { type: 'string', description: 'Appointment id' },
      },
      required: ['appointmentId'],
    },
    handler: async (args, ctx) => {
      const agenda = requireService(ctx.ownerAgenda, 'Owner agenda');
      const cancelled = await agenda.cancelVerified(requiredString(args.appointmentId, 'appointmentId'));
      if (!cancelled.appointment) throw new Error('Appointment could not be cancelled');
      return { appointment: cancelled.appointment };
    },
  },
  {
    name: 'whatsapp_join_waitlist',
    description: 'Join a known direct contact to the appointment waitlist for a service/provider window. Requires explicit consent (consent must be true — the contact agreed to be offered freed slots). Promotion is urgency-first, then FIFO; an offer is a time-boxed hold the contact accepts by confirming.',
    annotations: { destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        serviceId: { type: 'string', description: 'Configured service id' },
        providerId: { type: 'string', description: 'Configured provider id' },
        contactId: { type: 'string', description: 'Known direct contact chat id (…@s.whatsapp.net)' },
        earliestMs: { type: 'number', description: 'Earliest acceptable slot start, epoch milliseconds' },
        latestMs: { type: 'number', description: 'Latest acceptable slot start, epoch milliseconds (max 62 days out)' },
        urgency: { type: 'number', description: 'Urgency tier 0-3 (default 0); higher is offered first' },
        consent: { type: 'boolean', description: 'Must be true: the contact consented to waitlist offers' },
      },
      required: ['serviceId', 'providerId', 'contactId', 'earliestMs', 'latestMs', 'consent'],
    },
    handler: async (args, ctx) => {
      const agenda = requireService(ctx.ownerAgenda, 'Owner agenda');
      const urgency = optionalNumber(args.urgency, 'urgency');
      if (urgency !== undefined && (!Number.isSafeInteger(urgency) || urgency < 0 || urgency > 3)) {
        throw new Error('urgency must be an integer between 0 and 3');
      }
      const entry = agenda.joinWaitlist({
        serviceId: requiredString(args.serviceId, 'serviceId'),
        providerId: requiredString(args.providerId, 'providerId'),
        contactId: requiredString(args.contactId, 'contactId'),
        earliestMs: requiredMs(args.earliestMs, 'earliestMs'),
        latestMs: requiredMs(args.latestMs, 'latestMs'),
        urgency,
        consent: optionalBoolean(args.consent, 'consent'),
      });
      if (!entry) throw new Error('Waitlist join refused (consent, known contact, and a published schedule are required)');
      await agenda.promote();
      return { entry: agenda.waitlistEntry(entry.id) ?? entry };
    },
  },
  ...agendaSettingsTools,
  {
    name: 'whatsapp_list_appointments',
    description: 'List appointments (held, confirmed, attended, no_show) overlapping a time range, with calendar sync state, Meet/Teams meeting link state (meetingUrl when meetingState is created), and the payment view for priced services (payment_pending with the hosted checkout link until a verified payment confirms). Times are epoch milliseconds.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        fromMs: { type: 'number', description: 'Range start, epoch milliseconds' },
        toMs: { type: 'number', description: 'Range end, epoch milliseconds' },
      },
      required: ['fromMs', 'toMs'],
    },
    handler: async (args, ctx) => {
      const agenda = requireService(ctx.ownerAgenda, 'Owner agenda');
      return {
        appointments: agenda.listAppointments(requiredMs(args.fromMs, 'fromMs'), requiredMs(args.toMs, 'toMs'))
          .map(appointment => Object.assign({}, appointment, { payment: agenda.paymentView(appointment) })),
      };
    },
  },
  {
    name: 'whatsapp_offer_booking_slots',
    description: 'Send a customer an interactive booking offer (#461 moderator booking lane): verified free slots for a service/provider as tappable choices (native buttons/list on Meta, numbered text on Baileys). The customer taps a slot, the system holds it with a fresh calendar verification, and a confirm tap books it — a slot taken in between re-offers fresh times instead of double-booking. Only verified slots are ever offered; when the calendar cannot be verified the offer is refused and the owner must confirm manually. chatId must be a known direct WhatsApp chat id.',
    annotations: { destructiveHint: false, idempotentHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        chatId: { type: 'string', description: 'Known direct contact chat id (…@s.whatsapp.net)' },
        serviceId: { type: 'string', description: 'Configured service id' },
        providerId: { type: 'string', description: 'Configured provider id' },
        locale: { type: 'string', description: 'Offer language: ar or en (default ar)' },
      },
      required: ['chatId', 'serviceId', 'providerId'],
    },
    handler: async (args, ctx) => {
      const agenda = requireService(ctx.ownerAgenda, 'Owner agenda');
      const chatId = requiredString(args.chatId, 'chatId');
      if (!/^[0-9]{5,20}@s\.whatsapp\.net$/.test(chatId)) {
        throw new Error('chatId must be a direct phone chat id (digits@s.whatsapp.net)');
      }
      const locale = args.locale === undefined ? 'ar' : args.locale;
      if (locale !== 'ar' && locale !== 'en') throw new Error('locale must be ar or en');
      const result = await agenda.sendBookingOffer({
        chatId,
        serviceId: requiredString(args.serviceId, 'serviceId'),
        providerId: requiredString(args.providerId, 'providerId'),
        locale,
      });
      if (!('offer' in result)) {
        throw new Error(result.error === 'sync_stale'
          ? 'Calendar availability could not be verified; the owner must confirm this booking'
          : `Booking offer refused: ${result.error}`);
      }
      return { offer: result.offer, delivered: result.delivered };
    },
  },
  {
    name: 'whatsapp_list_booking_offers',
    description: 'List in-chat booking offers (#461): each offer shows its chat, service/provider, mode (book or reschedule), the verified slots it carried, its state (offered, held, confirmed, lapsed, superseded, cancelled), the appointment it produced, and its expiry. Use it to audit what the moderator offered and how each offer settled.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {} },
    handler: async (_args, ctx) => {
      const agenda = requireService(ctx.ownerAgenda, 'Owner agenda');
      return { offers: agenda.listBookingOffers() };
    },
  },
];
