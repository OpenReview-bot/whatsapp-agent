import type { AgendaReservation } from './reservations';
import { PublicBooking } from './public-booking';
import {
  parseReminderTransports,
  renderTestText,
  resolveSmtp,
  resolveSmsWebhook,
  sendSmtpMail,
  sendSmsWebhook,
  normalizePhone,
  type ReminderChannel,
  type ReminderLocale,
  type ReminderTransports,
} from './reminder-channels';
import type {
  ReminderContact,
  ReminderDelivery,
  ReminderOptoutEvent,
  ReminderSuppression,
} from './reminder-deliveries';
import { reminderTemplateSendable, validateReminderTemplateConfig } from './reminder-template';
import { DAY, DIRECT_CHAT, MIN } from './agenda-guards';
import {
  MAX_SYNC_ATTEMPTS,
  type ReminderDeliveryView,
  type WhatsAppSendSnapshot,
} from './owner-agenda-types';
export type {
  AgendaEvent,
  AgendaTickSummary,
  LegacyWhatsAppReminder,
  OwnerAgendaDeps,
  ReminderDeliveryView,
  ScheduleInput,
  VerifiedResult,
  VerifiedSlots,
  WhatsAppReminderPort,
  WhatsAppSendSnapshot,
  WhatsAppSendState,
} from './owner-agenda-types';
export type { AppointmentPaymentView } from './agenda-booking-payments';

import {
  buildUnsubscribeUrl,
  mintUnsubscribeToken,
  parseOptoutKeyword,
  resolveOptoutConfig,
  verifyInboundSmsSignature,
  verifyUnsubscribeToken,
} from './reminder-optouts';
import { OwnerAgendaDelivery } from './owner-agenda-delivery';

/**
 * Owner-facing agenda with production calendar wiring (#461).
 *
 * Availability contract: listings may use the bounded listing cache, but
 * hold/confirm/reschedule always take a fresh provider read immediately
 * before the local immediate transaction, and the transaction re-verifies the
 * slot against local reservations plus that fresh snapshot. The residual
 * race is the fetch-to-transaction gap (bounded by the 3s deadline and the
 * 30s freshness check); confirm re-reads, and write-back makes our bookings
 * visible to every other calendar consumer. Any provider failure, stale
 * snapshot, or malformed interval fails closed as calendar_unverified —
 * "the owner will confirm" — never as a free slot.
 */
export class OwnerAgenda extends OwnerAgendaDelivery {
  /** The public booking surface bound to this agenda (lazy, shared). */
  publicBooking(): PublicBooking {
    this.publicBookingInstance ??= new PublicBooking(this.db, this.brandId, this, this.now);
    return this.publicBookingInstance;
  }

  configureReminderTransports(value: unknown): boolean {
    return this.configureReminderTransportsDetailed(value).ok;
  }

  /**
   * Save transports with the template's registry verdict (#461 remainder):
   * a configured WhatsApp template must be vouched for by the synced Meta
   * registry (approved, body-only, binding count matches) or the whole
   * save is refused with the registry's reason — nothing is stored.
   */
  configureReminderTransportsDetailed(value: unknown): { ok: boolean; reason?: string } {
    const parsed = parseReminderTransports(value);
    if (!parsed.ok) return { ok: false, reason: 'invalid_transports' };
    const template = parsed.value.whatsappTemplate;
    if (template) {
      const entry = this.deps.whatsappReminder?.templateRegistry?.(template.name, template.languageCode);
      const verdict = validateReminderTemplateConfig(template, entry);
      if (!verdict.ok) return { ok: false, reason: verdict.reason };
    }
    this.reminders.setTransports(this.brandId, parsed.value, this.now());
    return { ok: true };
  }

  reminderTransports(): ReminderTransports {
    return this.reminders.getTransports(this.brandId);
  }

  /** Transport readiness without secret material: env names + resolved presence. */
  reminderStatus() {
    const env = this.deps.env ?? process.env;
    const transports = this.reminders.getTransports(this.brandId);
    const optout = resolveOptoutConfig(transports, env);
    const template = transports.whatsappTemplate;
    const templateEntry = template
      ? this.deps.whatsappReminder?.templateRegistry?.(template.name, template.languageCode)
      : undefined;
    return {
      transports,
      whatsappConfigured: this.deps.whatsappReminder !== undefined,
      whatsappTransportKind: this.deps.whatsappReminder?.transportKind ?? null,
      whatsappTemplateConfigured: template !== null,
      whatsappTemplateSendable: template !== null && reminderTemplateSendable(templateEntry),
      whatsappTestNumberConfigured: transports.whatsappTestNumber !== null,
      emailConfigured: transports.smtp !== null && resolveSmtp(transports.smtp, env) !== null,
      smsConfigured: transports.smsWebhook !== null && resolveSmsWebhook(transports.smsWebhook, env) !== null,
      deliveryCounts: this.reminders.countsByState(this.brandId),
      suppressions: this.reminders.listSuppressions(this.brandId).length,
      optout: {
        smsInboundConfigured: optout.smsSecret !== null,
        emailUnsubscribeConfigured: optout.emailSecret !== null,
        events: this.reminders.listOptoutEvents(this.brandId, 500).length,
      },
    };
  }

  private resolvedOptout() {
    return resolveOptoutConfig(this.reminders.getTransports(this.brandId), this.deps.env ?? process.env);
  }

  /** Signed unsubscribe link for one address, or null when the surface is unconfigured. */
  unsubscribeUrlFor(channel: ReminderChannel, address: string): string | null {
    const optout = this.resolvedOptout();
    if (!optout.emailSecret || !optout.publicBaseUrl) return null;
    return buildUnsubscribeUrl(optout.publicBaseUrl,
      mintUnsubscribeToken(optout.emailSecret, this.brandId, channel, address, this.now()));
  }

  /** Verify an inbound SMS webhook signature against the resolved secret. */
  verifySmsInbound(timestamp: string | undefined, signature: string | undefined, rawBody: string): boolean {
    const secret = this.resolvedOptout().smsSecret;
    if (!secret) return false;
    return verifyInboundSmsSignature(secret, timestamp, signature, rawBody, this.now());
  }

  smsInboundConfigured(): boolean {
    return this.resolvedOptout().smsSecret !== null;
  }

  /**
   * Ingest one verified inbound SMS: STOP suppresses, START reverses,
   * ordinary chatter is audited as ignored. A repeated provider message
   * id is a duplicate, never a second event. The suppression lands in
   * the same store the dispatcher checks before transport, so it is
   * effective on the very next attempt.
   */
  ingestSmsOptout(input: { from: unknown; text: unknown; providerMessageId?: string | null }):
    { outcome: 'suppressed' | 'unsuppressed' | 'ignored' | 'duplicate' | 'invalid_address'; keyword: string | null } {
    const providerMessageId = typeof input.providerMessageId === 'string' && input.providerMessageId
      ? input.providerMessageId.slice(0, 128) : null;
    if (providerMessageId && this.reminders.optoutEventByProviderId(this.brandId, providerMessageId)) {
      return { outcome: 'duplicate', keyword: null };
    }
    const address = this.reminders.normalizeAddress('sms', input.from);
    if (!address) return { outcome: 'invalid_address', keyword: null };
    const match = parseOptoutKeyword(input.text);
    const now = this.now();
    if (!match) {
      this.reminders.recordIgnoredOptout(this.brandId, 'sms', address, 'sms_webhook', providerMessageId, now);
      return { outcome: 'ignored', keyword: null };
    }
    if (match.action === 'stop') {
      this.reminders.suppress(this.brandId, 'sms', address, `inbound ${match.keyword}`, now,
        'sms_webhook', match.keyword, providerMessageId);
      return { outcome: 'suppressed', keyword: match.keyword };
    }
    this.reminders.unsuppress(this.brandId, 'sms', address, 'sms_webhook', match.keyword, providerMessageId, now);
    return { outcome: 'unsuppressed', keyword: match.keyword };
  }

  /**
   * Apply a signed unsubscribe token: unsubscribe suppresses the bound
   * address, resubscribe reverses it. A token that fails verification,
   * or names another brand, changes nothing.
   */
  applyUnsubscribeToken(token: unknown, action: 'unsubscribe' | 'resubscribe'):
    { ok: true; channel: ReminderChannel; address: string; suppressed: boolean } | { ok: false } {
    const secret = this.resolvedOptout().emailSecret;
    if (!secret) return { ok: false };
    const payload = verifyUnsubscribeToken(secret, token);
    if (!payload || payload.brandId !== this.brandId) return { ok: false };
    const address = this.reminders.normalizeAddress(payload.channel, payload.address);
    if (!address || address !== payload.address) return { ok: false };
    const now = this.now();
    if (action === 'unsubscribe') {
      this.reminders.suppress(this.brandId, payload.channel, address, 'email unsubscribe', now, 'email_unsubscribe');
      return { ok: true, channel: payload.channel, address, suppressed: true };
    }
    this.reminders.unsuppress(this.brandId, payload.channel, address, 'email_unsubscribe', null, null, now);
    return { ok: true, channel: payload.channel, address, suppressed: false };
  }

  /** Read-only token check for the confirm page (GET never mutates). */
  peekUnsubscribeToken(token: unknown): { channel: ReminderChannel; address: string; suppressed: boolean } | null {
    const secret = this.resolvedOptout().emailSecret;
    if (!secret) return null;
    const payload = verifyUnsubscribeToken(secret, token);
    if (!payload || payload.brandId !== this.brandId) return null;
    const address = this.reminders.normalizeAddress(payload.channel, payload.address);
    if (!address || address !== payload.address) return null;
    return {
      channel: payload.channel, address,
      suppressed: this.reminders.isSuppressed(this.brandId, payload.channel, address),
    };
  }

  listOptoutEvents(limit = 100): ReminderOptoutEvent[] {
    return this.reminders.listOptoutEvents(this.brandId, limit);
  }

  setReminderContact(contactId: string, input: {
    email: string | null; smsPhone: string | null; locale: ReminderLocale | null;
  }): boolean {
    if (!DIRECT_CHAT.test(contactId) || !this.isKnownContact(contactId)) return false;
    return this.reminders.setContact(this.brandId, { contactId, ...input }, this.now());
  }

  reminderContact(contactId: string): ReminderContact | null {
    return this.reminders.getContact(this.brandId, contactId);
  }

  suppressReminderAddress(channel: ReminderChannel, address: unknown, reason?: string): boolean {
    return this.reminders.suppress(this.brandId, channel, address, reason ?? null, this.now());
  }

  unsuppressReminderAddress(channel: ReminderChannel, address: unknown): boolean {
    return this.reminders.unsuppress(this.brandId, channel, address);
  }

  listReminderSuppressions(): ReminderSuppression[] {
    return this.reminders.listSuppressions(this.brandId);
  }

  /**
   * Dispatch context for the runtime template verifier (#461 remainder):
   * the delivery row and its reservation, re-read live so a cancelled or
   * rescheduled booking can never authorize a template send.
   */
  reminderDispatchContext(deliveryId: string):
    { delivery: ReminderDelivery; reservation: AgendaReservation; chatId: string | null } | undefined {
    const delivery = this.reminders.getDelivery(this.brandId, deliveryId);
    if (!delivery) return undefined;
    const reservation = this.reservations.get(this.brandId, delivery.reservationId);
    if (!reservation) return undefined;
    return { delivery, reservation, chatId: delivery.channel === 'whatsapp' ? this.reminderDispatch.reminderChatId(delivery) : null };
  }

  /**
   * Owner deliveries view: every channel's rows with WhatsApp rows
   * joined to live SendLedger truth — one honest unified state, never
   * a stale agenda-side claim about a send.
   */
  listReminderDeliveries(limit = 100): ReminderDeliveryView[] {
    const views: ReminderDeliveryView[] = [];
    for (const delivery of this.reminders.listDeliveries(this.brandId, limit)) {
      const snapshot = delivery.channel === 'whatsapp' && delivery.sendIntentId
        ? this.deps.whatsappReminder?.lookupById(delivery.sendIntentId)
        : undefined;
      if (!snapshot) {
        views.push(Object.assign({}, delivery, {
          sendState: null, nativeMessageId: null, unifiedState: delivery.state,
        }));
        continue;
      }
      const unifiedState = snapshot.state === 'accepted' || snapshot.state === 'delivered' || snapshot.state === 'read'
        ? 'sent'
        : snapshot.state === 'queued' || snapshot.state === 'attempting'
          ? 'sending'
          : snapshot.state === 'uncertain'
            ? 'uncertain'
            : delivery.state;
      views.push(Object.assign({}, delivery, {
        sendState: snapshot.state, nativeMessageId: snapshot.nativeMessageId, unifiedState,
      }));
    }
    return views;
  }

  /**
   * WhatsApp test-send (#461 remainder): proves the WhatsApp reminder
   * channel end-to-end to the owner's OWN configured number only — never
   * to a customer. The send rides the unified ledger as a 'test' delivery
   * row linked to a transactional SendLedger intent (deterministic per
   * 5-minute bucket, so a double-click replays instead of double-sending),
   * and is rate-limited. The returned state is the ledger's honest state.
   */
  private async testWhatsAppReminder(address: unknown): Promise<{ sent: boolean; code: string; state?: string; deliveryId?: string }> {
    const transports = this.reminders.getTransports(this.brandId);
    const ownerNumber = transports.whatsappTestNumber;
    if (!ownerNumber) return { sent: false, code: 'test_number_unconfigured' };
    const normalized = normalizePhone(address);
    if (!normalized) return { sent: false, code: 'invalid_address' };
    if (normalized !== ownerNumber) return { sent: false, code: 'test_send_owner_only' };
    const ownerChatId = `${ownerNumber}@s.whatsapp.net`;
    if (this.deps.isContactOptedOut?.(ownerChatId)) return { sent: false, code: 'contact_opted_out' };
    const port = this.deps.whatsappReminder;
    if (!port) return { sent: false, code: 'whatsapp_unconfigured' };
    const nowMs = this.now();
    const row = this.reminders.ensureTestDelivery(this.brandId, { ownerChatId, nowMs });
    if (row.sendIntentId) {
      const linked = this.reminderDispatch.reconcileWhatsAppDelivery(row, nowMs);
      return { sent: linked === 'sent', code: linked === 'sent' ? 'sent' : linked, state: linked, deliveryId: row.id };
    }
    const verdict = this.testSendLimiter.allow(this.brandId, nowMs);
    if (!verdict.ok) return { sent: false, code: 'rate_limited' };
    const { text } = renderTestText('en');
    const revision = row.attempts + 1;
    const existing = port.lookupBySource({ deliveryId: row.id, revision });
    let snapshot: WhatsAppSendSnapshot;
    if (existing) {
      snapshot = existing;
    } else {
      this.reminders.setSendRoute(this.brandId, row.id, 'text', nowMs);
      try {
        snapshot = await port.submit({
          deliveryId: row.id, chatId: ownerChatId, text,
          revision, expiresAtMs: nowMs + 15 * MIN, nowMs,
        });
      } catch {
        const recovered = port.lookupBySource({ deliveryId: row.id, revision });
        if (!recovered) return { sent: false, code: 'send_submit_failed', deliveryId: row.id };
        snapshot = recovered;
      }
    }
    this.reminders.linkSendIntent(this.brandId, row.id, snapshot.intentId, revision, nowMs);
    this.reminders.reconcileOutcome(this.brandId, row.id,
      { state: row.state, countAttempt: true, nextAttemptMs: null, lastError: null }, nowMs);
    const linked = this.reminders.getDelivery(this.brandId, row.id) ?? row;
    const state = this.reminderDispatch.reconcileWhatsAppDelivery(linked, nowMs);
    return { sent: state === 'sent', code: state === 'sent' ? 'sent' : state, state, deliveryId: row.id };
  }

  /** Owner test send: proves a transport end-to-end; suppression still applies. */
  async testReminder(
    channel: ReminderChannel | 'whatsapp', address: unknown,
  ): Promise<{ sent: boolean; code: string; state?: string; deliveryId?: string }> {
    if (channel === 'whatsapp') return this.testWhatsAppReminder(address);
    const normalized = this.reminders.normalizeAddress(channel, address);
    if (!normalized) return { sent: false, code: 'invalid_address' };
    if (this.reminders.isSuppressed(this.brandId, channel, normalized)) {
      return { sent: false, code: 'address_suppressed' };
    }
    const env = this.deps.env ?? process.env;
    const transports = this.reminders.getTransports(this.brandId);
    const { subject, text } = renderTestText('en');
    if (channel === 'email') {
      const smtp = transports.smtp ? resolveSmtp(transports.smtp, env) : null;
      if (!smtp) return { sent: false, code: 'smtp_unconfigured' };
      const result = await sendSmtpMail(smtp, {
        to: normalized, subject, text, listUnsubscribeUrl: this.unsubscribeUrlFor('email', normalized),
      }, this.deps.smtpSocketFactory);
      return { sent: result.ok, code: result.code };
    }
    const webhook = transports.smsWebhook ? resolveSmsWebhook(transports.smsWebhook, env) : null;
    if (!webhook) return { sent: false, code: 'sms_unconfigured' };
    const result = await sendSmsWebhook(webhook, {
      to: normalized, text, reservationId: 'test', locale: 'en', leadMinutes: 0,
    }, { senderImpl: this.deps.smsSender, lookupImpl: this.deps.smsLookup, nowMs: this.now() });
    return { sent: result.ok, code: result.code };
  }

  status() {
    const now = this.now();
    const upcoming = this.reservations.listRange(this.brandId, now - 30 * DAY, now + 62 * DAY, 500);
    const queue = this.waitlist.list(this.brandId);
    return {
      brandId: this.brandId,
      bindings: this.bindings.list(this.brandId),
      schedules: this.listSchedules().map(s => ({
        serviceId: s.serviceId, providerId: s.providerId, durationMin: s.durationMin, timeZone: s.timeZone,
        personFilter: s.personFilter, reminderChannels: s.reminderChannels, payment: s.payment,
      })),
      reminders: this.reminderStatus(),
      payments: this.paymentStatus(),
      counts: {
        held: upcoming.filter(a => a.status === 'held').length,
        confirmed: upcoming.filter(a => a.status === 'confirmed').length,
        attended: upcoming.filter(a => a.status === 'attended').length,
        noShows: upcoming.filter(a => a.status === 'no_show').length,
        waitlistWaiting: queue.filter(e => e.status === 'waiting').length,
        waitlistOffered: queue.filter(e => e.status === 'offered').length,
        syncPending: this.reservations.listSyncPending(this.brandId, MAX_SYNC_ATTEMPTS, 50).length,
        consentAliasesActive: this.consentAliases().filter(a => a.state === 'active').length,
        consentAliasesRevoked: this.consentAliases().filter(a => a.state === 'revoked').length,
        bookingOffersLive: this.bookingOffers.counts(this.brandId, now).live,
        bookingOffersHeld: this.bookingOffers.counts(this.brandId, now).held,
        ...this.messages.counts(),
      },
    };
  }
}
