/**
 * #498: one validated location / contact-card payload shape shared by both
 * transports, the send ledger, API/MCP surfaces, automations and the UI.
 * Validation enforces coordinate bounds and vCard field bounds at the trust
 * boundary and returns field-level errors every surface can show verbatim.
 * Contact cards carry only owner-selected fields; phone numbers normalize
 * through the canonical phone machinery (#414) before they are stored.
 */
import { canonicalizePhoneDigits } from '../crm/phone';

export interface LocationPayload {
  latitude: number;
  longitude: number;
  name?: string;
  address?: string;
}

export type ContactPhoneType = 'CELL' | 'WORK' | 'HOME' | 'MAIN' | 'OTHER';

export interface ContactPhone {
  /** E.164 display form, e.g. +201001234567. */
  phone: string;
  /** WhatsApp id digits for the same number (vCard waid / Meta wa_id). */
  waId: string;
  type?: ContactPhoneType;
}

export interface ContactAddress {
  street?: string;
  city?: string;
  region?: string;
  postalCode?: string;
  country?: string;
}

export interface ContactCardPayload {
  displayName: string;
  firstName?: string;
  lastName?: string;
  organization?: string;
  title?: string;
  phones: ContactPhone[];
  emails?: string[];
  url?: string;
  address?: ContactAddress;
}

export interface LocationContactValidationError {
  field: string;
  message: string;
}

export type LocationValidationResult =
  | { ok: true; value: LocationPayload }
  | { ok: false; errors: LocationContactValidationError[] };

export type ContactCardValidationResult =
  | { ok: true; value: ContactCardPayload }
  | { ok: false; errors: LocationContactValidationError[] };

/** Bounds enforced before any network call; Meta and Baileys both accept these. */
export const LOCATION_LIMITS = {
  nameMax: 100,
  addressMax: 300,
} as const;

export const CONTACT_LIMITS = {
  displayNameMax: 100,
  namePartMax: 60,
  organizationMax: 100,
  titleMax: 100,
  maxPhones: 5,
  maxEmails: 3,
  emailMax: 254,
  urlMax: 512,
  addressFieldMax: 100,
  /** E.164 digit bounds for a normalized phone number. */
  phoneDigitsMin: 7,
  phoneDigitsMax: 15,
} as const;

const PHONE_TYPES: readonly ContactPhoneType[] = ['CELL', 'WORK', 'HOME', 'MAIN', 'OTHER'];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Meta counts characters, not UTF-16 units; Arabic text and emoji must not overcount. */
const charCount = (value: string): number => Array.from(value).length;

const hasControlCharacter = (value: string): boolean => {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
};

class Validator {
  readonly errors: LocationContactValidationError[] = [];

  fail(field: string, message: string): void {
    this.errors.push({ field, message });
  }

  unknownKeys(record: Record<string, unknown>, allowed: readonly string[], prefix: string): void {
    for (const key of Object.keys(record)) {
      if (!allowed.includes(key)) this.fail(prefix ? `${prefix}.${key}` : key, 'unknown field');
    }
  }

  text(value: unknown, field: string, max: number, required: boolean): string | undefined {
    if (value === undefined) {
      if (required) this.fail(field, 'is required');
      return undefined;
    }
    if (typeof value !== 'string' || !value.trim()) {
      this.fail(field, required ? 'must be a non-empty string' : 'must be a non-empty string when present');
      return undefined;
    }
    const trimmed = value.trim();
    if (charCount(trimmed) > max) {
      this.fail(field, `must be at most ${max} characters`);
      return undefined;
    }
    if (hasControlCharacter(trimmed)) {
      this.fail(field, 'must not contain control characters');
      return undefined;
    }
    return trimmed;
  }
}

export function validateLocationPayload(input: unknown): LocationValidationResult {
  const v = new Validator();
  if (!isRecord(input)) {
    return { ok: false, errors: [{ field: 'location', message: 'must be an object with latitude and longitude' }] };
  }
  v.unknownKeys(input, ['latitude', 'longitude', 'name', 'address'], '');
  const latitude = input.latitude;
  const longitude = input.longitude;
  if (typeof latitude !== 'number' || !Number.isFinite(latitude) || latitude < -90 || latitude > 90) {
    v.fail('latitude', 'must be a finite number between -90 and 90');
  }
  if (typeof longitude !== 'number' || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
    v.fail('longitude', 'must be a finite number between -180 and 180');
  }
  const name = v.text(input.name, 'name', LOCATION_LIMITS.nameMax, false);
  const address = v.text(input.address, 'address', LOCATION_LIMITS.addressMax, false);
  if (v.errors.length > 0 || typeof latitude !== 'number' || typeof longitude !== 'number') {
    return { ok: false, errors: v.errors };
  }
  return {
    ok: true,
    value: {
      latitude,
      longitude,
      ...(name ? { name } : {}),
      ...(address ? { address } : {}),
    },
  };
}

/** Linear email shape check: one @, bounded parts, no spaces or controls. */
function isValidEmail(value: string): boolean {
  if (value.length > CONTACT_LIMITS.emailMax || hasControlCharacter(value)) return false;
  const at = value.indexOf('@');
  if (at < 1 || at > 64 || at !== value.lastIndexOf('@')) return false;
  const domain = value.slice(at + 1);
  if (domain.length < 3 || domain.startsWith('.') || domain.endsWith('.') || domain.includes('..')) return false;
  for (const char of value) {
    if (char === ' ' || char === '<' || char === '>' || char === '"' || char === "'") return false;
  }
  return domain.includes('.');
}

function validatePhone(v: Validator, entry: unknown, index: number): ContactPhone | undefined {
  const prefix = `phones[${index}]`;
  if (!isRecord(entry)) {
    v.fail(prefix, 'must be an object with a phone number');
    return undefined;
  }
  v.unknownKeys(entry, ['phone', 'type', 'waId'], prefix);
  if (typeof entry.phone !== 'string' || !entry.phone.trim()) {
    v.fail(`${prefix}.phone`, 'is required');
    return undefined;
  }
  const digits = canonicalizePhoneDigits(entry.phone);
  if (!digits || digits.length < CONTACT_LIMITS.phoneDigitsMin || digits.length > CONTACT_LIMITS.phoneDigitsMax) {
    v.fail(`${prefix}.phone`, 'must be a valid phone number');
    return undefined;
  }
  let type: ContactPhoneType | undefined;
  if (entry.type !== undefined) {
    type = PHONE_TYPES.find((candidate) => candidate === entry.type);
    if (!type) {
      v.fail(`${prefix}.type`, `must be one of ${PHONE_TYPES.join(', ')}`);
      return undefined;
    }
  }
  if (entry.waId !== undefined && entry.waId !== digits) {
    v.fail(`${prefix}.waId`, 'must match the normalized phone number');
    return undefined;
  }
  return { phone: `+${digits}`, waId: digits, ...(type ? { type } : {}) };
}

function validateAddress(v: Validator, input: Record<string, unknown>): ContactAddress | undefined {
  v.unknownKeys(input, ['street', 'city', 'region', 'postalCode', 'country'], 'address');
  const address: ContactAddress = {};
  for (const key of ['street', 'city', 'region', 'postalCode', 'country'] as const) {
    const value = v.text(input[key], `address.${key}`, CONTACT_LIMITS.addressFieldMax, false);
    if (value) address[key] = value;
  }
  return Object.keys(address).length > 0 ? address : undefined;
}

export function validateContactCardPayload(input: unknown): ContactCardValidationResult {
  const v = new Validator();
  if (!isRecord(input)) {
    return { ok: false, errors: [{ field: 'contact', message: 'must be an object with displayName and phones' }] };
  }
  v.unknownKeys(input, ['displayName', 'firstName', 'lastName', 'organization', 'title', 'phones', 'emails', 'url', 'address'], '');
  const displayName = v.text(input.displayName, 'displayName', CONTACT_LIMITS.displayNameMax, true);
  const firstName = v.text(input.firstName, 'firstName', CONTACT_LIMITS.namePartMax, false);
  const lastName = v.text(input.lastName, 'lastName', CONTACT_LIMITS.namePartMax, false);
  const organization = v.text(input.organization, 'organization', CONTACT_LIMITS.organizationMax, false);
  const title = v.text(input.title, 'title', CONTACT_LIMITS.titleMax, false);

  const phones: ContactPhone[] = [];
  if (!Array.isArray(input.phones) || input.phones.length < 1 || input.phones.length > CONTACT_LIMITS.maxPhones) {
    v.fail('phones', `must contain 1 to ${CONTACT_LIMITS.maxPhones} phone numbers`);
  } else {
    input.phones.forEach((entry, index) => {
      const phone = validatePhone(v, entry, index);
      if (phone) phones.push(phone);
    });
  }

  let emails: string[] | undefined;
  if (input.emails !== undefined) {
    if (!Array.isArray(input.emails) || input.emails.length < 1 || input.emails.length > CONTACT_LIMITS.maxEmails) {
      v.fail('emails', `must contain 1 to ${CONTACT_LIMITS.maxEmails} email addresses`);
    } else {
      emails = [];
      input.emails.forEach((entry, index) => {
        if (typeof entry !== 'string' || !isValidEmail(entry.trim())) {
          v.fail(`emails[${index}]`, 'must be a valid email address');
        } else {
          emails?.push(entry.trim());
        }
      });
    }
  }

  let url: string | undefined;
  if (input.url !== undefined) {
    const candidate = v.text(input.url, 'url', CONTACT_LIMITS.urlMax, false);
    if (candidate) {
      let parsed: URL | undefined;
      try { parsed = new URL(candidate); } catch { parsed = undefined; }
      if (!parsed || parsed.protocol !== 'https:' || parsed.username || parsed.password) {
        v.fail('url', 'must be an https URL without credentials');
      } else {
        url = candidate;
      }
    }
  }

  let address: ContactAddress | undefined;
  if (input.address !== undefined) {
    if (!isRecord(input.address)) v.fail('address', 'must be an object');
    else address = validateAddress(v, input.address);
  }

  if (v.errors.length > 0 || displayName === undefined || phones.length === 0) {
    return { ok: false, errors: v.errors };
  }
  return {
    ok: true,
    value: {
      displayName,
      ...(firstName ? { firstName } : {}),
      ...(lastName ? { lastName } : {}),
      ...(organization ? { organization } : {}),
      ...(title ? { title } : {}),
      phones,
      ...(emails ? { emails } : {}),
      ...(url ? { url } : {}),
      ...(address ? { address } : {}),
    },
  };
}

/**
 * vCard 3.0 text escaping in one linear scan (FL-086): backslash, comma and
 * semicolon are escaped, CR/LF become \n so an untrusted name can never break
 * out into a new vCard field. Input length is already bounded by validation.
 */
function escapeVCardText(value: string): string {
  let out = '';
  for (const char of value) {
    if (char === '\\') out += '\\\\';
    else if (char === ',') out += '\\,';
    else if (char === ';') out += '\\;';
    else if (char === '\r') continue;
    else if (char === '\n') out += '\\n';
    else out += char;
  }
  return out;
}

const VCARD_LINE_MAX_OCTETS = 75;

/** Fold one logical line to <=75-octet physical lines without splitting a code point. */
function foldVCardLine(line: string): string {
  let out = '';
  let lineOctets = 0;
  for (const char of line) {
    const octets = new TextEncoder().encode(char).length;
    if (lineOctets + octets > VCARD_LINE_MAX_OCTETS) {
      out += '\r\n ';
      lineOctets = 1;
    }
    out += char;
    lineOctets += octets;
  }
  return out;
}

/** Build the vCard 3.0 card Baileys sends; only owner-selected fields appear. */
export function buildVCard(payload: ContactCardPayload): string {
  const lines = ['BEGIN:VCARD', 'VERSION:3.0'];
  lines.push(`FN:${escapeVCardText(payload.displayName)}`);
  if (payload.firstName || payload.lastName) {
    lines.push(`N:${escapeVCardText(payload.lastName ?? '')};${escapeVCardText(payload.firstName ?? '')};;;`);
  }
  if (payload.organization) lines.push(`ORG:${escapeVCardText(payload.organization)}`);
  if (payload.title) lines.push(`TITLE:${escapeVCardText(payload.title)}`);
  for (const phone of payload.phones) {
    const type = phone.type ? `;TYPE=${phone.type}` : '';
    lines.push(`TEL${type};waid=${phone.waId}:${phone.phone}`);
  }
  for (const email of payload.emails ?? []) lines.push(`EMAIL:${escapeVCardText(email)}`);
  if (payload.url) lines.push(`URL:${escapeVCardText(payload.url)}`);
  if (payload.address) {
    const a = payload.address;
    const parts = ['', '', a.street ?? '', a.city ?? '', a.region ?? '', a.postalCode ?? '', a.country ?? ''];
    lines.push(`ADR:${parts.map(escapeVCardText).join(';')}`);
  }
  lines.push('END:VCARD');
  return lines.map(foldVCardLine).join('\r\n');
}

export interface MetaLocationMessage {
  messaging_product: 'whatsapp';
  to: string;
  type: 'location';
  location: { latitude: number; longitude: number; name?: string; address?: string };
  context?: { message_id: string };
}

export function buildMetaLocationMessage(to: string, payload: LocationPayload, replyToMessageId?: string): MetaLocationMessage {
  return {
    messaging_product: 'whatsapp',
    to,
    type: 'location',
    location: {
      latitude: payload.latitude,
      longitude: payload.longitude,
      ...(payload.name ? { name: payload.name } : {}),
      ...(payload.address ? { address: payload.address } : {}),
    },
    ...(replyToMessageId ? { context: { message_id: replyToMessageId } } : {}),
  };
}

export interface MetaContactsMessage {
  messaging_product: 'whatsapp';
  to: string;
  type: 'contacts';
  contacts: Array<{
    name: { formatted_name: string; first_name?: string; last_name?: string };
    org?: { company?: string; title?: string };
    phones: Array<{ phone: string; type?: ContactPhoneType; wa_id: string }>;
    emails?: Array<{ email: string }>;
    urls?: Array<{ url: string }>;
    addresses?: Array<{ street?: string; city?: string; state?: string; zip?: string; country?: string }>;
  }>;
  context?: { message_id: string };
}

export function buildMetaContactsMessage(to: string, payload: ContactCardPayload, replyToMessageId?: string): MetaContactsMessage {
  return {
    messaging_product: 'whatsapp',
    to,
    type: 'contacts',
    contacts: [{
      name: {
        formatted_name: payload.displayName,
        ...(payload.firstName ? { first_name: payload.firstName } : {}),
        ...(payload.lastName ? { last_name: payload.lastName } : {}),
      },
      ...(payload.organization || payload.title
        ? { org: { ...(payload.organization ? { company: payload.organization } : {}), ...(payload.title ? { title: payload.title } : {}) } }
        : {}),
      phones: payload.phones.map((phone) => ({
        phone: phone.phone,
        ...(phone.type ? { type: phone.type } : {}),
        wa_id: phone.waId,
      })),
      ...(payload.emails ? { emails: payload.emails.map((email) => ({ email })) } : {}),
      ...(payload.url ? { urls: [{ url: payload.url }] } : {}),
      ...(payload.address
        ? {
            addresses: [{
              ...(payload.address.street ? { street: payload.address.street } : {}),
              ...(payload.address.city ? { city: payload.address.city } : {}),
              ...(payload.address.region ? { state: payload.address.region } : {}),
              ...(payload.address.postalCode ? { zip: payload.address.postalCode } : {}),
              ...(payload.address.country ? { country: payload.address.country } : {}),
            }],
          }
        : {}),
    }],
    ...(replyToMessageId ? { context: { message_id: replyToMessageId } } : {}),
  };
}

export interface BaileysLocationContent {
  location: { degreesLatitude: number; degreesLongitude: number; name?: string; address?: string };
}

export function buildBaileysLocationContent(payload: LocationPayload): BaileysLocationContent {
  return {
    location: {
      degreesLatitude: payload.latitude,
      degreesLongitude: payload.longitude,
      ...(payload.name ? { name: payload.name } : {}),
      ...(payload.address ? { address: payload.address } : {}),
    },
  };
}

export interface BaileysContactsContent {
  contacts: { displayName: string; contacts: Array<{ displayName: string; vcard: string }> };
}

export function buildBaileysContactsContent(payload: ContactCardPayload): BaileysContactsContent {
  return {
    contacts: {
      displayName: payload.displayName,
      contacts: [{ displayName: payload.displayName, vcard: buildVCard(payload) }],
    },
  };
}

/** Deterministic intent text / chat-history summary for a location send. */
export function renderLocationSummary(payload: LocationPayload): string {
  const label = [payload.name, payload.address].filter(Boolean).join(' — ');
  const coords = `(${payload.latitude}, ${payload.longitude})`;
  return label ? `[Location: ${label} ${coords}]` : `[Location: ${coords}]`;
}

/** Deterministic intent text / chat-history summary for a contact-card send. */
export function renderContactSummary(payload: ContactCardPayload): string {
  const first = payload.phones[0];
  return first ? `[Contact: ${payload.displayName} · ${first.phone}]` : `[Contact: ${payload.displayName}]`;
}

// --- Live location (#504 remainder) ----------------------------------------

/**
 * One Baileys live-location update as parsed at the transport boundary.
 * `sequenceNumber` orders updates inside one share; `final` marks the
 * settlement update WhatsApp sends when sharing stops (or the
 * `finalLiveLocation` a history sync carries). Coordinates validate
 * through the same bounds as static pins.
 */
export interface LiveLocationUpdate {
  latitude: number;
  longitude: number;
  caption?: string;
  accuracyInMeters?: number;
  speedInMps?: number;
  sequenceNumber: number;
  /** Seconds since the share started, as reported by the sender. */
  timeOffsetSeconds?: number;
  /** Total sharing window the sender picked, when the transport reports it. */
  durationSeconds?: number;
  final?: boolean;
}

/**
 * The persisted live-share state beside the anchor message: the latest
 * accepted update plus the session clock the cockpit renders staleness
 * from. `endedAt` settles the share; absent means still sharing (the
 * UI additionally treats a share past `startedAt + durationSeconds`
 * as ended, so a lost final update never renders as live forever).
 */
export interface LiveLocationPayload {
  latitude: number;
  longitude: number;
  caption?: string;
  accuracyInMeters?: number;
  speedInMps?: number;
  sequenceNumber: number;
  timeOffsetSeconds?: number;
  durationSeconds?: number;
  startedAt: number;
  updatedAt: number;
  endedAt?: number;
}

export const LIVE_LOCATION_LIMITS = {
  captionMax: 300,
  accuracyMaxMeters: 1_000_000,
  speedMaxMps: 1_000,
  /** A week of seconds: far past WhatsApp's 8h share cap, still bounded. */
  offsetMaxSeconds: 604_800,
  durationMaxSeconds: 86_400,
} as const;

export type LiveLocationUpdateValidationResult =
  | { ok: true; value: LiveLocationUpdate }
  | { ok: false; errors: LocationContactValidationError[] };

export type LiveLocationValidationResult =
  | { ok: true; value: LiveLocationPayload }
  | { ok: false; errors: LocationContactValidationError[] };

function liveFields(v: Validator, input: Record<string, unknown>): Omit<LiveLocationUpdate, 'final'> | undefined {
  const latitude = input.latitude;
  const longitude = input.longitude;
  if (typeof latitude !== 'number' || !Number.isFinite(latitude) || latitude < -90 || latitude > 90) {
    v.fail('latitude', 'must be a finite number between -90 and 90');
  }
  if (typeof longitude !== 'number' || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
    v.fail('longitude', 'must be a finite number between -180 and 180');
  }
  const sequenceNumber = input.sequenceNumber;
  if (typeof sequenceNumber !== 'number' || !Number.isSafeInteger(sequenceNumber) || sequenceNumber < 0) {
    v.fail('sequenceNumber', 'must be a non-negative safe integer');
  }
  const caption = v.text(input.caption, 'caption', LIVE_LOCATION_LIMITS.captionMax, false);
  let accuracyInMeters: number | undefined;
  if (input.accuracyInMeters !== undefined) {
    if (typeof input.accuracyInMeters !== 'number' || !Number.isFinite(input.accuracyInMeters)
      || input.accuracyInMeters < 0 || input.accuracyInMeters > LIVE_LOCATION_LIMITS.accuracyMaxMeters) {
      v.fail('accuracyInMeters', `must be a finite number between 0 and ${LIVE_LOCATION_LIMITS.accuracyMaxMeters}`);
    } else accuracyInMeters = input.accuracyInMeters;
  }
  let speedInMps: number | undefined;
  if (input.speedInMps !== undefined) {
    if (typeof input.speedInMps !== 'number' || !Number.isFinite(input.speedInMps)
      || input.speedInMps < 0 || input.speedInMps > LIVE_LOCATION_LIMITS.speedMaxMps) {
      v.fail('speedInMps', `must be a finite number between 0 and ${LIVE_LOCATION_LIMITS.speedMaxMps}`);
    } else speedInMps = input.speedInMps;
  }
  let timeOffsetSeconds: number | undefined;
  if (input.timeOffsetSeconds !== undefined) {
    if (typeof input.timeOffsetSeconds !== 'number' || !Number.isSafeInteger(input.timeOffsetSeconds)
      || input.timeOffsetSeconds < 0 || input.timeOffsetSeconds > LIVE_LOCATION_LIMITS.offsetMaxSeconds) {
      v.fail('timeOffsetSeconds', `must be an integer between 0 and ${LIVE_LOCATION_LIMITS.offsetMaxSeconds}`);
    } else timeOffsetSeconds = input.timeOffsetSeconds;
  }
  let durationSeconds: number | undefined;
  if (input.durationSeconds !== undefined) {
    if (typeof input.durationSeconds !== 'number' || !Number.isSafeInteger(input.durationSeconds)
      || input.durationSeconds < 1 || input.durationSeconds > LIVE_LOCATION_LIMITS.durationMaxSeconds) {
      v.fail('durationSeconds', `must be an integer between 1 and ${LIVE_LOCATION_LIMITS.durationMaxSeconds}`);
    } else durationSeconds = input.durationSeconds;
  }
  if (v.errors.length > 0 || typeof latitude !== 'number' || typeof longitude !== 'number' || typeof sequenceNumber !== 'number') {
    return undefined;
  }
  return {
    latitude, longitude, sequenceNumber,
    ...(caption ? { caption } : {}),
    ...(accuracyInMeters !== undefined ? { accuracyInMeters } : {}),
    ...(speedInMps !== undefined ? { speedInMps } : {}),
    ...(timeOffsetSeconds !== undefined ? { timeOffsetSeconds } : {}),
    ...(durationSeconds !== undefined ? { durationSeconds } : {}),
  };
}

export function validateLiveLocationUpdate(input: unknown): LiveLocationUpdateValidationResult {
  const v = new Validator();
  if (!isRecord(input)) {
    return { ok: false, errors: [{ field: 'liveLocation', message: 'must be an object with latitude, longitude and sequenceNumber' }] };
  }
  v.unknownKeys(input, ['latitude', 'longitude', 'caption', 'accuracyInMeters', 'speedInMps', 'sequenceNumber', 'timeOffsetSeconds', 'durationSeconds', 'final'], '');
  const fields = liveFields(v, input);
  if (input.final !== undefined && typeof input.final !== 'boolean') {
    v.fail('final', 'must be a boolean when present');
  }
  if (!fields || v.errors.length > 0) return { ok: false, errors: v.errors };
  return { ok: true, value: { ...fields, ...(input.final === true ? { final: true } : {}) } };
}

export function validateLiveLocationPayload(input: unknown): LiveLocationValidationResult {
  const v = new Validator();
  if (!isRecord(input)) {
    return { ok: false, errors: [{ field: 'liveLocation', message: 'must be an object with latitude, longitude and sequenceNumber' }] };
  }
  v.unknownKeys(input, ['latitude', 'longitude', 'caption', 'accuracyInMeters', 'speedInMps', 'sequenceNumber', 'timeOffsetSeconds', 'durationSeconds', 'startedAt', 'updatedAt', 'endedAt'], '');
  const fields = liveFields(v, input);
  const epoch = (value: unknown, field: string, required: boolean): number | undefined => {
    if (value === undefined) {
      if (required) v.fail(field, 'is required');
      return undefined;
    }
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
      v.fail(field, 'must be a positive epoch-millisecond integer');
      return undefined;
    }
    return value;
  };
  const startedAt = epoch(input.startedAt, 'startedAt', true);
  const updatedAt = epoch(input.updatedAt, 'updatedAt', true);
  const endedAt = epoch(input.endedAt, 'endedAt', false);
  if (startedAt !== undefined && updatedAt !== undefined && updatedAt < startedAt) {
    v.fail('updatedAt', 'must not precede startedAt');
  }
  if (endedAt !== undefined && updatedAt !== undefined && endedAt < updatedAt) {
    v.fail('endedAt', 'must not precede updatedAt');
  }
  if (!fields || startedAt === undefined || updatedAt === undefined || v.errors.length > 0) {
    return { ok: false, errors: v.errors };
  }
  return { ok: true, value: { ...fields, startedAt, updatedAt, ...(endedAt !== undefined ? { endedAt } : {}) } };
}

/**
 * Chat-history summary for a live share. Coordinates stay out of the
 * text: the pin moves, so the payload beside the message is the only
 * position truth; the caption is the sender's own words.
 */
export function renderLiveLocationSummary(update: Pick<LiveLocationUpdate, 'caption'>): string {
  return update.caption ? `[Live location: ${update.caption}]` : '[Live location shared]';
}

/** Great-circle distance in metres; the mirror's moved-enough test. */
export function haversineMeters(
  a: { latitude: number; longitude: number },
  b: { latitude: number; longitude: number },
): number {
  const rad = Math.PI / 180;
  const dLat = (b.latitude - a.latitude) * rad;
  const dLng = (b.longitude - a.longitude) * rad;
  const s = Math.sin(dLat / 2) ** 2
    + Math.cos(a.latitude * rad) * Math.cos(b.latitude * rad) * Math.sin(dLng / 2) ** 2;
  return 6_371_000 * 2 * Math.asin(Math.min(1, Math.sqrt(s)));
}

// --- Owner live-location send (#504 remainder) ------------------------------

/**
 * Baileys has no typed live-location send content, so the owner share
 * rides the raw proto message through `relayMessage`. The field names
 * mirror what `parseBaileysShareable` reads back inbound, so our own
 * echoes parse through the same validator that guards customer shares.
 */
export interface BaileysLiveLocationMessage {
  liveLocationMessage: {
    degreesLatitude: number;
    degreesLongitude: number;
    caption?: string;
    accuracyInMeters?: number;
    speedInMps?: number;
    sequenceNumber: number;
    timeOffset?: number;
  };
}

export function buildBaileysLiveLocationMessage(update: LiveLocationUpdate): BaileysLiveLocationMessage {
  return {
    liveLocationMessage: {
      degreesLatitude: update.latitude,
      degreesLongitude: update.longitude,
      ...(update.caption ? { caption: update.caption } : {}),
      ...(update.accuracyInMeters !== undefined ? { accuracyInMeters: update.accuracyInMeters } : {}),
      ...(update.speedInMps !== undefined ? { speedInMps: update.speedInMps } : {}),
      sequenceNumber: update.sequenceNumber,
      ...(update.timeOffsetSeconds !== undefined ? { timeOffset: update.timeOffsetSeconds } : {}),
    },
  };
}

/** Owner share bounds: WhatsApp offers 15 min / 1 h / 8 h; the window stays inside that envelope. */
export const LIVE_SHARE_LIMITS = {
  durationMinSeconds: 60,
  durationMaxSeconds: 28_800,
} as const;

/**
 * Wire-send bounds for owner shares, at parity with the inbound mirror:
 * an update reaches WhatsApp only after a minute with ≥25 m of movement,
 * or as a five-minute heartbeat. GPS ticks inside the bound coalesce
 * into session state (the settlement position stays current) without
 * spending a send.
 */
export const LIVE_SEND_MIN_INTERVAL_MS = 60_000;
export const LIVE_SEND_MIN_MOVE_M = 25;
export const LIVE_SEND_HEARTBEAT_MS = 300_000;
/** An owner share with no client update for this long settles as inactive. */
export const LIVE_SHARE_INACTIVITY_END_MS = 900_000;

export function liveSendDecision(input: {
  lastSentAt: number;
  lastSentLatitude: number;
  lastSentLongitude: number;
  now: number;
  latitude: number;
  longitude: number;
}): 'send' | 'coalesce' {
  const sinceSent = input.now - input.lastSentAt;
  if (sinceSent >= LIVE_SEND_HEARTBEAT_MS) return 'send';
  if (sinceSent < LIVE_SEND_MIN_INTERVAL_MS) return 'coalesce';
  const moved = haversineMeters(
    { latitude: input.lastSentLatitude, longitude: input.lastSentLongitude },
    { latitude: input.latitude, longitude: input.longitude },
  );
  return moved >= LIVE_SEND_MIN_MOVE_M ? 'send' : 'coalesce';
}

export interface LiveShareStartInput {
  latitude: number;
  longitude: number;
  caption?: string;
  accuracyInMeters?: number;
  speedInMps?: number;
  durationSeconds: number;
  clientSequence?: number;
}

export type LiveShareStartValidationResult =
  | { ok: true; value: LiveShareStartInput }
  | { ok: false; errors: LocationContactValidationError[] };

export interface LiveShareClientUpdate {
  latitude: number;
  longitude: number;
  accuracyInMeters?: number;
  speedInMps?: number;
  /** Monotonic per-client sequence: replays and out-of-order ticks drop as stale. */
  clientSequence: number;
}

export type LiveShareUpdateValidationResult =
  | { ok: true; value: LiveShareClientUpdate }
  | { ok: false; errors: LocationContactValidationError[] };

function liveShareCoords(v: Validator, input: Record<string, unknown>): { latitude: number; longitude: number } | undefined {
  const latitude = input.latitude;
  const longitude = input.longitude;
  if (typeof latitude !== 'number' || !Number.isFinite(latitude) || latitude < -90 || latitude > 90) {
    v.fail('latitude', 'must be a finite number between -90 and 90');
  }
  if (typeof longitude !== 'number' || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
    v.fail('longitude', 'must be a finite number between -180 and 180');
  }
  if (typeof latitude !== 'number' || typeof longitude !== 'number') return undefined;
  return { latitude, longitude };
}

function liveShareMetrics(v: Validator, input: Record<string, unknown>): { accuracyInMeters?: number; speedInMps?: number } {
  const metrics: { accuracyInMeters?: number; speedInMps?: number } = {};
  if (input.accuracyInMeters !== undefined) {
    if (typeof input.accuracyInMeters !== 'number' || !Number.isFinite(input.accuracyInMeters)
      || input.accuracyInMeters < 0 || input.accuracyInMeters > LIVE_LOCATION_LIMITS.accuracyMaxMeters) {
      v.fail('accuracyInMeters', `must be a finite number between 0 and ${LIVE_LOCATION_LIMITS.accuracyMaxMeters}`);
    } else metrics.accuracyInMeters = input.accuracyInMeters;
  }
  if (input.speedInMps !== undefined) {
    if (typeof input.speedInMps !== 'number' || !Number.isFinite(input.speedInMps)
      || input.speedInMps < 0 || input.speedInMps > LIVE_LOCATION_LIMITS.speedMaxMps) {
      v.fail('speedInMps', `must be a finite number between 0 and ${LIVE_LOCATION_LIMITS.speedMaxMps}`);
    } else metrics.speedInMps = input.speedInMps;
  }
  return metrics;
}

function clientSequenceOf(v: Validator, value: unknown, required: boolean): number | undefined {
  if (value === undefined) {
    if (required) v.fail('clientSequence', 'is required');
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    v.fail('clientSequence', 'must be a non-negative safe integer');
    return undefined;
  }
  return value;
}

export function validateLiveShareStart(input: unknown): LiveShareStartValidationResult {
  const v = new Validator();
  if (!isRecord(input)) {
    return { ok: false, errors: [{ field: 'liveShare', message: 'must be an object with latitude, longitude and durationSeconds' }] };
  }
  v.unknownKeys(input, ['latitude', 'longitude', 'caption', 'accuracyInMeters', 'speedInMps', 'durationSeconds', 'clientSequence'], '');
  const coords = liveShareCoords(v, input);
  const caption = v.text(input.caption, 'caption', LIVE_LOCATION_LIMITS.captionMax, false);
  const metrics = liveShareMetrics(v, input);
  const durationSeconds = input.durationSeconds;
  if (typeof durationSeconds !== 'number' || !Number.isSafeInteger(durationSeconds)
    || durationSeconds < LIVE_SHARE_LIMITS.durationMinSeconds || durationSeconds > LIVE_SHARE_LIMITS.durationMaxSeconds) {
    v.fail('durationSeconds', `must be an integer between ${LIVE_SHARE_LIMITS.durationMinSeconds} and ${LIVE_SHARE_LIMITS.durationMaxSeconds}`);
  }
  const clientSequence = clientSequenceOf(v, input.clientSequence, false);
  if (!coords || v.errors.length > 0 || typeof durationSeconds !== 'number') {
    return { ok: false, errors: v.errors };
  }
  return {
    ok: true,
    value: {
      ...coords, durationSeconds,
      ...(caption ? { caption } : {}),
      ...metrics,
      ...(clientSequence !== undefined ? { clientSequence } : {}),
    },
  };
}

export function validateLiveShareUpdate(input: unknown): LiveShareUpdateValidationResult {
  const v = new Validator();
  if (!isRecord(input)) {
    return { ok: false, errors: [{ field: 'liveShare', message: 'must be an object with latitude, longitude and clientSequence' }] };
  }
  v.unknownKeys(input, ['latitude', 'longitude', 'accuracyInMeters', 'speedInMps', 'clientSequence'], '');
  const coords = liveShareCoords(v, input);
  const metrics = liveShareMetrics(v, input);
  const clientSequence = clientSequenceOf(v, input.clientSequence, true);
  if (!coords || clientSequence === undefined || v.errors.length > 0) {
    return { ok: false, errors: v.errors };
  }
  return { ok: true, value: { ...coords, ...metrics, clientSequence } };
}
