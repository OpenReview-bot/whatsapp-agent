import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Database } from 'bun:sqlite';
import { isRecord } from '../domain/sqlite-values';
import type { OwnerAgenda } from './owner-agenda';
import { migratePublicBookingSchema } from './public-booking-schema';
import {
  MAX_ACTIVE_PER_CONTACT,
  MAX_TOKEN_LENGTH,
  MIN,
  WindowLimiter,
  cleanText,
  digest,
  maskContact,
  normalizePhone,
  validEmail,
  validSlug,
} from './public-booking-input';
import {
  type BookingRow,
  type OwnerPublicBooking,
  type PageRow,
  type PublicBookingView,
  type PublicHoldResult,
  type PublicManageResult,
  type PublicPage,
  type PublicPageInfo,
} from './public-booking-types';

/**
 * Pages, bookings and signed manage tokens for the public booking page
 * (#461). PublicBooking extends it with the public waitlist and its offers.
 */
export class PublicBookingCore {
  protected readonly limiter = new WindowLimiter();
  private secretCache: string | undefined;

  constructor(
    protected readonly db: Database,
    protected readonly brandId: string,
    protected readonly agenda: OwnerAgenda,
    protected readonly now: () => number = Date.now,
  ) {
    migratePublicBookingSchema(db);
  }

  protected secret(): string {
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

  protected hmacHex(message: string): string {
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

  protected pageRow(slug: string): PageRow | null {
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

  protected peerKey(peer: string): string {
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

  protected issueToken(appointmentId: string, version: number, startMs: number): string {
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

  protected viewFor(row: BookingRow, token: string): PublicBookingView | null {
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
}
