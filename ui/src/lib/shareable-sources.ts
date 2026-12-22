import type { BusinessLocationSource, ShareableContactCardSource } from '../api/types';

/** #622: client-side mirrors of the server bounds, so the form fails fast. */
export const SHAREABLE_UI_LIMITS = {
  maxLocations: 10,
  maxCards: 10,
  labelMax: 80,
} as const;

const SOURCE_ID = /^[a-z0-9][a-z0-9_-]*$/;

/** Derives a stable source id from a label; falls back to a counter slug. */
export function shareSourceId(label: string, existing: readonly string[]): string {
  const base = label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'source';
  let candidate = base;
  let counter = 2;
  while (existing.includes(candidate) || !SOURCE_ID.test(candidate)) {
    candidate = `${base}-${counter}`;
    counter += 1;
  }
  return candidate;
}

export interface LocationFormInput {
  label: string;
  latitude: string;
  longitude: string;
  name: string;
  address: string;
}

export type LocationFormResult =
  | { ok: true; source: BusinessLocationSource }
  | { ok: false; error: 'label' | 'latitude' | 'longitude' };

export function buildLocationSource(input: LocationFormInput, existingIds: readonly string[]): LocationFormResult {
  const label = input.label.trim();
  if (!label || Array.from(label).length > SHAREABLE_UI_LIMITS.labelMax) return { ok: false, error: 'label' };
  const latitude = Number(input.latitude);
  if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90) return { ok: false, error: 'latitude' };
  const longitude = Number(input.longitude);
  if (!Number.isFinite(longitude) || longitude < -180 || longitude > 180) return { ok: false, error: 'longitude' };
  return {
    ok: true,
    source: {
      id: shareSourceId(label, existingIds),
      label,
      enabled: true,
      location: {
        latitude,
        longitude,
        ...(input.name.trim() ? { name: input.name.trim() } : {}),
        ...(input.address.trim() ? { address: input.address.trim() } : {}),
      },
    },
  };
}

export interface CardFormInput {
  label: string;
  displayName: string;
  phone: string;
  organization: string;
  email: string;
}

export type CardFormResult =
  | { ok: true; source: ShareableContactCardSource }
  | { ok: false; error: 'label' | 'displayName' | 'phone' };

export function buildCardSource(input: CardFormInput, existingIds: readonly string[]): CardFormResult {
  const label = input.label.trim();
  if (!label || Array.from(label).length > SHAREABLE_UI_LIMITS.labelMax) return { ok: false, error: 'label' };
  const displayName = input.displayName.trim();
  if (!displayName) return { ok: false, error: 'displayName' };
  const digits = input.phone.replace(/[^\d]/g, '');
  if (digits.length < 7 || digits.length > 15) return { ok: false, error: 'phone' };
  return {
    ok: true,
    source: {
      id: shareSourceId(label, existingIds),
      label,
      enabled: true,
      card: {
        displayName,
        phones: [{ phone: `+${digits}`, waId: digits }],
        ...(input.organization.trim() ? { organization: input.organization.trim() } : {}),
        ...(input.email.trim() ? { emails: [input.email.trim()] } : {}),
      },
    },
  };
}

export function mapsLink(latitude: number, longitude: number): string {
  return `https://www.google.com/maps?q=${latitude},${longitude}`;
}
