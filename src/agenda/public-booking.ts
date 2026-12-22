import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Database } from 'bun:sqlite';
import type { Context, Hono } from 'hono';
import { getConnInfo } from 'hono/bun';
import { MediaTooLargeError, readRequestBodyTextWithCap } from '../agent/media-bounds';
import { isRecord } from '../domain/sqlite-values';
import { runMigrations } from '../persistence/sqlite/migrations';
import { dashboardLoginPeer, readTrustedLoginProxies } from '../server/dashboard-auth';
import type { OwnerAgenda } from './owner-agenda';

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

const MIN = 60_000;
const MAX_BODY_BYTES = 8_192;
const MAX_TOKEN_LENGTH = 512;
const MAX_ACTIVE_PER_CONTACT = 3;
const RESERVED_SLUGS = new Set([
  'api', 'book', 'start', 'lp', 'manage', 'admin', 'agenda', 'public',
  'health', 'healthz', 'readyz', 'auth', 'funnel', 'brands', 'agent', 'v1',
  'static', 'assets', 'favicon', 'robots', 'sitemap', 'login', 'dashboard',
]);

export interface PublicPage {
  slug: string;
  serviceId: string;
  providerId: string;
  title: string;
  description: string;
  enabled: boolean;
  path: string;
}

export interface PublicPageInfo {
  slug: string;
  title: string;
  description: string;
  durationMin: number;
  timeZone: string;
}

export interface PublicBookingView {
  status: string;
  startMs: number;
  endMs: number;
  timeZone: string;
  title: string;
  name: string;
  contactMasked: string;
  meetingUrl: string | null;
  canCancel: boolean;
  canReschedule: boolean;
  managePath: string;
}

export interface OwnerPublicBooking {
  appointmentId: string;
  slug: string;
  name: string;
  phone: string | null;
  email: string | null;
  status: string;
  startMs: number;
  endMs: number;
  meetingUrl: string | null;
  createdAtMs: number;
}

export type PublicHoldResult =
  | { ok: true; holdId: string; expiresAtMs: number; token: string }
  | { ok: false; error: 'not_found' | 'invalid' | 'unavailable' | 'calendar_unverified' | 'rate_limited'; retryAfterSec?: number };

export type PublicManageResult =
  | { ok: true; booking: PublicBookingView; token?: string }
  | { ok: false; error: 'not_found' | 'invalid' | 'unavailable' | 'calendar_unverified' | 'rate_limited'; retryAfterSec?: number };

interface PageRow {
  slug: string; service_id: string; provider_id: string;
  title: string; description: string; enabled: number;
}

interface BookingRow {
  appointment_id: string; slug: string; name: string;
  phone: string | null; email: string | null; contact_id: string;
  token_version: number; created_at_ms: number;
}

function validSlug(slug: unknown): slug is string {
  if (typeof slug !== 'string' || slug.length < 3 || slug.length > 63) return false;
  if (RESERVED_SLUGS.has(slug)) return false;
  for (let i = 0; i < slug.length; i++) {
    const ch = slug.charAt(i);
    const alnum = (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9');
    if (!alnum && ch !== '-') return false;
    if (ch === '-' && (i === 0 || i === slug.length - 1)) return false;
  }
  return true;
}

function cleanText(value: unknown, min: number, max: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length < min || trimmed.length > max) return null;
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return null;
  }
  return trimmed;
}

/** Linear email check (no backtracking regex over untrusted input). */
function validEmail(value: string): boolean {
  if (value.length < 5 || value.length > 254) return false;
  const at = value.indexOf('@');
  if (at < 1 || at > 64 || value.indexOf('@', at + 1) !== -1) return false;
  const local = value.slice(0, at);
  const domain = value.slice(at + 1);
  if (local.startsWith('.') || local.endsWith('.') || domain.length < 4) return false;
  let dots = 0;
  let labelLen = 0;
  let lastDot = -1;
  for (let i = 0; i < value.length; i++) {
    const ch = value.charAt(i);
    if (ch === ' ' || ch.charCodeAt(0) < 0x21 || ch.charCodeAt(0) === 0x7f) return false;
  }
  for (let i = 0; i < domain.length; i++) {
    const ch = domain.charAt(i);
    if (ch === '.') {
      if (labelLen === 0) return false;
      dots++;
      labelLen = 0;
      lastDot = i;
      continue;
    }
    const ok = (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch === '-';
    if (!ok || (ch === '-' && labelLen === 0)) return false;
    labelLen++;
  }
  if (dots < 1 || labelLen < 2) return false;
  for (let i = lastDot + 1; i < domain.length; i++) {
    const ch = domain.charAt(i);
    if (!((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z'))) return false;
  }
  return true;
}

/** Normalize to +digits (or digits); 7-15 digits, linear scan. */
function normalizePhone(value: string): string | null {
  if (value.length > 32) return null;
  let digits = '';
  let plus = false;
  for (let i = 0; i < value.length; i++) {
    const ch = value.charAt(i);
    if (ch >= '0' && ch <= '9') digits += ch;
    else if (ch === '+' && i === 0) plus = true;
    else if (ch === ' ' || ch === '-' || ch === '(' || ch === ')') continue;
    else return null;
  }
  if (digits.length < 7 || digits.length > 15) return null;
  return (plus ? '+' : '') + digits;
}

function maskContact(phone: string | null, email: string | null): string {
  if (phone) return `•••${phone.slice(-2)}`;
  if (email) {
    const at = email.indexOf('@');
    return `${email.slice(0, 1)}•••@${email.slice(at + 1)}`;
  }
  return '•••';
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

/** Fixed-window limiter with bounded memory (O(1) oldest eviction). */
class WindowLimiter {
  private readonly buckets = new Map<string, { count: number; resetAtMs: number }>();

  constructor(private readonly maxEntries = 10_000) {}

  /** Returns 0 when allowed, else seconds until the window resets. */
  hit(key: string, limit: number, windowMs: number, nowMs: number): number {
    const bucket = this.buckets.get(key);
    if (!bucket || bucket.resetAtMs <= nowMs) {
      if (this.buckets.size >= this.maxEntries) {
        const oldest = this.buckets.keys().next().value;
        if (oldest !== undefined) this.buckets.delete(oldest);
      }
      this.buckets.set(key, { count: 1, resetAtMs: nowMs + windowMs });
      return 0;
    }
    bucket.count++;
    return bucket.count <= limit ? 0 : Math.max(1, Math.ceil((bucket.resetAtMs - nowMs) / 1000));
  }
}

export class PublicBooking {
  private readonly limiter = new WindowLimiter();
  private secretCache: string | undefined;

  constructor(
    private readonly db: Database,
    private readonly brandId: string,
    private readonly agenda: OwnerAgenda,
    private readonly now: () => number = Date.now,
  ) {
    runMigrations(db, 'agenda.public_booking', [{
      version: 1, name: 'public_pages_and_bookings', up: () => db.exec(`
        CREATE TABLE IF NOT EXISTS agenda_public_pages (
          brand_id TEXT NOT NULL, slug TEXT NOT NULL,
          service_id TEXT NOT NULL, provider_id TEXT NOT NULL,
          title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
          enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)),
          created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL,
          PRIMARY KEY (brand_id, slug)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS agenda_public_bookings (
          brand_id TEXT NOT NULL, appointment_id TEXT NOT NULL,
          slug TEXT NOT NULL, name TEXT NOT NULL,
          phone TEXT, email TEXT, contact_id TEXT NOT NULL,
          token_version INTEGER NOT NULL DEFAULT 1 CHECK(token_version >= 1),
          consent_at_ms INTEGER NOT NULL, created_at_ms INTEGER NOT NULL,
          PRIMARY KEY (brand_id, appointment_id)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS idx_agenda_public_bookings_contact
          ON agenda_public_bookings(brand_id, contact_id);
        CREATE TABLE IF NOT EXISTS agenda_public_secrets (
          brand_id TEXT NOT NULL PRIMARY KEY, secret_hex TEXT NOT NULL
        ) STRICT;
      `),
    }]);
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
}

// --- HTTP surface ----------------------------------------------------------

function peerOf(c: Context): string {
  let transport = 'unknown';
  try {
    transport = getConnInfo(c).remote.address ?? 'unknown';
  } catch {
    transport = 'unknown';
  }
  return dashboardLoginPeer(transport, c.req.header('x-forwarded-for'),
    readTrustedLoginProxies(process.env.AGENT_DASHBOARD_TRUSTED_PROXY));
}

function statusFor(error: 'not_found' | 'invalid' | 'unavailable' | 'calendar_unverified' | 'rate_limited'):
  400 | 404 | 409 | 429 | 503 {
  return error === 'not_found' ? 404 : error === 'invalid' ? 400
    : error === 'rate_limited' ? 429 : error === 'calendar_unverified' ? 503 : 409;
}

function errorBody(error: 'not_found' | 'invalid' | 'unavailable' | 'calendar_unverified' | 'rate_limited'): { error: string } {
  return {
    error: error === 'not_found' ? 'Not found'
      : error === 'calendar_unverified' ? 'temporarily_unavailable' : error,
  };
}

/** Bounded JSON read (FL-072): declared length pre-check + capped stream. */
async function readPublicJson(c: Context): Promise<{ tooLarge: boolean; body: Record<string, unknown> | null }> {
  if (Number(c.req.header('content-length') ?? 0) > MAX_BODY_BYTES) return { tooLarge: true, body: null };
  try {
    const parsed: unknown = JSON.parse(await readRequestBodyTextWithCap(c.req.raw, MAX_BODY_BYTES));
    return { tooLarge: false, body: isRecord(parsed) ? parsed : null };
  } catch (err) {
    return { tooLarge: err instanceof MediaTooLargeError, body: null };
  }
}

function rangeOf(c: Context): { fromMs: number; toMs: number } | null {
  const fromMs = Number(c.req.query('fromMs'));
  const toMs = Number(c.req.query('toMs'));
  if (!Number.isSafeInteger(fromMs) || !Number.isSafeInteger(toMs) || fromMs < 0 || toMs <= fromMs ||
      toMs - fromMs > 7 * 24 * 60 * MIN) return null;
  return { fromMs, toMs };
}

export function registerPublicBookingRoutes(app: Hono, booking: PublicBooking): void {
  app.use('/api/public/*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    const retry = booking.guardPeer(peerOf(c), c.req.method === 'GET' ? 'read' : 'write');
    if (retry) {
      c.header('Retry-After', String(retry));
      return c.json({ error: 'rate_limited' }, 429);
    }
    await next();
    return undefined;
  });

  app.get('/api/public/booking/:slug', (c) => {
    const page = booking.publicPage(c.req.param('slug'));
    return page ? c.json({ page }) : c.json({ error: 'Not found' }, 404);
  });

  app.get('/api/public/booking/:slug/slots', async (c) => {
    const range = rangeOf(c);
    if (!range) return c.json({ error: 'invalid' }, 400);
    const result = await booking.publicSlots(c.req.param('slug'), range.fromMs, range.toMs);
    if (!result) return c.json({ error: 'Not found' }, 404);
    if (result.status === 'sync_stale') return c.json({ error: 'temporarily_unavailable' }, 503);
    return c.json(result);
  });

  app.post('/api/public/booking/:slug/hold', async (c) => {
    const { tooLarge, body } = await readPublicJson(c);
    if (tooLarge) return c.json({ error: 'Payload too large' }, 413);
    if (!body) return c.json({ error: 'invalid' }, 400);
    const result = await booking.hold(c.req.param('slug'), body, peerOf(c));
    if (!result.ok) {
      if (result.retryAfterSec) c.header('Retry-After', String(result.retryAfterSec));
      return c.json(errorBody(result.error), statusFor(result.error));
    }
    return c.json({ holdId: result.holdId, expiresAtMs: result.expiresAtMs, token: result.token }, 201);
  });

  app.post('/api/public/booking/confirm', async (c) => {
    const { tooLarge, body } = await readPublicJson(c);
    if (tooLarge) return c.json({ error: 'Payload too large' }, 413);
    if (!body || typeof body.token !== 'string' || Object.keys(body).length !== 1) {
      return c.json({ error: 'invalid' }, 400);
    }
    const result = await booking.confirm(body.token);
    return result.ok ? c.json({ booking: result.booking })
      : c.json(errorBody(result.error), statusFor(result.error));
  });

  app.get('/api/public/booking/manage/:token', (c) => {
    const view = booking.view(c.req.param('token'));
    return view ? c.json({ booking: view }) : c.json({ error: 'Not found' }, 404);
  });

  app.get('/api/public/booking/manage/:token/slots', async (c) => {
    const range = rangeOf(c);
    if (!range) return c.json({ error: 'invalid' }, 400);
    const result = await booking.slotsForToken(c.req.param('token'), range.fromMs, range.toMs);
    if (!result) return c.json({ error: 'Not found' }, 404);
    if (result.status === 'sync_stale') return c.json({ error: 'temporarily_unavailable' }, 503);
    return c.json(result);
  });

  app.post('/api/public/booking/manage/:token/cancel', async (c) => {
    const result = await booking.cancel(c.req.param('token'));
    return result.ok ? c.json({ booking: result.booking })
      : c.json(errorBody(result.error), statusFor(result.error));
  });

  app.post('/api/public/booking/manage/:token/reschedule', async (c) => {
    const { tooLarge, body } = await readPublicJson(c);
    if (tooLarge) return c.json({ error: 'Payload too large' }, 413);
    if (!body || Object.keys(body).length !== 1) return c.json({ error: 'invalid' }, 400);
    const result = await booking.reschedule(c.req.param('token'), body.startMs);
    return result.ok ? c.json({ booking: result.booking, token: result.token })
      : c.json(errorBody(result.error), statusFor(result.error));
  });
}
