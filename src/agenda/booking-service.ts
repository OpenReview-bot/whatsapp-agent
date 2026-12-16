import { randomUUID } from 'node:crypto';
import type { AgendaStore, Appointment } from './agenda-store';
import { findFreeSlots, type SlotSearchResult } from './slot-engine';
import { isSyncStale, type CalendarProvider } from './calendar-sync';

/**
 * Booking orchestration over the pure slot engine: check+hold in one call,
 * hold expiry, consent-gated waitlist promotion, reminders, no-show handling.
 * Side effects that leave the process (messages, CRM stage moves) are returned
 * as tick actions / hooks so the runtime owns delivery through SendLedger and
 * the proactive scheduler; this service never sends anything itself.
 */

export type BookFailure =
  | 'unknown_service' | 'not_a_free_slot' | 'slot_taken' | 'sync_stale'
  | 'staff_contact' | 'group_chat' | 'consent_required';

export type BookResult =
  | { ok: true; appointment: Appointment }
  | { ok: false; reason: BookFailure };

export type TickAction =
  | { type: 'hold_expired'; appointmentId: string; contactId: string }
  | { type: 'waitlist_offer'; appointmentId: string; contactId: string; startMs: number; offerExpiresAtMs: number }
  | { type: 'reminder_due'; appointmentId: string; contactId: string; startMs: number; channel: 'free_form' | 'template' }
  | { type: 'no_show_alert'; appointmentId: string; contactId: string }
  | { type: 'reactivation_followup'; appointmentId: string; contactId: string };

const NO_SHOW_GRACE_MS = 15 * 60_000;
const WHATSAPP_WINDOW_MS = 24 * 3600_000;

export interface BookingServiceDeps {
  store: AgendaStore;
  calendar?: CalendarProvider;
  calendarStaleAfterMs?: number;
  /** FL-066 roster isolation: staff contacts never become booking leads. */
  isStaffContact?: (contactId: string) => boolean;
  onStageMove?: (contactId: string, stage: string, appointment: Appointment) => void;
  idFactory?: () => string;
}

export class BookingService {
  private readonly store: AgendaStore;
  private readonly calendar?: CalendarProvider;
  private readonly staleAfterMs: number;
  private readonly isStaffContact: (contactId: string) => boolean;
  private readonly onStageMove?: BookingServiceDeps['onStageMove'];
  private readonly newId: () => string;

  constructor(deps: BookingServiceDeps) {
    this.store = deps.store;
    this.calendar = deps.calendar;
    this.staleAfterMs = deps.calendarStaleAfterMs ?? 15 * 60_000;
    this.isStaffContact = deps.isStaffContact ?? (() => false);
    this.onStageMove = deps.onStageMove;
    this.newId = deps.idFactory ?? (() => randomUUID());
  }

  get agendaStore(): AgendaStore {
    return this.store;
  }

  private async externalBusy(range: { fromMs: number; toMs: number }, nowMs: number) {
    if (!this.calendar) return { busy: [] as Array<{ startMs: number; endMs: number }>, stale: false };
    try {
      const result = await this.calendar.fetchBusy(range);
      return { busy: result.busy, stale: isSyncStale(result.syncedAtMs, nowMs, this.staleAfterMs) };
    } catch {
      // A broken sync is a stale sync: fail closed, never guess availability.
      return { busy: [], stale: true };
    }
  }

  async findFreeSlots(input: {
    brandId: string; serviceId: string; fromMs: number; toMs: number; nowMs: number; providerId?: string;
  }): Promise<SlotSearchResult> {
    const service = this.store.getService(input.brandId, input.serviceId);
    if (!service) return { status: 'no_hours_published', slots: [], timeZone: null };
    const external = await this.externalBusy({ fromMs: input.fromMs, toMs: input.toMs }, input.nowMs);
    if (external.stale) return { status: 'sync_stale', slots: [], timeZone: null };
    const rules = this.store.listRules(input.brandId, service.providerIds);
    const busy = [
      ...external.busy,
      ...service.providerIds.flatMap((p) => this.store.busyFor(p)),
    ];
    return findFreeSlots({
      rules, service: { durationMin: service.durationMin }, busy,
      fromMs: input.fromMs, toMs: input.toMs, nowMs: input.nowMs, providerId: input.providerId,
    });
  }

  async book(input: {
    brandId: string; serviceId: string; contactId: string; startMs: number; nowMs: number;
    providerId?: string; isGroupChat?: boolean; source?: Appointment['source'];
  }): Promise<BookResult> {
    if (input.isGroupChat) return { ok: false, reason: 'group_chat' };
    if (this.isStaffContact(input.contactId)) return { ok: false, reason: 'staff_contact' };
    const service = this.store.getService(input.brandId, input.serviceId);
    if (!service) return { ok: false, reason: 'unknown_service' };

    const search = await this.findFreeSlots({
      brandId: input.brandId, serviceId: input.serviceId,
      fromMs: input.startMs, toMs: input.startMs + service.durationMin * 60_000,
      nowMs: input.nowMs, providerId: input.providerId,
    });
    if (search.status === 'sync_stale') return { ok: false, reason: 'sync_stale' };
    const slot = search.slots.find((s) => s.startMs === input.startMs);
    if (!slot) {
      const taken = service.providerIds.some((p) =>
        this.store.slotConflict(p, input.startMs, input.startMs + service.durationMin * 60_000));
      return { ok: false, reason: taken ? 'slot_taken' : 'not_a_free_slot' };
    }
    const appointment = this.store.createAppointment({
      id: this.newId(), brandId: input.brandId, serviceId: input.serviceId,
      providerId: slot.providerId, contactId: input.contactId,
      startMs: slot.startMs, endMs: slot.endMs, status: 'held',
      holdExpiresAtMs: input.nowMs + Math.max(1, service.holdMinutes) * 60_000,
      createdAtMs: input.nowMs, remindedAtMs: null, source: input.source ?? 'chat',
    });
    if (!appointment) return { ok: false, reason: 'slot_taken' };
    return { ok: true, appointment };
  }

  confirm(appointmentId: string, nowMs: number): Appointment | undefined {
    const current = this.store.getAppointment(appointmentId);
    if (!current || current.status !== 'held') return undefined;
    if (current.holdExpiresAtMs !== null && current.holdExpiresAtMs <= nowMs) return undefined;
    const confirmed = this.store.updateAppointment(appointmentId, { status: 'confirmed', holdExpiresAtMs: null });
    if (confirmed) {
      const service = this.store.getService(confirmed.brandId, confirmed.serviceId);
      this.onStageMove?.(confirmed.contactId, service?.bookedStage ?? 'appointment_booked', confirmed);
      const offered = this.store.listWaitlist(confirmed.brandId)
        .find((w) => w.offeredAppointmentId === confirmed.id && w.status === 'offered');
      if (offered) this.store.updateWaitlist(offered.id, { status: 'fulfilled' });
    }
    return confirmed;
  }

  cancel(appointmentId: string, nowMs: number, reason = 'cancelled'): { appointment: Appointment; offer?: { contactId: string; appointmentId: string } } | undefined {
    const current = this.store.getAppointment(appointmentId);
    if (!current || (current.status !== 'held' && current.status !== 'confirmed')) return undefined;
    const cancelled = this.store.updateAppointment(appointmentId, { status: 'cancelled', cancelReason: reason });
    if (!cancelled) return undefined;
    const offer = this.promoteWaitlist(cancelled, nowMs);
    return offer ? { appointment: cancelled, offer } : { appointment: cancelled };
  }

  async reschedule(appointmentId: string, newStartMs: number, nowMs: number): Promise<BookResult> {
    const current = this.store.getAppointment(appointmentId);
    if (!current || (current.status !== 'held' && current.status !== 'confirmed')) {
      return { ok: false, reason: 'not_a_free_slot' };
    }
    const service = this.store.getService(current.brandId, current.serviceId);
    if (!service) return { ok: false, reason: 'unknown_service' };
    const search = await this.findFreeSlots({
      brandId: current.brandId, serviceId: current.serviceId,
      fromMs: newStartMs, toMs: newStartMs + service.durationMin * 60_000,
      nowMs, providerId: current.providerId,
    });
    if (search.status === 'sync_stale') return { ok: false, reason: 'sync_stale' };
    const slot = search.slots.find((s) => s.startMs === newStartMs);
    if (!slot) return { ok: false, reason: 'not_a_free_slot' };
    if (this.store.slotConflict(current.providerId, slot.startMs, slot.endMs, current.id)) {
      return { ok: false, reason: 'slot_taken' };
    }
    const moved = this.store.updateAppointment(appointmentId, { startMs: slot.startMs, endMs: slot.endMs, remindedAtMs: null });
    if (!moved) return { ok: false, reason: 'slot_taken' };
    return { ok: true, appointment: moved };
  }

  joinWaitlist(input: {
    brandId: string; serviceId: string; contactId: string; consent: boolean; urgency?: number; nowMs: number; isGroupChat?: boolean;
  }): { ok: true; entryId: string } | { ok: false; reason: BookFailure } {
    if (!input.consent) return { ok: false, reason: 'consent_required' };
    if (input.isGroupChat) return { ok: false, reason: 'group_chat' };
    if (this.isStaffContact(input.contactId)) return { ok: false, reason: 'staff_contact' };
    if (!this.store.getService(input.brandId, input.serviceId)) return { ok: false, reason: 'unknown_service' };
    const entry = this.store.addWaitlist({
      id: this.newId(), brandId: input.brandId, serviceId: input.serviceId, contactId: input.contactId,
      urgency: Math.min(10, Math.max(0, Math.floor(input.urgency ?? 0))), consent: true,
      createdAtMs: input.nowMs, status: 'waiting',
    });
    return { ok: true, entryId: entry.id };
  }

  markAttendance(appointmentId: string, outcome: 'attended' | 'no_show', _nowMs: number): Appointment | undefined {
    const current = this.store.getAppointment(appointmentId);
    if (!current || current.status !== 'confirmed') return undefined;
    return this.store.updateAppointment(appointmentId, { status: outcome });
  }

  private promoteWaitlist(freed: Appointment, nowMs: number): { contactId: string; appointmentId: string; offerExpiresAtMs: number } | undefined {
    if (freed.startMs <= nowMs) return undefined;
    const [next] = this.store.waitingFor(freed.brandId, freed.serviceId);
    if (!next) return undefined;
    const service = this.store.getService(freed.brandId, freed.serviceId);
    const offerMinutes = service?.offerMinutes ?? 60;
    const offerExpiresAtMs = nowMs + offerMinutes * 60_000;
    const held = this.store.createAppointment({
      id: this.newId(), brandId: freed.brandId, serviceId: freed.serviceId,
      providerId: freed.providerId, contactId: next.contactId,
      startMs: freed.startMs, endMs: freed.endMs, status: 'held',
      holdExpiresAtMs: offerExpiresAtMs, createdAtMs: nowMs, remindedAtMs: null, source: 'waitlist',
    });
    if (!held) return undefined;
    this.store.updateWaitlist(next.id, { status: 'offered', offeredAppointmentId: held.id });
    return { contactId: next.contactId, appointmentId: held.id, offerExpiresAtMs };
  }

  /**
   * Scheduler tick (wire into the proactive scheduler loop): expire undecided
   * holds, promote the waitlist into freed slots, surface due reminders and
   * no-shows. Returns actions; delivery stays with the runtime.
   */
  tick(nowMs: number, opts: { lastInboundAtMs?: (contactId: string) => number | undefined } = {}): TickAction[] {
    const actions: TickAction[] = [];
    const brands = new Set<string>([...this.store.listBrands(), ...this.brands]);

    for (const brandId of brands) {
      for (const appointment of this.store.listAppointments(brandId)) {
        if (appointment.status === 'held' && appointment.holdExpiresAtMs !== null && appointment.holdExpiresAtMs <= nowMs) {
          const expired = this.store.updateAppointment(appointment.id, { status: 'cancelled', cancelReason: 'hold_expired' });
          if (!expired) continue;
          actions.push({ type: 'hold_expired', appointmentId: expired.id, contactId: expired.contactId });
          const offered = this.store.listWaitlist(brandId)
            .find((w) => w.offeredAppointmentId === expired.id && w.status === 'offered');
          if (offered) this.store.updateWaitlist(offered.id, { status: 'expired' });
          const offer = this.promoteWaitlist(expired, nowMs);
          if (offer) {
            actions.push({
              type: 'waitlist_offer', appointmentId: offer.appointmentId,
              contactId: offer.contactId, startMs: expired.startMs, offerExpiresAtMs: offer.offerExpiresAtMs,
            });
          }
          continue;
        }
        if (appointment.status !== 'confirmed') continue;
        const service = this.store.getService(brandId, appointment.serviceId);
        const leadMs = (service?.reminderLeadMin ?? 60) * 60_000;
        if (appointment.remindedAtMs === null && nowMs >= appointment.startMs - leadMs && nowMs < appointment.startMs) {
          const lastInbound = opts.lastInboundAtMs?.(appointment.contactId);
          const insideWindow = lastInbound !== undefined && nowMs - lastInbound < WHATSAPP_WINDOW_MS;
          this.store.updateAppointment(appointment.id, { remindedAtMs: nowMs });
          actions.push({
            type: 'reminder_due', appointmentId: appointment.id, contactId: appointment.contactId,
            startMs: appointment.startMs, channel: insideWindow ? 'free_form' : 'template',
          });
        }
        if (nowMs >= appointment.endMs + NO_SHOW_GRACE_MS) {
          const noShow = this.store.updateAppointment(appointment.id, { status: 'no_show' });
          if (!noShow) continue;
          actions.push({ type: 'no_show_alert', appointmentId: noShow.id, contactId: noShow.contactId });
          actions.push({ type: 'reactivation_followup', appointmentId: noShow.id, contactId: noShow.contactId });
        }
      }
    }
    return actions;
  }

  private brands = new Set<string>();

  /** Register a brand so tick() sweeps it even before its first booking. */
  trackBrand(brandId: string): void {
    this.brands.add(brandId);
  }
}
