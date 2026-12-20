import {
  type McpToolDefinition,
  optionalBoolean,
  optionalNumber,
  requireService,
  requiredString,
} from '../tool-registry';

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
    description: 'Find verified free appointment slots for a service/provider in a time range. Merges local reservations with the bound external calendar (Google/Microsoft) when configured; returns status sync_stale with no slots when calendar availability cannot be verified, no_hours_published when no schedule is published, and no_slots when published hours are fully booked. Times are epoch milliseconds; slots carry the schedule timezone.',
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
    description: 'Book an appointment for a known direct contact in one call: fresh calendar verification, time-boxed hold, confirmation, and idempotent calendar write-back. When the calendar binding has meetings enabled, the confirmed appointment carries a Meet/Teams join link (meetingUrl, meetingState created); meetingState unavailable means the provider refused conferencing but the booking stands. Fails when the slot is unavailable or calendar availability cannot be verified (the owner must confirm manually in that case). contactId must be a known direct WhatsApp chat id.',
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
      const confirmed = await agenda.confirmVerified(held.appointment.id);
      if (!confirmed.appointment) {
        throw new Error(confirmed.error === 'calendar_unverified'
          ? 'Calendar availability could not be verified; the owner must confirm this booking'
          : 'Appointment could not be confirmed');
      }
      return { appointment: confirmed.appointment };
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
  {
    name: 'whatsapp_configure_public_booking_page',
    description: 'Create or update a public booking page (#461): an owner-controlled slug (served at /book/<slug>) bound to one configured service/provider schedule. Pages are off by default — enabled must be true before visitors can see slots or book. Public availability uses the same verified calendar path as every other surface and fails closed when the calendar cannot be verified. Slugs are lowercase letters, digits and hyphens (3-63 chars); reserved words are refused.',
    annotations: { destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        slug: { type: 'string', description: 'Public URL slug (lowercase, 3-63 chars)' },
        serviceId: { type: 'string', description: 'Configured service id' },
        providerId: { type: 'string', description: 'Configured provider id' },
        title: { type: 'string', description: 'Page title shown to visitors (1-120 chars)' },
        description: { type: 'string', description: 'Optional page description (max 500 chars)' },
        enabled: { type: 'boolean', description: 'True publishes the page; false keeps it dark' },
      },
      required: ['slug', 'serviceId', 'providerId', 'title', 'enabled'],
    },
    handler: async (args, ctx) => {
      const agenda = requireService(ctx.ownerAgenda, 'Owner agenda');
      const saved = agenda.publicBooking().configurePage({
        slug: requiredString(args.slug, 'slug'),
        serviceId: requiredString(args.serviceId, 'serviceId'),
        providerId: requiredString(args.providerId, 'providerId'),
        title: requiredString(args.title, 'title'),
        description: args.description === undefined ? undefined : requiredString(args.description, 'description'),
        enabled: optionalBoolean(args.enabled, 'enabled'),
      });
      if (!saved) throw new Error('Public booking page refused (slug, title, and a published schedule are required)');
      return { saved: true, path: `/book/${requiredString(args.slug, 'slug')}` };
    },
  },
  {
    name: 'whatsapp_list_public_booking_pages',
    description: 'List public booking pages with their slug, bound service/provider, title, enabled state, and public path (/book/<slug>).',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {} },
    handler: async (_args, ctx) => {
      const agenda = requireService(ctx.ownerAgenda, 'Owner agenda');
      return { pages: agenda.publicBooking().listPages() };
    },
  },
  {
    name: 'whatsapp_remove_public_booking_page',
    description: 'Remove a public booking page by slug. Existing bookings keep their manage links; no new visitor can reach the page.',
    annotations: { destructiveHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        slug: { type: 'string', description: 'Public URL slug to remove' },
      },
      required: ['slug'],
    },
    handler: async (args, ctx) => {
      const agenda = requireService(ctx.ownerAgenda, 'Owner agenda');
      if (!agenda.publicBooking().removePage(requiredString(args.slug, 'slug'))) {
        throw new Error('No public booking page with that slug');
      }
      return { removed: true };
    },
  },
  {
    name: 'whatsapp_list_public_waitlist',
    description: 'List public waitlist entries (#461): visitors who joined from a public booking page when no slot was free, with their name, phone/email, queue status (waiting/offered/accepted/expired/left), urgency tier, requested window, live offer slot, and missed-offer count. Promotion is urgency-first, then FIFO; offers are delivered to the visitor over WhatsApp with a signed claim link. Public urgency starts at 0 and is owner-controlled.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {} },
    handler: async (_args, ctx) => {
      const agenda = requireService(ctx.ownerAgenda, 'Owner agenda');
      return { entries: agenda.publicBooking().ownerWaitlist() };
    },
  },
  {
    name: 'whatsapp_remove_public_waitlist_entry',
    description: 'Remove a public waitlist entry by entryId. If the entry currently holds a promotion offer, the hold is released and the next visitor in line is offered the slot.',
    annotations: { destructiveHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        entryId: { type: 'string', description: 'Public waitlist entry id (from whatsapp_list_public_waitlist)' },
      },
      required: ['entryId'],
    },
    handler: async (args, ctx) => {
      const agenda = requireService(ctx.ownerAgenda, 'Owner agenda');
      if (!await agenda.publicBooking().ownerRemoveWaitlist(requiredString(args.entryId, 'entryId'))) {
        throw new Error('No public waitlist entry with that id');
      }
      return { removed: true };
    },
  },
  {
    name: 'whatsapp_set_public_waitlist_urgency',
    description: 'Set the urgency tier (0-3) of a waiting public waitlist entry. Higher tiers are offered freed slots first; within a tier the queue is FIFO. Visitors cannot set their own urgency — this is the owner control.',
    annotations: { destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        entryId: { type: 'string', description: 'Public waitlist entry id (from whatsapp_list_public_waitlist)' },
        urgency: { type: 'number', description: 'Urgency tier 0-3' },
      },
      required: ['entryId', 'urgency'],
    },
    handler: async (args, ctx) => {
      const agenda = requireService(ctx.ownerAgenda, 'Owner agenda');
      const urgency = optionalNumber(args.urgency, 'urgency');
      if (urgency === undefined || !Number.isSafeInteger(urgency) || urgency < 0 || urgency > 3) {
        throw new Error('urgency must be an integer between 0 and 3');
      }
      if (!agenda.publicBooking().ownerSetWaitlistUrgency(requiredString(args.entryId, 'entryId'), urgency)) {
        throw new Error('Public waitlist entry is not waiting');
      }
      return { saved: true };
    },
  },
  {
    name: 'whatsapp_get_agenda_message_settings',
    description: 'Read the agenda message settings (#461): the approved Meta templates used when a waitlist offer or booking reminder falls outside the 24-hour customer-service window (template name, language, ordered variable bindings from name/service/provider/start/link/minutes_left), whether booking reminders are enabled, and the reminder lead time in minutes. Out-of-window messages with no usable template hold with an owner-visible reason instead of dropping.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {} },
    handler: async (_args, ctx) => {
      const agenda = requireService(ctx.ownerAgenda, 'Owner agenda');
      return { settings: agenda.messageSettings() };
    },
  },
  {
    name: 'whatsapp_set_agenda_message_settings',
    description: 'Save agenda message settings (#461). offerTemplate/reminderTemplate are {name, language, variables} or null; variables bind the template body {{1}}..{{n}} in order to agenda values (name, service, provider, start, link, minutes_left). Saving validates against the synced Meta template registry and refuses unapproved, missing, header-media, or mis-bound templates with the reason. reminderLeadMinutes is 15..10080 (default 1440).',
    annotations: { destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        offerTemplate: {
          type: ['object', 'null'],
          description: 'Template for out-of-window waitlist offers, or null',
          properties: {
            name: { type: 'string', description: 'Approved Meta template name' },
            language: { type: 'string', description: 'Template language code, e.g. en_US or ar' },
            variables: {
              type: 'array', items: { type: 'string' },
              description: 'Ordered bindings: name, service, provider, start, link, minutes_left',
            },
          },
          required: ['name', 'language', 'variables'],
        },
        reminderTemplate: {
          type: ['object', 'null'],
          description: 'Template for out-of-window booking reminders, or null',
          properties: {
            name: { type: 'string', description: 'Approved Meta template name' },
            language: { type: 'string', description: 'Template language code, e.g. en_US or ar' },
            variables: {
              type: 'array', items: { type: 'string' },
              description: 'Ordered bindings: name, service, provider, start, link, minutes_left',
            },
          },
          required: ['name', 'language', 'variables'],
        },
        remindersEnabled: { type: 'boolean', description: 'Send booking reminders before confirmed appointments' },
        reminderLeadMinutes: { type: 'number', description: 'Minutes before start to send the reminder (15..10080)' },
      },
    },
    handler: async (args, ctx) => {
      const agenda = requireService(ctx.ownerAgenda, 'Owner agenda');
      const result = agenda.setMessageSettings(args);
      if (!result.saved) throw new Error(result.errors.join('; '));
      return { saved: true, settings: agenda.messageSettings() };
    },
  },
  {
    name: 'whatsapp_list_agenda_consent_aliases',
    description: 'List consent-based identity aliases (#461): public visitors whose explicit booking/waitlist form consent bound their phone as a WhatsApp delivery identity, so offers and reminders reach people who never messaged the business. Each alias shows its chat id, state (active or revoked), consent moment, and revoke moment. An alias is a delivery binding only, never identity proof; it upgrades in place when the phone messages the business.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {} },
    handler: async (_args, ctx) => {
      const agenda = requireService(ctx.ownerAgenda, 'Owner agenda');
      return { aliases: agenda.consentAliases() };
    },
  },
  {
    name: 'whatsapp_revoke_agenda_consent_alias',
    description: 'Revoke one consent-based identity alias (#461) by its WhatsApp chat id (digits@s.whatsapp.net). The alias stops binding immediately and every pending agenda offer/reminder to that chat is superseded, so nothing sends on stale consent. A later fresh form consent can rebind; replayed pre-revoke consent cannot.',
    annotations: { destructiveHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        jid: { type: 'string', description: 'WhatsApp chat id of the alias, e.g. 201012345678@s.whatsapp.net' },
      },
      required: ['jid'],
    },
    handler: async (args, ctx) => {
      const agenda = requireService(ctx.ownerAgenda, 'Owner agenda');
      const jid = requiredString(args.jid, 'jid');
      if (!/^[0-9]{5,20}@s\.whatsapp\.net$/.test(jid)) {
        throw new Error('jid must be a direct phone chat id (digits@s.whatsapp.net)');
      }
      return { revoked: agenda.revokeConsentAlias(jid) };
    },
  },
  {
    name: 'whatsapp_list_appointments',
    description: 'List appointments (held, confirmed, attended, no_show) overlapping a time range, with calendar sync state and Meet/Teams meeting link state (meetingUrl when meetingState is created). Times are epoch milliseconds.',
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
      return { appointments: agenda.listAppointments(requiredMs(args.fromMs, 'fromMs'), requiredMs(args.toMs, 'toMs')) };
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
