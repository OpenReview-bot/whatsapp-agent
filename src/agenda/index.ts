import { join } from 'node:path';
import { AgendaStore } from './agenda-store';
import { BookingService, type BookingServiceDeps } from './booking-service';

export { AgendaStore } from './agenda-store';
export type { AgendaService, Appointment, AppointmentStatus, WaitlistEntry } from './agenda-store';
export { BookingService } from './booking-service';
export type { BookFailure, BookResult, TickAction } from './booking-service';
export { findFreeSlots } from './slot-engine';
export type { AvailabilityRule, FreeSlot, SlotSearchResult, SlotSearchStatus } from './slot-engine';
export { GoogleCalendarProvider, MicrosoftCalendarProvider, isSyncStale } from './calendar-sync';
export type { CalendarProvider } from './calendar-sync';
export { buildSlotOffer, detectBookingIntent, formatSlotLabel, parseSlotTap } from './slot-offers';

const shared = new Map<string, BookingService>();

/**
 * One BookingService per data directory, shared by the HTTP routes and the
 * MCP tools so a slot held in chat is the same slot the Agenda page shows.
 */
export function getSharedBookingService(
  dataDir: string | undefined,
  deps: Omit<BookingServiceDeps, 'store'> = {},
): BookingService {
  const key = dataDir ?? ':memory:';
  const existing = shared.get(key);
  if (existing) return existing;
  const store = new AgendaStore(dataDir ? join(dataDir, 'agenda.json') : undefined);
  const service = new BookingService({ store, ...deps });
  shared.set(key, service);
  return service;
}
