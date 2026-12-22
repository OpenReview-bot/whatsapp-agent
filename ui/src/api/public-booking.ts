import { ApiError } from './client';
import { record, type ResponseContract } from './response-contracts';

// #461: public booking client. No owner session: the slug (enabled pages
// only) and the signed manage token are the credentials. A 503
// temporarily_unavailable means calendar availability could not be
// verified — the page says so instead of offering unverifiable slots.

export interface PublicPageInfoDto {
  slug: string;
  title: string;
  description: string;
  durationMin: number;
  timeZone: string;
}

export interface PublicSlotDto {
  startMs: number;
  endMs: number;
}

export interface PublicSlotsDto {
  status: string;
  slots: PublicSlotDto[];
  timeZone: string | null;
}

export interface PublicBookingViewDto {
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

export interface PublicWaitlistViewDto {
  status: string;
  position: number;
  title: string;
  timeZone: string;
  name: string;
  contactMasked: string;
  earliestMs: number;
  latestMs: number;
  offer: { startMs: number; endMs: number; expiresAtMs: number } | null;
  waitlistPath: string;
}

const isRecordOf = (value: unknown): value is Record<string, unknown> => record(value);

async function publicJson<T>(path: string, matches: ResponseContract<T>, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (init?.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  const res = await fetch(path, { cache: 'no-store', ...init, headers });
  const body: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const msg = isRecordOf(body) && typeof body.error === 'string' ? body.error : `Booking request failed (${res.status})`;
    throw new ApiError(msg, res.status);
  }
  if (!matches(body)) throw new ApiError('Invalid booking JSON response', res.status);
  return body;
}

const post = (body: unknown): RequestInit => ({ method: 'POST', body: JSON.stringify(body) });
const bookingOf = (v: unknown): v is { booking: PublicBookingViewDto } =>
  isRecordOf(v) && isRecordOf(v.booking) && typeof v.booking.startMs === 'number';

export const publicBookingApi = {
  page: (slug: string) => publicJson<{ page: PublicPageInfoDto }>(
    `/api/public/booking/${encodeURIComponent(slug)}`,
    (v): v is { page: PublicPageInfoDto } => isRecordOf(v) && isRecordOf(v.page) && typeof v.page.title === 'string'),
  slots: (slug: string, fromMs: number, toMs: number) => publicJson<PublicSlotsDto>(
    `/api/public/booking/${encodeURIComponent(slug)}/slots?fromMs=${fromMs}&toMs=${toMs}`,
    (v): v is PublicSlotsDto => isRecordOf(v) && Array.isArray(v.slots)),
  hold: (slug: string, input: { startMs: number; name: string; phone?: string; email?: string; consent: boolean; website?: string }) =>
    publicJson<{ holdId: string; expiresAtMs: number; token: string }>(
      `/api/public/booking/${encodeURIComponent(slug)}/hold`,
      (v): v is { holdId: string; expiresAtMs: number; token: string } =>
        isRecordOf(v) && typeof v.token === 'string' && typeof v.expiresAtMs === 'number',
      post(input)),
  confirm: (token: string) => publicJson<{ booking: PublicBookingViewDto }>('/api/public/booking/confirm', bookingOf, post({ token })),
  view: (token: string) => publicJson<{ booking: PublicBookingViewDto }>(
    `/api/public/booking/manage/${encodeURIComponent(token)}`, bookingOf),
  manageSlots: (token: string, fromMs: number, toMs: number) => publicJson<PublicSlotsDto>(
    `/api/public/booking/manage/${encodeURIComponent(token)}/slots?fromMs=${fromMs}&toMs=${toMs}`,
    (v): v is PublicSlotsDto => isRecordOf(v) && Array.isArray(v.slots)),
  cancel: (token: string) => publicJson<{ booking: PublicBookingViewDto }>(
    `/api/public/booking/manage/${encodeURIComponent(token)}/cancel`, bookingOf, post({})),
  reschedule: (token: string, startMs: number) => publicJson<{ booking: PublicBookingViewDto; token: string }>(
    `/api/public/booking/manage/${encodeURIComponent(token)}/reschedule`,
    (v): v is { booking: PublicBookingViewDto; token: string } =>
      isRecordOf(v) && isRecordOf(v.booking) && typeof v.token === 'string',
    post({ startMs })),
  joinWaitlist: (slug: string, input: {
    name: string; phone: string; email?: string; consent: boolean; website?: string;
    earliestMs: number; latestMs: number; locale: 'ar' | 'en';
  }) => publicJson<{ token: string; waitlist: PublicWaitlistViewDto }>(
    `/api/public/booking/${encodeURIComponent(slug)}/waitlist`,
    (v): v is { token: string; waitlist: PublicWaitlistViewDto } =>
      isRecordOf(v) && typeof v.token === 'string' && isRecordOf(v.waitlist),
    post(input)),
  waitlistView: (token: string) => publicJson<{ waitlist: PublicWaitlistViewDto }>(
    `/api/public/booking/waitlist/${encodeURIComponent(token)}`,
    (v): v is { waitlist: PublicWaitlistViewDto } => isRecordOf(v) && isRecordOf(v.waitlist) && typeof v.waitlist.status === 'string'),
  claimWaitlist: (token: string) => publicJson<{ booking: PublicBookingViewDto; token: string }>(
    `/api/public/booking/waitlist/${encodeURIComponent(token)}/claim`,
    (v): v is { booking: PublicBookingViewDto; token: string } =>
      isRecordOf(v) && isRecordOf(v.booking) && typeof v.token === 'string',
    post({})),
  leaveWaitlist: (token: string) => publicJson<{ waitlist: PublicWaitlistViewDto }>(
    `/api/public/booking/waitlist/${encodeURIComponent(token)}/leave`,
    (v): v is { waitlist: PublicWaitlistViewDto } => isRecordOf(v) && isRecordOf(v.waitlist),
    post({})),
};
