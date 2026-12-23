import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Database } from 'bun:sqlite';
import { isRecord } from '../domain/sqlite-values';
import type { OwnerAgenda } from './owner-agenda';
import { migratePublicBookingSchema } from './public-booking-schema';
import {
  MAX_ACTIVE_PER_CONTACT,
  MAX_OFFER_DELIVERY_ATTEMPTS,
  MAX_TOKEN_LENGTH,
  MAX_WAITLIST_WINDOW_MS,
  MIN,
  WindowLimiter,
  cleanText,
  digest,
  maskContact,
  normalizePhone,
  phoneChatId,
  validEmail,
  validSlug,
} from './public-booking-input';
import {
  type BookingRow,
  type OfferDeliveryRow,
  type OwnerPublicBooking,
  type OwnerPublicWaitlistEntry,
  type PageRow,
  type PublicBookingView,
  type PublicClaimResult,
  type PublicHoldResult,
  type PublicManageResult,
  type PublicOfferDelivery,
  type PublicPage,
  type PublicPageInfo,
  type PublicWaitlistJoinResult,
  type PublicWaitlistResult,
  type PublicWaitlistRow,
  type PublicWaitlistView,
} from './public-booking-types';
export type {
  OwnerPublicBooking,
  OwnerPublicWaitlistEntry,
  PublicBookingView,
  PublicClaimResult,
  PublicHoldResult,
  PublicManageResult,
  PublicOfferDelivery,
  PublicPage,
  PublicPageInfo,
  PublicWaitlistJoinResult,
  PublicWaitlistResult,
  PublicWaitlistView,
} from './public-booking-types';

/**
 * Public booking page (#461 remainder).
 *
 * Off by default twice over: the surface exists only when the owner agenda
 * is enabled, and each page stays dark until the owner enables its slug.
 * Availability always comes from OwnerAgenda's verified path — a stale or
 * unverifiable calendar answers temporarily_unavailable and never books.
 * Holds and confirms reuse the race-safe reservation store through
 * holdPublicVerified/confirmPublicVerified, so the double-book race has
 * exactly one winner. Bookers are identified by a synthetic pub: contact id
 * (HMAC of the normalized phone/email); their name and contact details live
 * only in agenda_public_bookings for the owner, never in public errors,
 * logs, or slot payloads. Cancel/reschedule ride an HMAC-signed manage
 * token scoped to one appointment; the owner can revoke it by version bump.
 */

export class PublicBooking {
  private readonly limiter = new WindowLimiter();
  private secretCache: string | undefined;

  constructor(
    private readonly db: Database,
    private readonly brandId: string,
    private readonly agenda: OwnerAgenda,
    private readonly now: () => number = Date.now,
  ) {
    migratePublicBookingSchema(db);
  }

  private secret(): string {
    if (this.secretCache) return this.secretCache;
    const row = this.db.query<{ secret_hex: string }, [string]>(
      'SELECT secret_hex FROM agenda_public_secrets WHERE brand_id=?').get(this.brandId);
    if (row) {
      this.secretCache = row.secret_hex;
      return row.secret_hex;
    }
    const generated = randomBytes(32).toString('hex');
    this.db.run('INSERT OR IGNORE INTO agenda_public_secrets (brand_id, secret_hex) VALUES (?,?)',
      [this.brandId, generated]);
    const stored = this.db.query<{ secret_hex: string }, [string]>(
      'SELECT secret_hex FROM agenda_public_secrets WHERE brand_id=?').get(this.brandId);
    this.secretCache = stored?.secret_hex ?? generated;
    return this.secretCache;
  }

  private hmacHex(message: string): string {
    return createHmac('sha256', this.secret()).update(message, 'utf8').digest('hex');
  }

  // --- Owner configuration -------------------------------------------------

  configurePage(value: unknown): boolean {
    if (!isRecord(value)) return false;
    const allowed = new Set(['slug', 'serviceId', 'providerId', 'title', 'description', 'enabled']);
    if (!Object.keys(value).every(key => allowed.has(key))) return false;
    const { slug, serviceId, providerId, enabled } = value;
    if (!validSlug(slug) || typeof serviceId !== 'string' || typeof providerId !== 'string' ||
        typeof enabled !== 'boolean') return false;
    const title = cleanText(value.title, 1, 120);
    const description = value.description === undefined ? '' : cleanText(value.description, 0, 500);
    if (!title || description === null) return false;
    if (!this.agenda.scheduleInfo(serviceId, providerId)) return false;
    const now = this.now();
    this.db.run(`
      INSERT INTO agenda_public_pages (brand_id,slug,service_id,provider_id,title,description,enabled,created_at_ms,updated_at_ms)
      VALUES (?,?,?,?,?,?,?,?,?)
      ON CONFLICT(brand_id,slug) DO UPDATE SET service_id=excluded.service_id, provider_id=excluded.provider_id,
        title=excluded.title, description=excluded.description, enabled=excluded.enabled, updated_at_ms=excluded.updated_at_ms
    `, [this.brandId, slug, serviceId, providerId, title, description, enabled ? 1 : 0, now, now]);
    return true;
  }

  private pageRow(slug: string): PageRow | null {
    if (!validSlug(slug)) return null;
    return this.db.query<PageRow, [string, string]>(
      'SELECT slug,service_id,provider_id,title,description,enabled FROM agenda_public_pages WHERE brand_id=? AND slug=?'
    ).get(this.brandId, slug) ?? null;
  }

  listPages(): PublicPage[] {
    return this.db.query<PageRow, [string]>(
      'SELECT slug,service_id,provider_id,title,description,enabled FROM agenda_public_pages WHERE brand_id=? ORDER BY slug'
    ).all(this.brandId).map(row => ({
      slug: row.slug, serviceId: row.service_id, providerId: row.provider_id,
      title: row.title, description: row.description, enabled: row.enabled === 1,
      path: `/book/${row.slug}`,
    }));
  }

  removePage(slug: string): boolean {
    if (!validSlug(slug)) return false;
    return this.db.run('DELETE FROM agenda_public_pages WHERE brand_id=? AND slug=?',
      [this.brandId, slug]).changes === 1;
  }

  ownerBookings(limit = 100): OwnerPublicBooking[] {
    const bounded = Math.min(Math.max(Math.round(limit), 1), 200);
    const rows = this.db.query<BookingRow, [string, number]>(
      'SELECT appointment_id,slug,name,phone,email,contact_id,token_version,created_at_ms FROM agenda_public_bookings WHERE brand_id=? ORDER BY created_at_ms DESC LIMIT ?'
    ).all(this.brandId, bounded);
    return rows.flatMap(row => {
      const appointment = this.agenda.getAppointment(row.appointment_id);
      if (!appointment) return [];
      return [{
        appointmentId: row.appointment_id, slug: row.slug, name: row.name,
        phone: row.phone, email: row.email, status: appointment.status,
        startMs: appointment.startMs, endMs: appointment.endMs,
        meetingUrl: appointment.meetingState === 'created' ? appointment.meetingUrl : null,
        createdAtMs: row.created_at_ms,
      }];
    });
  }

  revokeToken(appointmentId: string): boolean {
    return this.db.run(
      'UPDATE agenda_public_bookings SET token_version=token_version+1 WHERE brand_id=? AND appointment_id=?',
      [this.brandId, appointmentId]).changes === 1;
  }

  // --- Public surface ------------------------------------------------------

  publicPage(slug: string): PublicPageInfo | null {
    const page = this.pageRow(slug);
    if (!page || page.enabled !== 1) return null;
    const info = this.agenda.scheduleInfo(page.service_id, page.provider_id);
    if (!info) return null;
    return {
      slug: page.slug, title: page.title, description: page.description,
      durationMin: info.durationMin, timeZone: info.timeZone,
    };
  }

  async publicSlots(slug: string, fromMs: number, toMs: number):
    Promise<{ status: string; slots: Array<{ startMs: number; endMs: number }>; timeZone: string | null } | null> {
    const page = this.pageRow(slug);
    if (!page || page.enabled !== 1) return null;
    const result = await this.agenda.slotsVerified(page.service_id, page.provider_id, fromMs, toMs);
    return {
      status: result.status,
      slots: result.slots.map(slot => ({ startMs: slot.startMs, endMs: slot.endMs })),
      timeZone: result.timeZone,
    };
  }

  private peerKey(peer: string): string {
    return this.hmacHex(`peer:${peer}`).slice(0, 32);
  }

  /** Coarse per-peer guard for every public request; 0 = allowed. */
  guardPeer(peer: string, kind: 'read' | 'write'): number {
    const now = this.now();
    return kind === 'read'
      ? this.limiter.hit(`read:${this.peerKey(peer)}`, 120, MIN, now)
      : this.limiter.hit(`write:${this.peerKey(peer)}`, 60, MIN, now);
  }

  async hold(slug: string, input: unknown, peer: string): Promise<PublicHoldResult> {
    const page = this.pageRow(slug);
    if (!page || page.enabled !== 1) return { ok: false, error: 'not_found' };
    if (!isRecord(input)) return { ok: false, error: 'invalid' };
    const allowed = new Set(['startMs', 'name', 'phone', 'email', 'consent', 'website']);
    if (!Object.keys(input).every(key => allowed.has(key))) return { ok: false, error: 'invalid' };
    // Honeypot: a filled hidden field is a bot; answer like bad input.
    if (input.website !== undefined && input.website !== '') return { ok: false, error: 'invalid' };
    if (input.consent !== true) return { ok: false, error: 'invalid' };
    const name = cleanText(input.name, 2, 80);
    const startMs = input.startMs;
    if (!name || typeof startMs !== 'number' || !Number.isSafeInteger(startMs) || startMs <= this.now()) {
      return { ok: false, error: 'invalid' };
    }
    const phone = input.phone === undefined ? null
      : typeof input.phone === 'string' ? normalizePhone(input.phone.trim()) : null;
    const emailRaw = input.email === undefined ? null
      : typeof input.email === 'string' ? input.email.trim().toLowerCase() : null;
    const email = emailRaw !== null && validEmail(emailRaw) ? emailRaw : null;
    if ((input.phone !== undefined && !phone) || (input.email !== undefined && !email) || (!phone && !email)) {
      return { ok: false, error: 'invalid' };
    }
    const now = this.now();
    const peerRetry = this.limiter.hit(`hold:${this.peerKey(peer)}`, 5, 10 * MIN, now);
    if (peerRetry) return { ok: false, error: 'rate_limited', retryAfterSec: peerRetry };
    const contactId = `pub:${this.hmacHex(`contact:${this.brandId}:${phone ?? email}`).slice(0, 24)}`;
    const contactRetry = this.limiter.hit(`contact:${contactId}`, 5, 10 * MIN, now);
    if (contactRetry) return { ok: false, error: 'rate_limited', retryAfterSec: contactRetry };
    if (this.agenda.activeCountForContact(contactId) >= MAX_ACTIVE_PER_CONTACT) {
      return { ok: false, error: 'unavailable' };
    }
    const held = await this.agenda.holdPublicVerified({
      serviceId: page.service_id, providerId: page.provider_id, publicContactId: contactId, startMs,
    });
    if (!held.appointment) {
      return { ok: false, error: held.error === 'calendar_unverified' ? 'calendar_unverified' : 'unavailable' };
    }
    try {
      this.db.run(`
        INSERT INTO agenda_public_bookings (brand_id,appointment_id,slug,name,phone,email,contact_id,token_version,consent_at_ms,created_at_ms)
        VALUES (?,?,?,?,?,?,?,?,?,?)
      `, [this.brandId, held.appointment.id, page.slug, name, phone, email, contactId, 1, now, now]);
    } catch {
      this.agenda.cancel(held.appointment.id);
      return { ok: false, error: 'unavailable' };
    }
    // #461: the form's explicit consent binds the entered phone as the
    // delivery identity, so offers/reminders reach a visitor who never
    // messaged the business instead of holding unbound.
    if (phone) this.agenda.bindConsentAlias(phone, `agenda-booking:${held.appointment.id}`, now);
    return {
      ok: true, holdId: held.appointment.id, expiresAtMs: held.appointment.holdExpiresAtMs,
      token: this.issueToken(held.appointment.id, 1, held.appointment.startMs),
    };
  }

  // --- Manage tokens -------------------------------------------------------

  private issueToken(appointmentId: string, version: number, startMs: number): string {
    const payload = Buffer.from(JSON.stringify({ a: appointmentId, v: version, exp: startMs + 24 * 60 * MIN }), 'utf8')
      .toString('base64url');
    const sig = createHmac('sha256', this.secret()).update(`pb1.${payload}`, 'utf8').digest('base64url');
    return `pb1.${payload}.${sig}`;
  }

  private verifyToken(token: unknown): BookingRow | null {
    if (typeof token !== 'string' || token.length < 10 || token.length > MAX_TOKEN_LENGTH) return null;
    const parts = token.split('.');
    if (parts.length !== 3 || parts[0] !== 'pb1' || !parts[1] || !parts[2]) return null;
    const expected = createHmac('sha256', this.secret()).update(`pb1.${parts[1]}`, 'utf8').digest('base64url');
    if (!timingSafeEqual(digest(parts[2]), digest(expected))) return null;
    let payload: unknown;
    try {
      payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    } catch {
      return null;
    }
    if (!isRecord(payload) || typeof payload.a !== 'string' || typeof payload.v !== 'number' ||
        typeof payload.exp !== 'number' || !Number.isSafeInteger(payload.exp)) return null;
    if (payload.exp <= this.now()) return null;
    const row = this.db.query<BookingRow, [string, string]>(
      'SELECT appointment_id,slug,name,phone,email,contact_id,token_version,created_at_ms FROM agenda_public_bookings WHERE brand_id=? AND appointment_id=?'
    ).get(this.brandId, payload.a);
    if (!row || row.token_version !== payload.v) return null;
    return row;
  }

  private viewFor(row: BookingRow, token: string): PublicBookingView | null {
    const appointment = this.agenda.getAppointment(row.appointment_id);
    if (!appointment) return null;
    const page = this.pageRow(row.slug);
    const info = page ? this.agenda.scheduleInfo(page.service_id, page.provider_id) : null;
    const now = this.now();
    const live = (appointment.status === 'held' || appointment.status === 'confirmed') && appointment.startMs > now;
    return {
      status: appointment.status,
      startMs: appointment.startMs,
      endMs: appointment.endMs,
      timeZone: info?.timeZone ?? 'UTC',
      title: page?.title ?? '',
      name: row.name,
      contactMasked: maskContact(row.phone, row.email),
      meetingUrl: appointment.status === 'confirmed' && appointment.meetingState === 'created'
        ? appointment.meetingUrl : null,
      canCancel: live,
      canReschedule: live && page?.enabled === 1,
      managePath: `/book/manage/${token}`,
    };
  }

  view(token: unknown): PublicBookingView | null {
    const row = this.verifyToken(token);
    return row && typeof token === 'string' ? this.viewFor(row, token) : null;
  }

  async confirm(token: unknown): Promise<PublicManageResult> {
    const row = this.verifyToken(token);
    if (!row || typeof token !== 'string') return { ok: false, error: 'not_found' };
    const result = await this.agenda.confirmPublicVerified(row.appointment_id);
    if (!result.appointment) {
      return { ok: false, error: result.error === 'calendar_unverified' ? 'calendar_unverified' : 'unavailable' };
    }
    const view = this.viewFor(row, token);
    return view ? { ok: true, booking: view } : { ok: false, error: 'unavailable' };
  }

  async cancel(token: unknown): Promise<PublicManageResult> {
    const row = this.verifyToken(token);
    if (!row || typeof token !== 'string') return { ok: false, error: 'not_found' };
    const result = await this.agenda.cancelVerified(row.appointment_id);
    if (!result.appointment) return { ok: false, error: 'unavailable' };
    const view = this.viewFor(row, token);
    return view ? { ok: true, booking: view } : { ok: false, error: 'unavailable' };
  }

  async reschedule(token: unknown, startMs: unknown): Promise<PublicManageResult> {
    const row = this.verifyToken(token);
    if (!row || typeof token !== 'string') return { ok: false, error: 'not_found' };
    if (typeof startMs !== 'number' || !Number.isSafeInteger(startMs) || startMs <= this.now()) {
      return { ok: false, error: 'invalid' };
    }
    const page = this.pageRow(row.slug);
    if (!page || page.enabled !== 1) return { ok: false, error: 'unavailable' };
    const result = await this.agenda.rescheduleVerified(row.appointment_id, startMs);
    if (!result.appointment) {
      return { ok: false, error: result.error === 'calendar_unverified' ? 'calendar_unverified' : 'unavailable' };
    }
    const fresh = this.issueToken(row.appointment_id, row.token_version, result.appointment.startMs);
    const view = this.viewFor(row, fresh);
    return view ? { ok: true, booking: view, token: fresh } : { ok: false, error: 'unavailable' };
  }

  async slotsForToken(token: unknown, fromMs: number, toMs: number):
    Promise<{ status: string; slots: Array<{ startMs: number; endMs: number }>; timeZone: string | null } | null> {
    const row = this.verifyToken(token);
    if (!row) return null;
    return this.publicSlots(row.slug, fromMs, toMs);
  }

  // --- Public waitlist (#461 remainder) ------------------------------------
  //
  // Visitors join the same consent-gated queue WhatsApp contacts use: the
  // store enforces the consent literal, urgency-first/FIFO order, and lapse
  // settlement. A phone number is required because promotion offers are
  // delivered over WhatsApp with a signed claim link; email stays optional
  // owner-visible detail. Public urgency is always 0 — only the owner can
  // reprioritize, so the queue cannot be gamed by self-declared urgency.

  private waitlistRow(entryId: string): PublicWaitlistRow | null {
    return this.db.query<PublicWaitlistRow, [string, string]>(
      'SELECT entry_id,slug,name,phone,email,contact_id,locale,token_version,consent_at_ms,created_at_ms FROM agenda_public_waitlist WHERE brand_id=? AND entry_id=?'
    ).get(this.brandId, entryId) ?? null;
  }

  private issueWaitlistToken(entryId: string, version: number, latestMs: number): string {
    const payload = Buffer.from(JSON.stringify({ w: entryId, v: version, exp: latestMs + 24 * 60 * MIN }), 'utf8')
      .toString('base64url');
    const sig = createHmac('sha256', this.secret()).update(`pw1.${payload}`, 'utf8').digest('base64url');
    return `pw1.${payload}.${sig}`;
  }

  private verifyWaitlistToken(token: unknown): PublicWaitlistRow | null {
    if (typeof token !== 'string' || token.length < 10 || token.length > MAX_TOKEN_LENGTH) return null;
    const parts = token.split('.');
    if (parts.length !== 3 || parts[0] !== 'pw1' || !parts[1] || !parts[2]) return null;
    const expected = createHmac('sha256', this.secret()).update(`pw1.${parts[1]}`, 'utf8').digest('base64url');
    if (!timingSafeEqual(digest(parts[2]), digest(expected))) return null;
    let payload: unknown;
    try {
      payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    } catch {
      return null;
    }
    if (!isRecord(payload) || typeof payload.w !== 'string' || typeof payload.v !== 'number' ||
        typeof payload.exp !== 'number' || !Number.isSafeInteger(payload.exp)) return null;
    if (payload.exp <= this.now()) return null;
    const row = this.waitlistRow(payload.w);
    if (!row || row.token_version !== payload.v) return null;
    return row;
  }

  private waitlistViewFor(row: PublicWaitlistRow, token: string): PublicWaitlistView | null {
    const entry = this.agenda.waitlistEntry(row.entry_id);
    if (!entry) return null;
    const page = this.pageRow(row.slug);
    const info = page ? this.agenda.scheduleInfo(page.service_id, page.provider_id) : null;
    const queue = this.agenda.listWaitlist({ serviceId: entry.serviceId, providerId: entry.providerId });
    const index = queue.findIndex(e => e.id === entry.id);
    let offer: PublicWaitlistView['offer'] = null;
    if (entry.status === 'offered' && entry.offerAppointmentId && entry.offerExpiresAtMs) {
      const appointment = this.agenda.getAppointment(entry.offerAppointmentId);
      if (appointment && appointment.status === 'held') {
        offer = { startMs: appointment.startMs, endMs: appointment.endMs, expiresAtMs: entry.offerExpiresAtMs };
      }
    }
    return {
      status: entry.status,
      position: index >= 0 ? index + 1 : 0,
      title: page?.title ?? '',
      timeZone: info?.timeZone ?? 'UTC',
      name: row.name,
      contactMasked: maskContact(row.phone, row.email),
      earliestMs: entry.earliestMs,
      latestMs: entry.latestMs,
      offer,
      waitlistPath: `/book/waitlist/${token}`,
    };
  }

  async joinWaitlist(slug: string, input: unknown, peer: string): Promise<PublicWaitlistJoinResult> {
    const page = this.pageRow(slug);
    if (!page || page.enabled !== 1) return { ok: false, error: 'not_found' };
    if (!isRecord(input)) return { ok: false, error: 'invalid' };
    const allowed = new Set(['name', 'phone', 'email', 'consent', 'website', 'earliestMs', 'latestMs', 'locale']);
    if (!Object.keys(input).every(key => allowed.has(key))) return { ok: false, error: 'invalid' };
    if (input.website !== undefined && input.website !== '') return { ok: false, error: 'invalid' };
    if (input.consent !== true) return { ok: false, error: 'invalid' };
    const name = cleanText(input.name, 2, 80);
    const { earliestMs, latestMs } = input;
    if (!name || typeof earliestMs !== 'number' || !Number.isSafeInteger(earliestMs) ||
        typeof latestMs !== 'number' || !Number.isSafeInteger(latestMs) ||
        latestMs <= earliestMs || latestMs - earliestMs > MAX_WAITLIST_WINDOW_MS ||
        latestMs <= this.now() || earliestMs < 0) {
      return { ok: false, error: 'invalid' };
    }
    // Offers arrive over WhatsApp, so a phone number is the delivery
    // channel and is required; email is optional owner-visible detail.
    const phone = typeof input.phone === 'string' ? normalizePhone(input.phone.trim()) : null;
    const emailRaw = input.email === undefined ? null
      : typeof input.email === 'string' ? input.email.trim().toLowerCase() : null;
    const email = emailRaw !== null && validEmail(emailRaw) ? emailRaw : null;
    if (!phone || (input.email !== undefined && !email)) return { ok: false, error: 'invalid' };
    const locale = input.locale === undefined ? 'en' : input.locale;
    if (locale !== 'ar' && locale !== 'en') return { ok: false, error: 'invalid' };
    const now = this.now();
    const peerRetry = this.limiter.hit(`waitlist:${this.peerKey(peer)}`, 5, 10 * MIN, now);
    if (peerRetry) return { ok: false, error: 'rate_limited', retryAfterSec: peerRetry };
    const contactId = `pub:${this.hmacHex(`contact:${this.brandId}:${phone}`).slice(0, 24)}`;
    const contactRetry = this.limiter.hit(`contact:${contactId}`, 5, 10 * MIN, now);
    if (contactRetry) return { ok: false, error: 'rate_limited', retryAfterSec: contactRetry };
    const activeWaitlist = this.agenda.listWaitlist().filter(e => e.contactId === contactId).length;
    if (this.agenda.activeCountForContact(contactId) + activeWaitlist >= MAX_ACTIVE_PER_CONTACT) {
      return { ok: false, error: 'unavailable' };
    }
    const entry = this.agenda.joinPublicWaitlist({
      serviceId: page.service_id, providerId: page.provider_id, publicContactId: contactId,
      earliestMs, latestMs, consent: input.consent,
    });
    if (!entry) return { ok: false, error: 'invalid' };
    this.db.run(`
      INSERT OR IGNORE INTO agenda_public_waitlist
        (brand_id,entry_id,slug,name,phone,email,contact_id,locale,token_version,consent_at_ms,created_at_ms)
      VALUES (?,?,?,?,?,?,?,?,1,?,?)
    `, [this.brandId, entry.id, page.slug, name, phone, email, contactId, locale, now, now]);
    const row = this.waitlistRow(entry.id);
    if (!row) return { ok: false, error: 'unavailable' };
    // #461: waitlist consent binds the phone before any promotion offer.
    this.agenda.bindConsentAlias(phone, `agenda-waitlist:${entry.id}`, now);
    // A slot may already be free inside the window: offer immediately.
    await this.agenda.promote();
    const token = this.issueWaitlistToken(entry.id, row.token_version, entry.latestMs);
    const view = this.waitlistViewFor(row, token);
    return view ? { ok: true, token, waitlist: view } : { ok: false, error: 'unavailable' };
  }

  waitlistView(token: unknown): PublicWaitlistView | null {
    const row = this.verifyWaitlistToken(token);
    return row && typeof token === 'string' ? this.waitlistViewFor(row, token) : null;
  }

  /**
   * Claim the offered hold. The hold was reserved for this entry alone at
   * promotion, so a claim can only confirm that one appointment; concurrent
   * replays observe the same confirmed booking instead of double-booking.
   */
  async claimWaitlist(token: unknown): Promise<PublicClaimResult> {
    const row = this.verifyWaitlistToken(token);
    if (!row) return { ok: false, error: 'not_found' };
    const entry = this.agenda.waitlistEntry(row.entry_id);
    if (!entry?.offerAppointmentId) return { ok: false, error: 'unavailable' };
    const bookingRow = this.db.query<BookingRow, [string, string]>(
      'SELECT appointment_id,slug,name,phone,email,contact_id,token_version,created_at_ms FROM agenda_public_bookings WHERE brand_id=? AND appointment_id=?'
    ).get(this.brandId, entry.offerAppointmentId);
    if (!bookingRow) return { ok: false, error: 'unavailable' };
    const appointment = this.agenda.getAppointment(entry.offerAppointmentId);
    if (appointment?.status === 'confirmed' && entry.status === 'accepted') {
      const manageToken = this.issueToken(bookingRow.appointment_id, bookingRow.token_version, appointment.startMs);
      const view = this.viewFor(bookingRow, manageToken);
      return view ? { ok: true, booking: view, token: manageToken } : { ok: false, error: 'unavailable' };
    }
    if (entry.status !== 'offered') return { ok: false, error: 'unavailable' };
    const result = await this.agenda.confirmPublicVerified(entry.offerAppointmentId);
    if (!result.appointment) {
      // A concurrent claim may have won between our read and confirm.
      const settled = this.agenda.getAppointment(entry.offerAppointmentId);
      if (settled?.status === 'confirmed') {
        const manageToken = this.issueToken(bookingRow.appointment_id, bookingRow.token_version, settled.startMs);
        const view = this.viewFor(bookingRow, manageToken);
        if (view) return { ok: true, booking: view, token: manageToken };
      }
      return { ok: false, error: result.error === 'calendar_unverified' ? 'calendar_unverified' : 'unavailable' };
    }
    const manageToken = this.issueToken(bookingRow.appointment_id, bookingRow.token_version, result.appointment.startMs);
    const view = this.viewFor(bookingRow, manageToken);
    return view ? { ok: true, booking: view, token: manageToken } : { ok: false, error: 'unavailable' };
  }

  async leaveWaitlist(token: unknown): Promise<PublicWaitlistResult> {
    const row = this.verifyWaitlistToken(token);
    if (!row || typeof token !== 'string') return { ok: false, error: 'not_found' };
    return this.leaveWaitlistEntry(row, token);
  }

  private async leaveWaitlistEntry(row: PublicWaitlistRow, token: string): Promise<PublicWaitlistResult> {
    const entry = this.agenda.waitlistEntry(row.entry_id);
    if (!entry || (entry.status !== 'waiting' && entry.status !== 'offered')) {
      const view = this.waitlistViewFor(row, token);
      return view ? { ok: true, waitlist: view } : { ok: false, error: 'unavailable' };
    }
    const offerId = entry.status === 'offered' ? entry.offerAppointmentId : null;
    if (!this.agenda.leaveWaitlist(row.entry_id)) return { ok: false, error: 'unavailable' };
    this.settleOfferDeliveries([row.entry_id]);
    // Releasing an offered hold promotes the next in line immediately.
    if (offerId) await this.agenda.cancelVerified(offerId);
    else await this.agenda.promote();
    const view = this.waitlistViewFor(row, token);
    return view ? { ok: true, waitlist: view } : { ok: false, error: 'unavailable' };
  }

  // --- Offer delivery bookkeeping ------------------------------------------

  /**
   * Record a promotion offer for a public entry: materialize the public
   * booking row (so claim/manage machinery is shared) and queue the
   * WhatsApp delivery carrying the signed claim link.
   */
  recordOffer(entry: { id: string; latestMs: number },
    appointment: { id: string; startMs: number; endMs: number; holdExpiresAtMs: number }): PublicOfferDelivery | null {
    const row = this.waitlistRow(entry.id);
    if (!row?.phone) return null;
    const now = this.now();
    this.db.run(`
      INSERT OR IGNORE INTO agenda_public_bookings (brand_id,appointment_id,slug,name,phone,email,contact_id,token_version,consent_at_ms,created_at_ms)
      VALUES (?,?,?,?,?,?,?,?,?,?)
    `, [this.brandId, appointment.id, row.slug, row.name, row.phone, row.email, row.contact_id, 1, row.consent_at_ms, now]);
    const token = this.issueWaitlistToken(entry.id, row.token_version, entry.latestMs);
    const claimPath = `/book/waitlist/${token}`;
    const chatId = phoneChatId(row.phone);
    this.db.run(`
      INSERT OR IGNORE INTO agenda_public_offer_deliveries
        (brand_id,entry_id,appointment_id,chat_id,claim_path,state,attempts,created_at_ms,updated_at_ms)
      VALUES (?,?,?,?,?,'pending',0,?,?)
    `, [this.brandId, entry.id, appointment.id, chatId, claimPath, now, now]);
    return {
      entryId: entry.id, appointmentId: appointment.id, chatId, claimPath,
      text: this.offerText(row, appointment, claimPath),
      startMs: appointment.startMs, expiresAtMs: appointment.holdExpiresAtMs,
      ...this.offerValues(row),
    };
  }

  /** Template-variable values + consent evidence for one offer (#461). */
  private offerValues(row: PublicWaitlistRow): Pick<PublicOfferDelivery, 'name' | 'serviceTitle' | 'providerId' | 'timeZone' | 'locale' | 'consentAtMs'> {
    const page = this.pageRow(row.slug);
    const info = page ? this.agenda.scheduleInfo(page.service_id, page.provider_id) : null;
    return {
      name: row.name,
      serviceTitle: page?.title ?? '',
      providerId: page?.provider_id ?? '',
      timeZone: info?.timeZone ?? 'UTC',
      locale: row.locale,
      consentAtMs: row.consent_at_ms,
    };
  }

  private offerText(row: PublicWaitlistRow,
    appointment: { startMs: number; holdExpiresAtMs: number }, claimPath: string): string {
    const page = this.pageRow(row.slug);
    const info = page ? this.agenda.scheduleInfo(page.service_id, page.provider_id) : null;
    const timeZone = info?.timeZone ?? 'UTC';
    const minutes = Math.max(1, Math.round((appointment.holdExpiresAtMs - this.now()) / MIN));
    const when = new Intl.DateTimeFormat(row.locale === 'ar' ? 'ar-EG' : 'en-GB', {
      timeZone, weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).format(new Date(appointment.startMs));
    const title = page?.title ?? '';
    return row.locale === 'ar'
      ? `أخبار سارة — توفّر موعد لـ ${title} يوم ${when} (${timeZone}). أكّد حجزك خلال ${minutes} دقيقة من الرابط: ${claimPath}`
      : `Good news — a spot opened for ${title} on ${when} (${timeZone}). Claim it within ${minutes} minutes: ${claimPath}`;
  }

  /**
   * Live offers whose WhatsApp delivery is still owed. Transport failures
   * burn bounded attempts; held deliveries (closed window, unusable
   * template, unbound identity) re-plan every tick without burning any.
   */
  pendingOfferDeliveries(nowMs: number): PublicOfferDelivery[] {
    const rows = this.db.query<OfferDeliveryRow, [string, number, number]>(`
      SELECT d.entry_id, d.appointment_id, d.chat_id, d.claim_path, d.state, d.attempts, d.route, d.hold_reason
      FROM agenda_public_offer_deliveries d
      JOIN agenda_waitlist w ON w.brand_id=d.brand_id AND w.id=d.entry_id
      WHERE d.brand_id=? AND d.state IN ('pending','failed','held') AND d.attempts<?
        AND w.status='offered' AND w.offer_expires_ms>?
      ORDER BY d.created_at_ms ASC LIMIT 20
    `).all(this.brandId, MAX_OFFER_DELIVERY_ATTEMPTS, nowMs);
    return rows.flatMap(row => {
      const entry = this.agenda.waitlistEntry(row.entry_id);
      const waitRow = this.waitlistRow(row.entry_id);
      const appointment = this.agenda.getAppointment(row.appointment_id);
      if (!entry || !waitRow || !appointment) return [];
      return [{
        entryId: row.entry_id, appointmentId: row.appointment_id, chatId: row.chat_id,
        claimPath: row.claim_path,
        text: this.offerText(waitRow, appointment, row.claim_path),
        startMs: appointment.startMs, expiresAtMs: appointment.holdExpiresAtMs,
        ...this.offerValues(waitRow),
      }];
    });
  }

  markOfferDelivery(entryId: string, appointmentId: string, sent: boolean): void {
    this.markOfferDeliveryOutcome(entryId, appointmentId,
      sent ? { state: 'sent' } : { state: 'failed' }, 'text');
  }

  /**
   * Records one delivery attempt (#461 template fallback): sent clears the
   * hold, a transport failure burns one bounded attempt, and a hold keeps
   * the delivery live with its reason for the owner and the next tick.
   */
  markOfferDeliveryOutcome(
    entryId: string, appointmentId: string,
    outcome: { state: 'sent' } | { state: 'failed' } | { state: 'held'; holdReason: string },
    route: 'text' | 'template',
  ): void {
    if (outcome.state === 'held') {
      this.db.run(`
        UPDATE agenda_public_offer_deliveries
        SET state='held', route=?, hold_reason=?, updated_at_ms=?
        WHERE brand_id=? AND entry_id=? AND appointment_id=? AND state IN ('pending','failed','held')
      `, [route, outcome.holdReason.slice(0, 512), this.now(), this.brandId, entryId, appointmentId]);
      return;
    }
    this.db.run(`
      UPDATE agenda_public_offer_deliveries
      SET attempts=attempts+1, route=?, hold_reason=NULL,
        state=CASE WHEN ?='sent' THEN 'sent'
          WHEN attempts+1>=? THEN 'failed' ELSE 'pending' END,
        updated_at_ms=?
      WHERE brand_id=? AND entry_id=? AND appointment_id=? AND state IN ('pending','failed','held')
    `, [route, outcome.state, MAX_OFFER_DELIVERY_ATTEMPTS, this.now(), this.brandId, entryId, appointmentId]);
  }

  /** Lapsed or released offers stop retrying their WhatsApp delivery. */
  settleOfferDeliveries(entryIds: readonly string[]): void {
    for (const entryId of entryIds) {
      this.db.run(`
        UPDATE agenda_public_offer_deliveries SET state='lapsed', updated_at_ms=?
        WHERE brand_id=? AND entry_id=? AND state IN ('pending','failed','held')
      `, [this.now(), this.brandId, entryId]);
    }
  }

  /** Current delivery state for one offer, for owner surfaces. */
  offerDeliveryState(entryId: string): { state: string; route: string | null; holdReason: string | null } | null {
    const row = this.db.query<OfferDeliveryRow, [string, string]>(`
      SELECT entry_id, appointment_id, chat_id, claim_path, state, attempts, route, hold_reason
      FROM agenda_public_offer_deliveries WHERE brand_id=? AND entry_id=?
      ORDER BY created_at_ms DESC LIMIT 1
    `).get(this.brandId, entryId);
    return row ? { state: row.state, route: row.route, holdReason: row.hold_reason } : null;
  }

  /**
   * Reminder + template-verifier evidence for a public booking (#461):
   * the visitor's WhatsApp identity, consent moment, locale, and a fresh
   * signed manage link. Null when the appointment is not a public booking
   * or carries no phone to deliver to.
   */
  publicReminderTarget(appointmentId: string): {
    chatId: string; name: string; locale: string; consentAtMs: number;
    managePath: string; serviceTitle: string; providerId: string; timeZone: string;
  } | null {
    const row = this.db.query<BookingRow, [string, string]>(`
      SELECT appointment_id,slug,name,phone,email,contact_id,token_version,consent_at_ms,created_at_ms
      FROM agenda_public_bookings WHERE brand_id=? AND appointment_id=?
    `).get(this.brandId, appointmentId);
    if (!row?.phone) return null;
    const appointment = this.agenda.getAppointment(appointmentId);
    if (!appointment) return null;
    const page = this.pageRow(row.slug);
    const info = page ? this.agenda.scheduleInfo(page.service_id, page.provider_id) : null;
    // A booking claimed from the waitlist keeps the visitor's join locale.
    const waitRow = this.db.query<{ locale: string }, [string, string]>(
      'SELECT locale FROM agenda_public_waitlist WHERE brand_id=? AND contact_id=?'
    ).get(this.brandId, row.contact_id);
    return {
      chatId: phoneChatId(row.phone),
      name: row.name,
      locale: waitRow?.locale ?? 'en',
      consentAtMs: row.consent_at_ms,
      managePath: `/book/manage/${this.issueToken(appointmentId, row.token_version, appointment.startMs)}`,
      serviceTitle: page?.title ?? '',
      providerId: page?.provider_id ?? appointment.providerId,
      timeZone: info?.timeZone ?? 'UTC',
    };
  }

  /** Consent revoked (#461): pending public offers to that chat lapse now. */
  supersedeOffersForChat(chatId: string): void {
    this.db.run(`
      UPDATE agenda_public_offer_deliveries SET state='lapsed', updated_at_ms=?
      WHERE brand_id=? AND chat_id=? AND state IN ('pending','held')
    `, [this.now(), this.brandId, chatId]);
  }

  /** Consent moment for a public waitlist offer, for the template verifier. */
  offerConsentAtMs(entryId: string): number | null {
    return this.waitlistRow(entryId)?.consent_at_ms ?? null;
  }

  // --- Owner waitlist surface ------------------------------------------------

  ownerWaitlist(limit = 200): OwnerPublicWaitlistEntry[] {
    const bounded = Math.min(Math.max(Math.round(limit), 1), 200);
    const rows = this.db.query<PublicWaitlistRow, [string, number]>(`
      SELECT p.entry_id,p.slug,p.name,p.phone,p.email,p.contact_id,p.locale,p.token_version,p.consent_at_ms,p.created_at_ms
      FROM agenda_public_waitlist p
      JOIN agenda_waitlist w ON w.brand_id=p.brand_id AND w.id=p.entry_id
      WHERE p.brand_id=? ORDER BY w.urgency DESC, w.created_at_ms ASC, w.rowid ASC LIMIT ?
    `).all(this.brandId, bounded);
    return rows.flatMap(row => {
      const entry = this.agenda.waitlistEntry(row.entry_id);
      if (!entry) return [];
      const offer = entry.offerAppointmentId ? this.agenda.getAppointment(entry.offerAppointmentId) : undefined;
      const delivery = this.offerDeliveryState(row.entry_id);
      return [{
        entryId: row.entry_id, slug: row.slug, name: row.name, phone: row.phone, email: row.email,
        status: entry.status, urgency: entry.urgency,
        earliestMs: entry.earliestMs, latestMs: entry.latestMs,
        offerStartMs: offer?.startMs ?? null, offerExpiresAtMs: entry.offerExpiresAtMs,
        offersMissed: entry.offersMissed, createdAtMs: row.created_at_ms,
        deliveryState: delivery?.state ?? null,
        deliveryRoute: delivery?.route ?? null,
        holdReason: delivery?.holdReason ?? null,
      }];
    });
  }

  async ownerRemoveWaitlist(entryId: string): Promise<boolean> {
    const row = this.waitlistRow(entryId);
    if (!row) return false;
    const entry = this.agenda.waitlistEntry(entryId);
    if (!entry || (entry.status !== 'waiting' && entry.status !== 'offered')) return false;
    const result = await this.leaveWaitlistEntry(row, '');
    return result.ok;
  }

  ownerSetWaitlistUrgency(entryId: string, urgency: number): boolean {
    if (!this.waitlistRow(entryId)) return false;
    return this.agenda.setWaitlistUrgency(entryId, urgency);
  }

  revokeWaitlistToken(entryId: string): boolean {
    return this.db.run(
      'UPDATE agenda_public_waitlist SET token_version=token_version+1 WHERE brand_id=? AND entry_id=?',
      [this.brandId, entryId]).changes === 1;
  }
}
