import { Validator, isRecord } from './payload-validator';
import type { LocationContactValidationError } from './location-contact-message';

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
