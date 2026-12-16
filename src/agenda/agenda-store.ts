import { readFileSync, renameSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { AvailabilityRule } from './slot-engine';

/**
 * Agenda persistence: services, availability rules, appointments and the
 * consent-gated waitlist. In-memory by default; an optional JSON file makes
 * holds survive restarts (atomic tmp+rename, ENOENT tolerated per FL-008).
 * The double-booking guard is a unique-slot check over active appointments:
 * at most one held/confirmed appointment may overlap a provider's timeline.
 */

export interface AgendaService {
  id: string;
  brandId: string;
  name: string;
  durationMin: number;
  providerIds: string[];
  /** Undecided holds release the slot after this long (default 24h). */
  holdMinutes: number;
  /** Waitlist offers expire after this long (default 60m). */
  offerMinutes?: number;
  reminderLeadMin: number;
  /** CRM stage a confirmed booking moves the contact to. */
  bookedStage?: string;
}

export type AppointmentStatus = 'held' | 'confirmed' | 'cancelled' | 'attended' | 'no_show';

export interface Appointment {
  id: string;
  brandId: string;
  serviceId: string;
  providerId: string;
  contactId: string;
  startMs: number;
  endMs: number;
  status: AppointmentStatus;
  holdExpiresAtMs: number | null;
  createdAtMs: number;
  remindedAtMs: number | null;
  source: 'chat' | 'public' | 'waitlist' | 'owner';
  cancelReason?: string;
}

export interface WaitlistEntry {
  id: string;
  brandId: string;
  serviceId: string;
  contactId: string;
  urgency: number;
  consent: true;
  createdAtMs: number;
  status: 'waiting' | 'offered' | 'fulfilled' | 'expired';
  offeredAppointmentId?: string;
}

interface PersistedShape {
  services: AgendaService[];
  rules: AvailabilityRule[];
  appointments: Appointment[];
  waitlist: WaitlistEntry[];
}

const ACTIVE: ReadonlySet<AppointmentStatus> = new Set(['held', 'confirmed']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasStringFields(value: unknown, fields: string[]): value is Record<string, unknown> {
  return isRecord(value) && fields.every((f) => typeof value[f] === 'string');
}

function parsePersisted(raw: string): PersistedShape {
  const value: unknown = JSON.parse(raw);
  if (!isRecord(value)) return { services: [], rules: [], appointments: [], waitlist: [] };
  const list = <T extends Record<string, unknown>>(key: string, fields: string[]): T[] =>
    Array.isArray(value[key]) ? value[key].filter((item): item is T => hasStringFields(item, fields)) : [];
  return {
    services: list<AgendaService & Record<string, unknown>>('services', ['id', 'brandId', 'name']),
    rules: list<AvailabilityRule & Record<string, unknown>>('rules', ['id', 'brandId', 'providerId', 'timeZone']),
    appointments: list<Appointment & Record<string, unknown>>('appointments', ['id', 'brandId', 'serviceId', 'contactId', 'status']),
    waitlist: list<WaitlistEntry & Record<string, unknown>>('waitlist', ['id', 'brandId', 'serviceId', 'contactId', 'status']),
  };
}

export class AgendaStore {
  private services = new Map<string, AgendaService>();
  private rules = new Map<string, AvailabilityRule>();
  private appointments = new Map<string, Appointment>();
  private waitlist = new Map<string, WaitlistEntry>();

  constructor(private readonly filePath?: string) {
    if (filePath) this.load();
  }

  private key(brandId: string, id: string): string {
    return `${brandId}:${id}`;
  }

  private load(): void {
    try {
      const raw = readFileSync(this.filePath ?? '', 'utf8');
      const parsed = parsePersisted(raw);
      for (const s of parsed.services ?? []) this.services.set(this.key(s.brandId, s.id), s);
      for (const r of parsed.rules ?? []) this.rules.set(this.key(r.brandId, r.id), r);
      for (const a of parsed.appointments ?? []) this.appointments.set(a.id, a);
      for (const w of parsed.waitlist ?? []) this.waitlist.set(w.id, w);
    } catch (error) {
      const code = error instanceof Error && 'code' in error ? String(error.code) : '';
      if (code !== 'ENOENT') throw error;
    }
  }

  private persist(): void {
    if (!this.filePath) return;
    const shape: PersistedShape = {
      services: [...this.services.values()],
      rules: [...this.rules.values()],
      appointments: [...this.appointments.values()],
      waitlist: [...this.waitlist.values()],
    };
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(shape), { mode: 0o600 });
    renameSync(tmp, this.filePath);
  }

  upsertService(service: AgendaService): AgendaService {
    this.services.set(this.key(service.brandId, service.id), service);
    this.persist();
    return service;
  }

  getService(brandId: string, serviceId: string): AgendaService | undefined {
    return this.services.get(this.key(brandId, serviceId));
  }

  listServices(brandId: string): AgendaService[] {
    return [...this.services.values()].filter((s) => s.brandId === brandId);
  }

  upsertRule(rule: AvailabilityRule): AvailabilityRule {
    this.rules.set(this.key(rule.brandId, rule.id), rule);
    this.persist();
    return rule;
  }

  listRules(brandId: string, providerIds?: string[]): AvailabilityRule[] {
    return [...this.rules.values()].filter(
      (r) => r.brandId === brandId && (!providerIds || providerIds.includes(r.providerId)),
    );
  }

  /** Active busy intervals for a provider — the unique-slot guard input. */
  busyFor(providerId: string, excludeAppointmentId?: string): Array<{ startMs: number; endMs: number }> {
    return [...this.appointments.values()]
      .filter((a) => a.providerId === providerId && ACTIVE.has(a.status) && a.id !== excludeAppointmentId)
      .map((a) => ({ startMs: a.startMs, endMs: a.endMs }));
  }

  slotConflict(providerId: string, startMs: number, endMs: number, excludeAppointmentId?: string): boolean {
    return this.busyFor(providerId, excludeAppointmentId).some((b) => startMs < b.endMs && b.startMs < endMs);
  }

  createAppointment(appointment: Appointment): Appointment | null {
    if (this.slotConflict(appointment.providerId, appointment.startMs, appointment.endMs)) return null;
    this.appointments.set(appointment.id, appointment);
    this.persist();
    return appointment;
  }

  getAppointment(id: string): Appointment | undefined {
    return this.appointments.get(id);
  }

  updateAppointment(id: string, patch: Partial<Appointment>): Appointment | undefined {
    const current = this.appointments.get(id);
    if (!current) return undefined;
    const next = { ...current, ...patch, id: current.id };
    this.appointments.set(id, next);
    this.persist();
    return next;
  }

  listAppointments(brandId: string, range?: { fromMs: number; toMs: number }): Appointment[] {
    return [...this.appointments.values()]
      .filter((a) => a.brandId === brandId && (!range || (a.startMs < range.toMs && range.fromMs < a.endMs)))
      .toSorted((a, b) => a.startMs - b.startMs);
  }

  addWaitlist(entry: WaitlistEntry): WaitlistEntry {
    this.waitlist.set(entry.id, entry);
    this.persist();
    return entry;
  }

  updateWaitlist(id: string, patch: Partial<WaitlistEntry>): WaitlistEntry | undefined {
    const current = this.waitlist.get(id);
    if (!current) return undefined;
    const next = { ...current, ...patch, id: current.id };
    this.waitlist.set(id, next);
    this.persist();
    return next;
  }

  /** Waiting entries for a service, urgency first, then arrival order. */
  waitingFor(brandId: string, serviceId: string): WaitlistEntry[] {
    return [...this.waitlist.values()]
      .filter((w) => w.brandId === brandId && w.serviceId === serviceId && w.status === 'waiting')
      .toSorted((a, b) => b.urgency - a.urgency || a.createdAtMs - b.createdAtMs);
  }

  listBrands(): string[] {
    const brands = new Set<string>();
    for (const s of this.services.values()) brands.add(s.brandId);
    for (const a of this.appointments.values()) brands.add(a.brandId);
    return [...brands];
  }

  listWaitlist(brandId: string): WaitlistEntry[] {
    return [...this.waitlist.values()]
      .filter((w) => w.brandId === brandId)
      .toSorted((a, b) => b.urgency - a.urgency || a.createdAtMs - b.createdAtMs);
  }
}
