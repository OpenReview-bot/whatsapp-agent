import {
  type McpToolDefinition,
  optionalBoolean,
  optionalNumber,
  requireService,
  requiredString,
} from '../tool-registry';

/**
 * #461 agenda settings tools: reminder channels, deliveries, suppressions and opt-outs, booking
 * payments, public booking pages and waitlist, message settings and consent aliases. Listed in
 * the middle of the agenda tools; split out of agenda.ts for #270.
 */
export const agendaSettingsTools: McpToolDefinition[] = [
  {
    name: 'whatsapp_get_reminder_channels',
    description: 'Read the appointment reminder channel state: per-service WhatsApp/email/SMS enablement and lead minutes (WhatsApp reminders run through the unified delivery ledger and the SendLedger; unconfigured services default to a 1440-minute WhatsApp lead), WhatsApp send readiness, transport readiness (SMTP/SMS webhook configured by env-var name only — values are never returned), inbound opt-out readiness (signed SMS STOP webhook and email unsubscribe link configured or not), delivery counts by honest state (sent, failed, dead, suppressed, unconfigured, no_address, missed, uncertain, held), and the suppression count.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {} },
    handler: async (_args, ctx) => {
      const agenda = requireService(ctx.ownerAgenda, 'Owner agenda');
      return {
        schedules: agenda.listSchedules().map(s => ({
          serviceId: s.serviceId, providerId: s.providerId, reminderChannels: s.reminderChannels,
        })),
        ...agenda.reminderStatus(),
      };
    },
  },
  {
    name: 'whatsapp_set_reminder_channels',
    description: 'Configure appointment reminders on every channel. Set reminderChannels on a service schedule (leadMinutes 1-3 values between 5 and 10080; whatsapp/email/sms booleans, whatsapp defaults on; null restores the default 1440-minute WhatsApp reminder) and/or the brand transports (SMTP and SMS webhook referenced by env-var NAME only — secret values are refused; whatsappTemplate names an approved Meta template for out-of-24h-window WhatsApp reminders, validated against the synced registry at save; whatsappTestNumber is the owner\'s own number, the only WhatsApp test-send target). WhatsApp reminders send through the SendLedger as deterministic intents linked to their delivery rows; out-of-window Meta reminders ride the configured template or hold with a named reason; email/SMS sends fail closed as unconfigured until the named env vars resolve; every attempt is audited in the delivery ledger.',
    annotations: { destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        serviceId: { type: 'string', description: 'Service id (required with reminderChannels)' },
        providerId: { type: 'string', description: 'Provider id (required with reminderChannels)' },
        reminderChannels: {
          type: 'object',
          description: 'Per-service channels: { leadMinutes: number[], email: boolean, sms: boolean, whatsapp?: boolean } or null for the default WhatsApp reminder',
        },
        transports: {
          type: 'object',
          description: 'Brand transports by env-var name: { smtp: { hostEnv, portEnv?, secure: tls|starttls|plain, userEnv?, passEnv?, fromEnv } | null, smsWebhook: { urlEnv, secretEnv } | null, optout?: { smsSecretEnv?, emailSecretEnv?, publicBaseUrlEnv? } | null, whatsappTemplate?: { name, languageCode, bindings: (name|service|provider|start|link|minutes_left)[] } | null, whatsappTestNumber?: string | null } — optout names the inbound SMS webhook secret, the email unsubscribe signing secret, and the public base URL for unsubscribe links; whatsappTemplate must be an approved body-only Meta template whose body variable count matches the bindings',
        },
      },
    },
    handler: async (args, ctx) => {
      const agenda = requireService(ctx.ownerAgenda, 'Owner agenda');
      if (args.transports !== undefined) {
        const saved = agenda.configureReminderTransportsDetailed(args.transports);
        if (!saved.ok) {
          throw new Error(`Invalid reminder transports: ${saved.reason ?? 'invalid_transports'} (env-var names only; SMTP credentials are all-or-none; whatsappTemplate must be registry-approved)`);
        }
      }
      if (args.reminderChannels !== undefined) {
        const serviceId = requiredString(args.serviceId, 'serviceId');
        const providerId = requiredString(args.providerId, 'providerId');
        const current = agenda.listSchedules().find(s => s.serviceId === serviceId && s.providerId === providerId);
        if (!current) throw new Error('No published schedule for service/provider');
        if (!agenda.configure({ ...current, reminderChannels: args.reminderChannels })) {
          throw new Error('Invalid reminderChannels (leadMinutes 5-10080, max 3, unique; a channel needs at least one lead)');
        }
      }
      return agenda.reminderStatus();
    },
  },
  {
    name: 'whatsapp_test_reminder_channel',
    description: 'Send an owner test message proving one reminder channel end-to-end. Email/SMS tests go to the given address (suppression still applies). WhatsApp tests go ONLY to the owner\'s configured whatsappTestNumber — any other address is refused (test_send_owner_only), never a customer — through the unified delivery ledger as a transactional SendLedger intent, deterministic per 5-minute bucket and rate-limited to 5 fresh sends per hour; the result carries the ledger\'s honest state.',
    annotations: { destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        channel: { type: 'string', description: 'whatsapp | email | sms' },
        address: { type: 'string', description: 'Test destination (for whatsapp: the owner\'s own configured number)' },
      },
      required: ['channel', 'address'],
    },
    handler: async (args, ctx) => {
      const agenda = requireService(ctx.ownerAgenda, 'Owner agenda');
      const channel = requiredString(args.channel, 'channel');
      if (channel !== 'whatsapp' && channel !== 'email' && channel !== 'sms') {
        throw new Error('channel must be whatsapp, email, or sms');
      }
      return agenda.testReminder(channel, requiredString(args.address, 'address'));
    },
  },
  {
    name: 'whatsapp_list_reminder_deliveries',
    description: 'List audited reminder deliveries on every channel (WhatsApp, email, SMS) with honest states (pending, sent, failed with retry time, dead, suppressed, unconfigured, no_address, skipped_cancelled, missed, uncertain, held), attempt counts, and typed failure codes. WhatsApp rows link to their SendLedger intent (sendIntentId, sendRevision), name the route the last attempt took (sendRoute: text | template), carry kind (reminder | test — owner test-sends), and hold with named reasons when an out-of-window reminder cannot use its template (template_not_configured, template_unapproved, template_variable_missing, dispatch_blocked). The live unified state (unifiedState: sending/sent/uncertain/…) joins the SendLedger state and native message id — the SendLedger is the send-state source of truth, this ledger owns scheduling and suppression.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Max deliveries to return (default 100, max 500)' },
      },
    },
    handler: async (args, ctx) => {
      const agenda = requireService(ctx.ownerAgenda, 'Owner agenda');
      const limit = optionalNumber(args.limit, 'limit');
      return { deliveries: agenda.listReminderDeliveries(limit ?? 100) };
    },
  },
  {
    name: 'whatsapp_manage_reminder_suppression',
    description: 'Record or lift an email/SMS reminder opt-out for one address (email address or phone number). Suppressed addresses are never sent to, on any service; a contact who opted out of engagement entirely is suppressed on both channels automatically. Also sets a contact\'s reminder addresses (email, SMS phone override, locale) when contactId is given.',
    annotations: { destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', description: 'suppress | unsuppress | set_contact' },
        channel: { type: 'string', description: 'email | sms (suppress/unsuppress)' },
        address: { type: 'string', description: 'Email address or phone number (suppress/unsuppress)' },
        reason: { type: 'string', description: 'Optional opt-out reason (suppress)' },
        contactId: { type: 'string', description: 'Known direct contact chat id (set_contact)' },
        email: { type: 'string', description: 'Contact email for reminders, or null to clear (set_contact)' },
        smsPhone: { type: 'string', description: 'Contact SMS number override, or null for the WhatsApp number (set_contact)' },
        locale: { type: 'string', description: 'ar | en reminder copy locale, or null to follow the chat (set_contact)' },
      },
      required: ['action'],
    },
    handler: async (args, ctx) => {
      const agenda = requireService(ctx.ownerAgenda, 'Owner agenda');
      const action = requiredString(args.action, 'action');
      if (action === 'set_contact') {
        const contactId = requiredString(args.contactId, 'contactId');
        const email = args.email === null || args.email === undefined ? null : requiredString(args.email, 'email');
        const smsPhone = args.smsPhone === null || args.smsPhone === undefined ? null : requiredString(args.smsPhone, 'smsPhone');
        const locale = args.locale === null || args.locale === undefined ? null : requiredString(args.locale, 'locale');
        if (locale !== null && locale !== 'ar' && locale !== 'en') throw new Error('locale must be ar or en');
        if (!agenda.setReminderContact(contactId, { email, smsPhone, locale })) {
          throw new Error('Reminder contact refused (known direct contact and valid addresses required)');
        }
        return { contact: agenda.reminderContact(contactId) };
      }
      const channel = requiredString(args.channel, 'channel');
      if (channel !== 'email' && channel !== 'sms') throw new Error('channel must be email or sms');
      const address = requiredString(args.address, 'address');
      if (action === 'suppress') {
        const reason = args.reason === undefined ? undefined : requiredString(args.reason, 'reason');
        if (!agenda.suppressReminderAddress(channel, address, reason)) throw new Error('Invalid address for channel');
        return { suppressions: agenda.listReminderSuppressions() };
      }
      if (action === 'unsuppress') {
        if (!agenda.unsuppressReminderAddress(channel, address)) throw new Error('No suppression for address');
        return { suppressions: agenda.listReminderSuppressions() };
      }
      throw new Error('action must be suppress, unsuppress, or set_contact');
    },
  },
  {
    name: 'whatsapp_list_reminder_optouts',
    description: 'List the email/SMS reminder opt-out audit trail and current suppressions. Events record every accepted inbound opt-out (SMS STOP/START keywords ar/en via the signed webhook, email unsubscribe clicks and reversals) and owner suppression actions, with the normalized keyword that matched — never raw message text. Suppressions carry their source (owner, sms_webhook, email_unsubscribe) and take effect before the next transport attempt.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Max events to return (default 100, max 500)' },
      },
    },
    handler: async (args, ctx) => {
      const agenda = requireService(ctx.ownerAgenda, 'Owner agenda');
      const limit = optionalNumber(args.limit, 'limit');
      return {
        optout: agenda.reminderStatus().optout,
        suppressions: agenda.listReminderSuppressions(),
        events: agenda.listOptoutEvents(limit ?? 100),
      };
    },
  },
  {
    name: 'whatsapp_get_booking_payments',
    description: 'Read the booking payment slot state: brand payment config (env-var names only — values are never returned), whether the checkout endpoint and confirmation webhook resolve, how many services carry payment terms, payment counts by state (pending, paid, paid_manual, failed, expired, voided, refund_pending, refunded, deposit_paid, balance_pending, balance_overdue, partially_refunded), and recent payment rows with amount, currency, deposit/balance split, hosted checkout links, refunded totals, and typed failure codes. Payments are off by default; a priced service holds bookings payment_pending until the provider\'s signed webhook verifies payment, and a deposit service confirms on the verified deposit with the balance collected afterwards.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Max payment rows to return (default 100, max 500)' },
      },
    },
    handler: async (args, ctx) => {
      const agenda = requireService(ctx.ownerAgenda, 'Owner agenda');
      const limit = optionalNumber(args.limit, 'limit');
      return {
        ...agenda.paymentStatus(),
        schedules: agenda.listSchedules().map(s => ({
          serviceId: s.serviceId, providerId: s.providerId, payment: s.payment,
        })),
        payments: agenda.listPayments(limit ?? 100),
      };
    },
  },
  {
    name: 'whatsapp_set_booking_payments',
    description: 'Configure the booking payment slot and per-service prices. Set the brand slot by env-var NAME only (checkoutEndpointEnv: HTTPS create-checkout endpoint; apiSecretEnv: signs create calls; webhookSecretEnv: verifies confirmation webhooks — secret values and raw URLs are refused; null turns the slot off) and/or a service price (payment: { amountMinor, currency, deposit? } with an ISO 4217 two-decimal currency, or null for no charge). The optional deposit split is { kind: "amount", amountMinor } (1..price-1) or { kind: "percent", percent } (integer 1-99, floored to minor units), each optionally with balanceDueHoursBefore (0-720, default 0 = due at appointment start): the booking then confirms on a verified deposit and the balance is collected via a second hosted link that rides the appointment reminders; an overdue balance never auto-cancels the booking. No card data ever touches this system: the provider mints hosted checkout links and confirms by signed webhook. A priced booking confirms only on a verified payment (or deposit) or an owner manual mark.',
    annotations: { destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        config: {
          type: 'object',
          description: 'Brand payment slot by env-var name: { checkoutEndpointEnv, apiSecretEnv, webhookSecretEnv } or null to turn payments off',
        },
        serviceId: { type: 'string', description: 'Service id (required with payment)' },
        providerId: { type: 'string', description: 'Provider id (required with payment)' },
        payment: {
          type: 'object',
          description: 'Service price: { amountMinor: integer >= 1, currency: ISO 4217 two-decimal code, deposit?: { kind: "amount", amountMinor } | { kind: "percent", percent } with optional balanceDueHoursBefore 0-720 } or null for no charge',
        },
      },
    },
    handler: async (args, ctx) => {
      const agenda = requireService(ctx.ownerAgenda, 'Owner agenda');
      if (args.config !== undefined) {
        const saved = agenda.configureBookingPayments(args.config);
        if (!saved.ok) {
          throw new Error(`Invalid payment config: ${saved.reason ?? 'invalid_payment_config'} (env-var names only; the checkout endpoint must resolve to a public HTTPS URL)`);
        }
      }
      if (args.payment !== undefined) {
        const serviceId = requiredString(args.serviceId, 'serviceId');
        const providerId = requiredString(args.providerId, 'providerId');
        const current = agenda.listSchedules().find(s => s.serviceId === serviceId && s.providerId === providerId);
        if (!current) throw new Error('No published schedule for service/provider');
        if (!agenda.configure({ ...current, payment: args.payment })) {
          throw new Error('Invalid payment terms (amountMinor integer 1-99999999; currency an ISO 4217 two-decimal code)');
        }
      }
      return agenda.paymentStatus();
    },
  },
  {
    name: 'whatsapp_manage_booking_payment',
    description: 'Act on one booking payment, leg-aware on deposit bookings: retry (mint a fresh hosted checkout link for the outstanding leg — deposit on a live unpaid hold, balance on a confirmed deposit booking), mark_paid (owner received the outstanding leg outside the provider, e.g. cash — a deposit mark confirms the booking and mints the balance link, a balance mark settles as paid_manual), request_refund (paid booking owes a refund of everything verified as received; state refund_pending), complete_refund (owner confirms the provider refund actually happened; optional amountMinor completes part of it, leaving the remainder due as partially_refunded — over-refunding is refused). Refunds are honest-manual: this system never claims a provider refund it did not make. Actions are forward-only; a refused transition throws.',
    annotations: { destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', description: 'retry | mark_paid | request_refund | complete_refund' },
        appointmentId: { type: 'string', description: 'Appointment id' },
        amountMinor: { type: 'number', description: 'complete_refund only: partial refund amount in minor units (default: everything still due)' },
      },
      required: ['action', 'appointmentId'],
    },
    handler: async (args, ctx) => {
      const agenda = requireService(ctx.ownerAgenda, 'Owner agenda');
      const action = requiredString(args.action, 'action');
      const appointmentId = requiredString(args.appointmentId, 'appointmentId');
      const amountMinor = optionalNumber(args.amountMinor, 'amountMinor');
      const payment = action === 'retry' ? await agenda.retryBookingPayment(appointmentId)
        : action === 'mark_paid' ? await agenda.markBookingPaidManual(appointmentId)
          : action === 'request_refund' ? agenda.requestBookingRefund(appointmentId)
            : action === 'complete_refund' ? agenda.completeBookingRefund(appointmentId, amountMinor)
              : undefined;
      if (!payment) {
        throw new Error(action === 'retry' || action === 'mark_paid' || action === 'request_refund' || action === 'complete_refund'
          ? 'Payment action refused (unknown booking, no payment row, or the state does not allow it)'
          : 'action must be retry, mark_paid, request_refund, or complete_refund');
      }
      return { payment };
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
    description: 'Read the agenda message settings (#461): the approved Meta template used when an internal waitlist offer falls outside the 24-hour customer-service window (template name, language, ordered variable bindings from name/service/provider/start/link/minutes_left). Out-of-window offers with no usable template hold with an owner-visible reason instead of dropping. Booking reminder templates live in the reminder channel settings (whatsapp_get_reminder_channels).',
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
    description: 'Save agenda message settings (#461). offerTemplate is {name, language, variables} or null; variables bind the template body {{1}}..{{n}} in order to agenda values (name, service, provider, start, link, minutes_left). Saving validates against the synced Meta template registry and refuses unapproved, missing, header-media, or mis-bound templates with the reason. Booking reminders are configured with whatsapp_set_reminder_channels.',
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
];
