import { getSharedBookingService } from '../../agenda';
import { buildSlotOffer } from '../../agenda/slot-offers';
import {
  type McpToolDefinition,
  optionalNumber,
  optionalString,
  requiredString,
  resolveBrandId,
} from '../tool-registry';

/**
 * Agent booking tools (DeskcommCRM MCP twin `crm_find_free_slots`): the agent
 * checks and holds in one call, never quoting a slot the engine did not
 * verify. Stale calendar sync returns `sync_stale` so the moderator falls
 * back to "the owner will confirm" instead of inventing availability.
 */

function booking(ctx: { dataDir?: string }) {
  return getSharedBookingService(ctx.dataDir);
}

export const agendaTools: McpToolDefinition[] = [
  {
    name: 'whatsapp_find_free_slots',
    description: 'Find verified free appointment slots for a service. Returns instants plus the rule timezone; status distinguishes no_hours_published, no_slots and sync_stale (owner must confirm).',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        brandId: { type: 'string' },
        serviceId: { type: 'string' },
        fromMs: { type: 'number', description: 'Range start (epoch ms); default now' },
        days: { type: 'number', description: 'Range length in days (default 7, max 31)' },
        providerId: { type: 'string' },
        locale: { type: 'string', description: 'en or ar for the ready-to-send offer text' },
      },
      required: ['serviceId'],
    },
    handler: async (args, ctx) => {
      const service = booking(ctx);
      const brandId = resolveBrandId(args.brandId);
      const serviceId = requiredString(args.serviceId, 'serviceId');
      const nowMs = Date.now();
      const fromMs = optionalNumber(args.fromMs, 'fromMs') ?? nowMs;
      const days = Math.min(31, Math.max(1, optionalNumber(args.days, 'days') ?? 7));
      const result = await service.findFreeSlots({
        brandId, serviceId, fromMs, toMs: fromMs + days * 86_400_000, nowMs,
        providerId: optionalString(args.providerId, 'providerId'),
      });
      const agendaService = service.agendaStore.getService(brandId, serviceId);
      const offer = result.status === 'ok' && result.timeZone
        ? buildSlotOffer({
          slots: result.slots, timeZone: result.timeZone,
          serviceName: agendaService?.name ?? serviceId,
          locale: args.locale === 'ar' ? 'ar' : 'en',
        })
        : undefined;
      return { status: result.status, timeZone: result.timeZone, slots: result.slots.slice(0, 50), offer };
    },
  },
  {
    name: 'whatsapp_book_appointment',
    description: 'Check and hold an appointment slot in one call. The hold expires (default 24h) unless confirmed. Fails closed with a reason when the slot is taken, unverifiable, or the contact is staff/a group.',
    readOnly: false,
    annotations: { readOnlyHint: false, idempotentHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        brandId: { type: 'string' },
        serviceId: { type: 'string' },
        contactId: { type: 'string' },
        startMs: { type: 'number', description: 'Slot start instant from whatsapp_find_free_slots' },
        providerId: { type: 'string' },
        confirm: { type: 'boolean', description: 'Confirm immediately after holding' },
      },
      required: ['serviceId', 'contactId', 'startMs'],
    },
    handler: async (args, ctx) => {
      const service = booking(ctx);
      const nowMs = Date.now();
      const result = await service.book({
        brandId: resolveBrandId(args.brandId),
        serviceId: requiredString(args.serviceId, 'serviceId'),
        contactId: requiredString(args.contactId, 'contactId'),
        startMs: optionalNumber(args.startMs, 'startMs') ?? Number.NaN,
        nowMs,
        providerId: optionalString(args.providerId, 'providerId'),
      });
      if (!result.ok) return { booked: false, reason: result.reason };
      const appointment = args.confirm === true
        ? service.confirm(result.appointment.id, nowMs) ?? result.appointment
        : result.appointment;
      return { booked: true, appointment };
    },
  },
  {
    name: 'whatsapp_reschedule_appointment',
    description: 'Move an appointment to a new verified slot, freeing the old one for the waitlist.',
    readOnly: false,
    annotations: { readOnlyHint: false, idempotentHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        appointmentId: { type: 'string' },
        startMs: { type: 'number' },
      },
      required: ['appointmentId', 'startMs'],
    },
    handler: async (args, ctx) => {
      const result = await booking(ctx).reschedule(
        requiredString(args.appointmentId, 'appointmentId'),
        optionalNumber(args.startMs, 'startMs') ?? Number.NaN,
        Date.now(),
      );
      return result.ok ? { rescheduled: true, appointment: result.appointment } : { rescheduled: false, reason: result.reason };
    },
  },
  {
    name: 'whatsapp_cancel_appointment',
    description: 'Cancel an appointment; the freed slot is offered to the highest-urgency waitlist entry.',
    readOnly: false,
    annotations: { readOnlyHint: false, idempotentHint: true },
    inputSchema: {
      type: 'object',
      properties: { appointmentId: { type: 'string' } },
      required: ['appointmentId'],
    },
    handler: async (args, ctx) => {
      const result = booking(ctx).cancel(requiredString(args.appointmentId, 'appointmentId'), Date.now());
      return result ? { cancelled: true, appointment: result.appointment, waitlistOffer: result.offer ?? null } : { cancelled: false };
    },
  },
  {
    name: 'whatsapp_join_waitlist',
    description: 'Add a contact to a service waitlist. Requires explicit consent (consent must be true); urgency 0-10 orders promotion.',
    readOnly: false,
    annotations: { readOnlyHint: false, idempotentHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        brandId: { type: 'string' },
        serviceId: { type: 'string' },
        contactId: { type: 'string' },
        consent: { type: 'boolean', description: 'Must be true: the contact agreed to be waitlisted' },
        urgency: { type: 'number' },
      },
      required: ['serviceId', 'contactId', 'consent'],
    },
    handler: async (args, ctx) => {
      const result = booking(ctx).joinWaitlist({
        brandId: resolveBrandId(args.brandId),
        serviceId: requiredString(args.serviceId, 'serviceId'),
        contactId: requiredString(args.contactId, 'contactId'),
        consent: args.consent === true,
        urgency: optionalNumber(args.urgency, 'urgency'),
        nowMs: Date.now(),
      });
      return result.ok ? { joined: true, entryId: result.entryId } : { joined: false, reason: result.reason };
    },
  },
  {
    name: 'whatsapp_list_appointments',
    description: 'List appointments and the waitlist queue for a brand (Agenda page data).',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        brandId: { type: 'string' },
        fromMs: { type: 'number' },
        days: { type: 'number' },
      },
    },
    handler: async (args, ctx) => {
      const service = booking(ctx);
      const brandId = resolveBrandId(args.brandId);
      const fromMs = optionalNumber(args.fromMs, 'fromMs') ?? Date.now();
      const days = Math.min(62, Math.max(1, optionalNumber(args.days, 'days') ?? 7));
      return {
        appointments: service.agendaStore.listAppointments(brandId, { fromMs, toMs: fromMs + days * 86_400_000 }),
        waitlist: service.agendaStore.listWaitlist(brandId),
        services: service.agendaStore.listServices(brandId),
      };
    },
  },
];
