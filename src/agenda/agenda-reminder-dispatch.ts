import type { AgendaBookingPayments } from './agenda-booking-payments';
import { DIRECT_CHAT, MIN } from './agenda-guards';
import type { OwnerAgendaDeps, ScheduleInput, WhatsAppSendSnapshot } from './owner-agenda';
import type { PublicBooking } from './public-booking';
import {
  DEFAULT_WHATSAPP_LEAD_MINUTES, normalizePhone, renderReminderText, resolveSmsWebhook, resolveSmtp,
  sendSmsWebhook, sendSmtpMail,
  type ReminderChannel, type ReminderLocale,
} from './reminder-channels';
import {
  REMINDER_MAX_ATTEMPTS, REMINDER_RETRY_LADDER_MS, TERMINAL_DELIVERY_STATES,
  type ReminderDelivery, type ReminderDeliveryState, type ReminderStore,
} from './reminder-deliveries';
import {
  planWhatsAppReminderRoute, reminderTemplateSendable, renderReminderTemplateParameters,
  type ReminderTemplateState,
} from './reminder-template';
import type { AgendaReservation, AgendaReservations } from './reservations';

/** A public booker whose consent alias the owner revoked: re-checked every tick (#461). */
const IDENTITY_UNBOUND = 'identity_unbound';
const TEMPLATE_HOLD_REASONS: ReadonlySet<string> = new Set([
  'template_not_configured', 'template_unapproved', 'template_variable_missing', 'dispatch_blocked',
  IDENTITY_UNBOUND,
]);
/** A held template reminder re-plans at most this often. */
const TEMPLATE_HOLD_REPLAN_MS = 15 * MIN;
/** Zoned "YYYY-MM-DD" + "HH:MM" for template start bindings. */
function zonedStartParts(startMs: number, timeZone: string): { date: string; time: string } {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(startMs));
  const get = (type: string) => parts.find(p => p.type === type)?.value ?? '';
  return { date: `${get('year')}-${get('month')}-${get('day')}`, time: `${get('hour')}:${get('minute')}` };
}

export interface AgendaReminderDispatchHost {
  readonly brandId: string;
  readonly reminders: ReminderStore;
  readonly reservations: AgendaReservations;
  readonly deps: OwnerAgendaDeps;
  listSchedules(): ScheduleInput[];
  readSchedule(serviceId: string, providerId: string): ScheduleInput | null;
  unsubscribeUrlFor(channel: ReminderChannel, address: string): string | null;
  smsInboundConfigured(): boolean;
  balanceDueFor(appointment: AgendaReservation): ReturnType<AgendaBookingPayments['balanceDueFor']>;
  publicReminderTarget(reservationId: string): ReturnType<PublicBooking['publicReminderTarget']>;
}

/**
 * Reminder dispatch for the owner agenda (#461, split out of owner-agenda.ts for #270): due
 * delivery rows on every enabled channel, WhatsApp routing and SendLedger reconciliation, and the
 * email/SMS/WhatsApp attempts with suppression and retry. OwnerAgenda owns the stores and settings
 * and hands them in through the host.
 */
export class AgendaReminderDispatch {
  constructor(private readonly host: AgendaReminderDispatchHost) {}

  /**
   * Reminder dispatch (#461, unified): create due delivery rows for
   * confirmed reservations on every enabled channel — WhatsApp included,
   * at the service's leads (default 1440m when unconfigured, the shipped
   * proactive lead) — reconcile in-flight WhatsApp sends against the
   * SendLedger, then attempt due rows with suppression, transport, and
   * retry semantics.
   */
  async dispatchReminders(nowMs: number): Promise<{
    remindersSent: number; remindersFailed: number; remindersSettled: number;
  }> {
    const counts = { remindersSent: 0, remindersFailed: 0, remindersSettled: 0 };
    const tally = (outcome: ReminderDeliveryState) => {
      if (outcome === 'sent') counts.remindersSent++;
      else if (outcome === 'failed' || outcome === 'dead') counts.remindersFailed++;
      else if (outcome !== 'pending') counts.remindersSettled++;
    };
    const schedules = this.host.listSchedules();
    if (schedules.length > 0) {
      const maxLeadMs = Math.max(DEFAULT_WHATSAPP_LEAD_MINUTES,
        ...schedules.flatMap(s => s.reminderChannels?.leadMinutes ?? [])) * MIN;
      const upcoming = this.host.reservations.listUpcoming(this.host.brandId, nowMs, nowMs + maxLeadMs, 200);
      for (const reservation of upcoming) {
        const config = schedules.find(s =>
          s.serviceId === reservation.serviceId && s.providerId === reservation.providerId);
        if (!config) continue;
        const channels = config.reminderChannels;
        const leads = channels?.leadMinutes ?? [DEFAULT_WHATSAPP_LEAD_MINUTES];
        for (const lead of leads) {
          if (reservation.startMs - lead * MIN > nowMs) continue;
          if (channels?.email) {
            this.host.reminders.ensureDelivery(this.host.brandId, {
              reservationId: reservation.id, contactId: reservation.contactId,
              channel: 'email', leadMinutes: lead, startMs: reservation.startMs,
            }, nowMs);
          }
          if (channels?.sms) {
            this.host.reminders.ensureDelivery(this.host.brandId, {
              reservationId: reservation.id, contactId: reservation.contactId,
              channel: 'sms', leadMinutes: lead, startMs: reservation.startMs,
            }, nowMs);
          }
          if (channels?.whatsapp ?? true) {
            this.host.reminders.ensureDelivery(this.host.brandId, {
              reservationId: reservation.id, contactId: reservation.contactId,
              channel: 'whatsapp', leadMinutes: lead, startMs: reservation.startMs,
            }, nowMs);
          }
        }
      }
    }
    for (const delivery of this.host.reminders.listReconcilable(this.host.brandId, 50)) {
      tally(this.reconcileWhatsAppDelivery(delivery, nowMs));
    }
    for (const delivery of this.host.reminders.listDue(this.host.brandId, nowMs, 20)) {
      tally(await this.attemptReminder(delivery, nowMs));
    }
    return counts;
  }

  /**
   * Plan one WhatsApp reminder attempt (#461 remainder): Baileys and
   * in-window Meta keep the text path; out-of-window Meta rides the
   * owner-configured approved template; anything else holds with a named
   * reason. Template state is re-read from the synced registry on every
   * plan — approval at save time never substitutes for approval now.
   */
  private planWhatsAppRoute(
    delivery: ReminderDelivery, reservation: AgendaReservation, nowMs: number,
  ): { route: 'text' } | { route: 'template'; parameters: string[] } | { route: 'hold'; reason: string } {
    const port = this.host.deps.whatsappReminder;
    const transportKind = port?.transportKind ?? 'baileys';
    const lastInboundAtMs = port?.lastInboundAtMs?.(this.reminderChatId(delivery) ?? delivery.contactId) ?? 0;
    const template = this.host.reminders.getTransports(this.host.brandId).whatsappTemplate;
    let state: ReminderTemplateState = 'unconfigured';
    let parameters: string[] | null = null;
    if (template) {
      const entry = port?.templateRegistry?.(template.name, template.languageCode);
      if (!reminderTemplateSendable(entry) || !port?.submitTemplate) {
        state = 'unapproved';
      } else {
        const serviceSchedule = this.host.readSchedule(reservation.serviceId, reservation.providerId);
        const { date, time } = zonedStartParts(reservation.startMs, serviceSchedule?.timeZone ?? 'UTC');
        parameters = renderReminderTemplateParameters(template.bindings, {
          name: this.host.deps.contactName?.(delivery.contactId) ?? null,
          service: reservation.serviceId,
          provider: reservation.providerId,
          start: `${date} ${time}`,
          link: reservation.meetingState === 'created' ? reservation.meetingUrl : null,
          minutesLeft: (reservation.startMs - nowMs) / MIN,
        });
        state = parameters === null ? 'variable_missing' : 'sendable';
      }
    }
    const plan = planWhatsAppReminderRoute({ transportKind, lastInboundAtMs, nowMs, template: state });
    if (plan.route === 'template') return { route: 'template', parameters: parameters ?? [] };
    return plan;
  }

  /**
   * Map SendLedger (or legacy proactive) truth onto a WhatsApp row.
   * Send state is never invented here: accepted/delivered/read settle
   * sent, uncertain stays uncertain and is never resent, failed joins
   * the retry ladder under a fresh revision.
   */
  reconcileWhatsAppDelivery(delivery: ReminderDelivery, nowMs: number): ReminderDeliveryState {
    if (TERMINAL_DELIVERY_STATES.has(delivery.state)) return delivery.state;
    const settle = (state: ReminderDeliveryState, countAttempt: boolean,
      nextAttemptMs: number | null, lastError: string | null) => {
      this.host.reminders.reconcileOutcome(this.host.brandId, delivery.id,
        { state, countAttempt, nextAttemptMs, lastError }, nowMs);
      return state;
    };
    if (delivery.state === 'held') {
      // Template holds (#461 remainder) re-plan every tick: the window may
      // reopen or the template may be approved. A hold never burns an
      // attempt; it releases to pending only when a route can send, and
      // updates its named reason when the blocker changed.
      if (delivery.lastError !== null && TEMPLATE_HOLD_REASONS.has(delivery.lastError)) {
        if (delivery.nextAttemptMs !== null && delivery.nextAttemptMs > nowMs) return 'held';
        const reservation = this.host.reservations.get(this.host.brandId, delivery.reservationId);
        if (!reservation || reservation.status !== 'confirmed' || reservation.startMs !== delivery.startMs) {
          return settle('skipped_cancelled', false, null, 'reservation_changed');
        }
        if (nowMs >= reservation.startMs) return settle('missed', false, null, 'window_passed');
        // A revoked public-booker identity releases only once fresh consent
        // binds it again; the check is local, so it runs every tick.
        if (this.consentAliasRevoked(delivery)) {
          return delivery.lastError === IDENTITY_UNBOUND ? 'held' : settle('held', false, nowMs, IDENTITY_UNBOUND);
        }
        const plan = this.planWhatsAppRoute(delivery, reservation, nowMs);
        if (plan.route === 'hold') {
          return plan.reason === delivery.lastError
            ? 'held'
            : settle('held', false, nowMs + TEMPLATE_HOLD_REPLAN_MS, plan.reason);
        }
        return settle('pending', false, nowMs, null);
      }
      const legacy = this.host.deps.legacyWhatsAppReminder?.(delivery.reservationId, delivery.contactId);
      if (legacy?.state === 'sent') {
        if (legacy.intentId) {
          this.host.reminders.linkSendIntent(this.host.brandId, delivery.id, legacy.intentId, 1, nowMs);
        }
        return settle('sent', true, null, 'legacy_proactive');
      }
      if (legacy?.state === 'draft_pending') return 'held';
      return settle('pending', false, nowMs, null); // draft dropped: the ledger sends it
    }
    const port = this.host.deps.whatsappReminder;
    if (!port || !delivery.sendIntentId) return delivery.state;
    const snapshot = port.lookupById(delivery.sendIntentId);
    if (!snapshot) return delivery.state;
    switch (snapshot.state) {
      case 'accepted': case 'delivered': case 'read':
        return settle('sent', false, null, null);
      case 'uncertain':
        return settle('uncertain', false, null, 'send_uncertain');
      case 'failed': case 'superseded': {
        // A dispatch-time template policy refusal (#461 remainder) holds
        // instead of joining the retry ladder: nothing was sent, the
        // blocker is configuration/approval, and the appointment start —
        // not an attempt cap — bounds the wait. The attempt was counted at
        // submission, so the next submit takes a fresh revision.
        if (snapshot.policyDenied && delivery.sendRoute === 'template') {
          return settle('held', false, nowMs + TEMPLATE_HOLD_REPLAN_MS, 'dispatch_blocked');
        }
        // Already mapped onto the ladder: never push the retry clock again.
        if (delivery.state === 'failed') return 'failed';
        const attempts = Math.max(delivery.attempts, delivery.sendRevision ?? 1);
        if (attempts >= REMINDER_MAX_ATTEMPTS) {
          return settle('dead', false, null, `send_${snapshot.state}`);
        }
        const delay = REMINDER_RETRY_LADDER_MS[attempts - 1] ??
          REMINDER_RETRY_LADDER_MS[REMINDER_RETRY_LADDER_MS.length - 1] ?? 0;
        return settle('failed', false, nowMs + delay, `send_${snapshot.state}`);
      }
      default: // queued | attempting: still in flight, claim nothing
        return delivery.state;
    }
  }

  private async attemptReminder(
    delivery: ReminderDelivery, nowMs: number,
  ): Promise<ReminderDelivery['state']> {
    const settle = (state: ReminderDelivery['state'], address: string | null, lastError: string | null) => {
      this.host.reminders.recordOutcome(this.host.brandId, delivery.id,
        { state, address, countAttempt: false, nextAttemptMs: null, lastError }, nowMs);
      return state;
    };
    const reservation = this.host.reservations.get(this.host.brandId, delivery.reservationId);
    if (!reservation || reservation.status !== 'confirmed' || reservation.startMs !== delivery.startMs) {
      return settle('skipped_cancelled', delivery.address, 'reservation_changed');
    }
    if (nowMs >= reservation.startMs) return settle('missed', delivery.address, 'window_passed');
    // Suppression parity: a global engagement opt-out blocks every
    // channel before any transport runs.
    if (this.host.deps.isContactOptedOut?.(delivery.contactId)) {
      return settle('suppressed', delivery.address, 'contact_opted_out');
    }
    if (delivery.channel === 'whatsapp') {
      return this.attemptWhatsAppReminder(delivery, reservation, nowMs);
    }
    const contact = this.host.reminders.getContact(this.host.brandId, delivery.contactId);
    const address = delivery.channel === 'email'
      ? contact?.email ?? null
      : contact?.smsPhone ?? normalizePhone(delivery.contactId);
    if (!address) return settle('no_address', null, 'no_address_on_file');
    if (this.host.reminders.isSuppressed(this.host.brandId, delivery.channel, address)) {
      return settle('suppressed', address, 'address_suppressed');
    }
    const env = this.host.deps.env ?? process.env;
    const transports = this.host.reminders.getTransports(this.host.brandId);
    const serviceSchedule = this.host.readSchedule(reservation.serviceId, reservation.providerId);
    const locale: ReminderLocale = contact?.locale ?? this.host.deps.contactLocale?.(delivery.contactId) ?? 'en';
    // Opt-out copy rides only when its surface resolves: the email gets
    // a signed unsubscribe link (footer + List-Unsubscribe headers), the
    // SMS names STOP only while the inbound webhook can hear it.
    const unsubscribeUrl = delivery.channel === 'email' ? this.host.unsubscribeUrlFor('email', address) : null;
    const { subject, text } = renderReminderText({
      serviceId: reservation.serviceId, startMs: reservation.startMs,
      timeZone: serviceSchedule?.timeZone ?? 'UTC',
      meetingUrl: reservation.meetingState === 'created' ? reservation.meetingUrl : null,
      nowMs, locale,
      unsubscribeUrl,
      smsStopHint: delivery.channel === 'sms' && this.host.smsInboundConfigured(),
      balanceDue: this.host.balanceDueFor(reservation),
    });
    let result: { ok: true; code: 'sent' } | { ok: false; permanent: boolean; code: string };
    if (delivery.channel === 'email') {
      const smtp = transports.smtp ? resolveSmtp(transports.smtp, env) : null;
      if (!smtp) return settle('unconfigured', address, 'smtp_unconfigured');
      result = await sendSmtpMail(smtp,
        { to: address, subject, text, listUnsubscribeUrl: unsubscribeUrl }, this.host.deps.smtpSocketFactory);
    } else {
      const webhook = transports.smsWebhook ? resolveSmsWebhook(transports.smsWebhook, env) : null;
      if (!webhook) return settle('unconfigured', address, 'sms_unconfigured');
      result = await sendSmsWebhook(webhook, {
        to: address, text, reservationId: reservation.id, locale, leadMinutes: delivery.leadMinutes,
      }, { senderImpl: this.host.deps.smsSender, lookupImpl: this.host.deps.smsLookup, nowMs });
    }
    if (result.ok) {
      this.host.reminders.recordOutcome(this.host.brandId, delivery.id,
        { state: 'sent', address, countAttempt: true, nextAttemptMs: null, lastError: null }, nowMs);
      return 'sent';
    }
    const attempts = delivery.attempts + 1;
    if (result.permanent || attempts >= REMINDER_MAX_ATTEMPTS) {
      this.host.reminders.recordOutcome(this.host.brandId, delivery.id,
        { state: 'dead', address, countAttempt: true, nextAttemptMs: null, lastError: result.code }, nowMs);
      return 'dead';
    }
    const delay = REMINDER_RETRY_LADDER_MS[attempts - 1] ?? REMINDER_RETRY_LADDER_MS[REMINDER_RETRY_LADDER_MS.length - 1] ?? 0;
    this.host.reminders.recordOutcome(this.host.brandId, delivery.id,
      { state: 'failed', address, countAttempt: true, nextAttemptMs: nowMs + delay, lastError: result.code }, nowMs);
    return 'failed';
  }

  /**
   * The WhatsApp chat a reminder goes to: the contact's own chat, or for a
   * public booking (#461) the phone the visitor consented with. Null when
   * no deliverable identity exists; the row then settles as no_address.
   */
  reminderChatId(delivery: ReminderDelivery): string | null {
    if (delivery.contactId.startsWith('pub:')) {
      return this.host.publicReminderTarget(delivery.reservationId)?.chatId ?? null;
    }
    return DIRECT_CHAT.test(delivery.contactId) ? delivery.contactId : null;
  }

  /** An owner-revoked consent alias holds a public booker's WhatsApp reminder until consent binds again. */
  private consentAliasRevoked(delivery: ReminderDelivery): boolean {
    if (delivery.channel !== 'whatsapp' || !delivery.contactId.startsWith('pub:')) return false;
    const chatId = this.reminderChatId(delivery);
    return chatId !== null &&
      (this.host.deps.consentAliases?.list().some(alias => alias.jid === chatId && alias.state === 'revoked') ?? false);
  }

  private publicReminderLocale(delivery: ReminderDelivery): ReminderLocale | null {
    if (!delivery.contactId.startsWith('pub:')) return null;
    const locale = this.host.publicReminderTarget(delivery.reservationId)?.locale;
    return locale === 'ar' || locale === 'en' ? locale : null;
  }

  /**
   * WhatsApp attempt (#461 unification): the SendLedger sends, this
   * ledger schedules. Lookup precedes submit at every revision, so a
   * crash between intent creation and link persistence replays the
   * same intent instead of sending a second copy.
   */
  private async attemptWhatsAppReminder(
    delivery: ReminderDelivery, reservation: AgendaReservation, nowMs: number,
  ): Promise<ReminderDeliveryState> {
    const settle = (state: ReminderDeliveryState, lastError: string | null, countAttempt = false) => {
      this.host.reminders.reconcileOutcome(this.host.brandId, delivery.id,
        { state, countAttempt, nextAttemptMs: null, lastError }, nowMs);
      return state;
    };
    // Backfill: a reminder the pre-unification proactive path already
    // sent (or still holds as an owner draft) is never sent again.
    if (delivery.attempts === 0 && !delivery.sendIntentId) {
      const legacy = this.host.deps.legacyWhatsAppReminder?.(delivery.reservationId, delivery.contactId);
      if (legacy?.state === 'sent') {
        if (legacy.intentId) {
          this.host.reminders.linkSendIntent(this.host.brandId, delivery.id, legacy.intentId, 1, nowMs);
        }
        return settle('sent', 'legacy_proactive', true);
      }
      if (legacy?.state === 'draft_pending') return settle('held', 'legacy_draft_pending');
    }
    const port = this.host.deps.whatsappReminder;
    if (!port) return settle('unconfigured', 'whatsapp_unconfigured');
    if (this.consentAliasRevoked(delivery)) {
      this.host.reminders.reconcileOutcome(this.host.brandId, delivery.id,
        { state: 'held', countAttempt: false, nextAttemptMs: nowMs, lastError: IDENTITY_UNBOUND }, nowMs);
      return 'held';
    }
    const chatId = this.reminderChatId(delivery);
    if (!chatId) return settle('no_address', 'no_whatsapp_identity');
    const revision = delivery.attempts + 1;
    const existing = port.lookupBySource({ deliveryId: delivery.id, revision });
    if (existing) {
      if (existing.route) this.host.reminders.setSendRoute(this.host.brandId, delivery.id, existing.route, nowMs);
      this.host.reminders.linkSendIntent(this.host.brandId, delivery.id, existing.intentId, revision, nowMs);
      const linked = this.host.reminders.getDelivery(this.host.brandId, delivery.id) ?? delivery;
      return this.reconcileWhatsAppDelivery(linked, nowMs);
    }
    const contact = this.host.reminders.getContact(this.host.brandId, delivery.contactId);
    const serviceSchedule = this.host.readSchedule(reservation.serviceId, reservation.providerId);
    const locale: ReminderLocale = contact?.locale ?? this.publicReminderLocale(delivery) ??
      this.host.deps.contactLocale?.(delivery.contactId) ?? 'en';
    const { text } = renderReminderText({
      serviceId: reservation.serviceId, startMs: reservation.startMs,
      timeZone: serviceSchedule?.timeZone ?? 'UTC',
      meetingUrl: reservation.meetingState === 'created' ? reservation.meetingUrl : null,
      nowMs, locale,
      balanceDue: this.host.balanceDueFor(reservation),
    });
    // Route plan (#461 remainder): an existing intent at this revision
    // already won above; a fresh attempt plans text vs template vs hold.
    // A hold burns no attempt and re-plans on later ticks.
    const plan = this.planWhatsAppRoute(delivery, reservation, nowMs);
    if (plan.route === 'hold') {
      this.host.reminders.reconcileOutcome(this.host.brandId, delivery.id, {
        state: 'held', countAttempt: false,
        nextAttemptMs: nowMs + TEMPLATE_HOLD_REPLAN_MS, lastError: plan.reason,
      }, nowMs);
      return 'held';
    }
    let snapshot: WhatsAppSendSnapshot;
    try {
      if (plan.route === 'template' && port.submitTemplate) {
        const template = this.host.reminders.getTransports(this.host.brandId).whatsappTemplate;
        if (!template) throw new Error('template vanished between plan and submit');
        this.host.reminders.setSendRoute(this.host.brandId, delivery.id, 'template', nowMs);
        snapshot = await port.submitTemplate({
          deliveryId: delivery.id, chatId, text,
          revision, expiresAtMs: reservation.startMs, nowMs,
          template: {
            name: template.name, languageCode: template.languageCode,
            components: plan.parameters.length > 0
              ? [{ type: 'body', parameters: plan.parameters.map(p => ({ type: 'text' as const, text: p })) }]
              : undefined,
          },
        });
      } else {
        this.host.reminders.setSendRoute(this.host.brandId, delivery.id, 'text', nowMs);
        snapshot = await port.submit({
          deliveryId: delivery.id, chatId, text,
          revision, expiresAtMs: reservation.startMs, nowMs,
        });
      }
    } catch {
      // A submit that throws may still have persisted the intent; the
      // next tick's lookup recovers the link. Never claim an outcome.
      const recovered = port.lookupBySource({ deliveryId: delivery.id, revision });
      if (!recovered) {
        const attempts = delivery.attempts + 1;
        if (attempts >= REMINDER_MAX_ATTEMPTS) return settle('dead', 'send_submit_failed', true);
        const delay = REMINDER_RETRY_LADDER_MS[attempts - 1] ??
          REMINDER_RETRY_LADDER_MS[REMINDER_RETRY_LADDER_MS.length - 1] ?? 0;
        this.host.reminders.reconcileOutcome(this.host.brandId, delivery.id,
          { state: 'failed', countAttempt: true, nextAttemptMs: nowMs + delay, lastError: 'send_submit_failed' }, nowMs);
        return 'failed';
      }
      snapshot = recovered;
    }
    this.host.reminders.linkSendIntent(this.host.brandId, delivery.id, snapshot.intentId, revision, nowMs);
    const linked = this.host.reminders.getDelivery(this.host.brandId, delivery.id) ?? delivery;
    // Count the attempt once, at submission; reconciliation only maps state.
    this.host.reminders.reconcileOutcome(this.host.brandId, delivery.id,
      { state: linked.state, countAttempt: true, nextAttemptMs: linked.nextAttemptMs, lastError: linked.lastError }, nowMs);
    const counted = this.host.reminders.getDelivery(this.host.brandId, delivery.id) ?? linked;
    return this.reconcileWhatsAppDelivery(counted, nowMs);
  }
}
