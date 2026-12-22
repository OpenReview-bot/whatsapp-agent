import { isRecord } from '../domain/sqlite-values';

/**
 * Cross-provider person filter (#461 remainder).
 *
 * A bound external calendar often carries events for a whole team. With the
 * filter enabled for a binding (or overridden per schedule), an external
 * event blocks a provider's slots only when it verifiably involves one of
 * the configured persons — as organizer, or as a non-declined attendee.
 *
 * Fail-closed contract: the filter may only *remove* a busy interval when
 * the event's party data is complete and parseable and matches nobody.
 * Missing or malformed organizer/attendee data reads as 'unknown' and the
 * event still blocks, so filtering never widens availability on unverified
 * data. With the filter off (the default) every event blocks, exactly as
 * before this remainder.
 */

export interface PersonFilter {
  enabled: boolean;
  /** Canonical person ids (see normalizePersonId), deduplicated. */
  persons: string[];
}

export const PERSON_FILTER_OFF: PersonFilter = { enabled: false, persons: [] };

const MAX_PERSONS = 20;
const MAX_ID_LENGTH = 254;
// Linear scans only (FL-086): no backtracking regex over owner/provider text.
const EMAIL = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/u;

function digitsOf(value: string): string {
  let digits = '';
  for (const ch of value) {
    if (ch >= '0' && ch <= '9') digits += ch;
  }
  return digits;
}

/**
 * Canonical person id: an email lowercased, or `wa:<digits>` for a WhatsApp
 * JID / phone spelling. Returns null for anything unparseable — callers
 * treat null as unverifiable, never as "matches nobody".
 */
export function normalizePersonId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  let text = value.trim();
  if (text.length === 0 || text.length > MAX_ID_LENGTH + 32) return null;
  // Display-name form: "Dr Sara <dr@example.com>".
  const open = text.indexOf('<');
  const close = text.indexOf('>');
  if (open >= 0 || close >= 0) {
    if (open < 0 || close < open) return null;
    text = text.slice(open + 1, close).trim();
  }
  if (text.toLowerCase().startsWith('mailto:')) text = text.slice('mailto:'.length).trim();
  if (text.length === 0 || text.length > MAX_ID_LENGTH) return null;
  const lower = text.toLowerCase();
  if (lower.endsWith('@s.whatsapp.net') || lower.endsWith('@c.us')) {
    const digits = digitsOf(lower.slice(0, lower.indexOf('@')));
    return digits.length >= 7 && digits.length <= 15 ? `wa:${digits}` : null;
  }
  if (EMAIL.test(lower) && lower.indexOf('@') === lower.lastIndexOf('@')) return lower;
  // Bare phone spelling: digits with optional +, spaces, dashes, parens.
  if (/^\+?[\d\s()-]+$/u.test(text)) {
    const digits = digitsOf(text);
    return digits.length >= 7 && digits.length <= 15 ? `wa:${digits}` : null;
  }
  return null;
}

/**
 * Parse owner-supplied filter config. Absent reads as off. An enabled
 * filter with no valid person is refused (null): it would drop every
 * event and silently widen availability. Any invalid person entry refuses
 * the whole config rather than quietly matching fewer people.
 */
export function parsePersonFilter(value: unknown): PersonFilter | null {
  if (value === undefined || value === null) return { ...PERSON_FILTER_OFF, persons: [] };
  if (!isRecord(value)) return null;
  if (!Object.keys(value).every(key => key === 'enabled' || key === 'persons')) return null;
  if (typeof value.enabled !== 'boolean') return null;
  const rawPersons = value.persons === undefined ? [] : value.persons;
  if (!Array.isArray(rawPersons) || rawPersons.length > MAX_PERSONS) return null;
  const persons: string[] = [];
  for (const entry of rawPersons) {
    const normalized = normalizePersonId(entry);
    if (normalized === null) return null;
    if (!persons.includes(normalized)) persons.push(normalized);
  }
  if (value.enabled && persons.length === 0) return null;
  return { enabled: value.enabled, persons };
}

/** Stable cache key fragment: equal filters share cached listings. */
export function personFilterFingerprint(filter: PersonFilter): string {
  return filter.enabled ? `on:${filter.persons.toSorted().join(',')}` : 'off';
}

export type PartyResponse = 'accepted' | 'tentative' | 'declined' | 'unknown';

export interface EventParty {
  /** Canonical id, or null when the provider entry could not be parsed. */
  id: string | null;
  response: PartyResponse;
}

export interface EventParties {
  /** Canonical organizer id; null/undefined when missing or unparseable. */
  organizer: string | null | undefined;
  /** Attendee parties, or null when the attendee list itself is unverifiable. */
  attendees: EventParty[] | null;
}

export type Involvement = 'involves' | 'excludes' | 'unknown';

/**
 * Decide whether an external event involves a filtered person.
 * 'excludes' requires complete, parseable party data matching nobody
 * (a matched-but-declined attendee does not involve). Anything else that
 * is not a positive match is 'unknown' and must block.
 */
export function eventInvolvement(parties: EventParties, filter: PersonFilter): Involvement {
  if (!filter.enabled) return 'involves';
  const wanted = new Set(filter.persons);
  const organizer = parties.organizer;
  const organizerKnown = organizer !== null && organizer !== undefined;
  if (organizerKnown && wanted.has(organizer)) return 'involves';
  let verifiable = organizerKnown && parties.attendees !== null;
  if (parties.attendees !== null) {
    for (const attendee of parties.attendees) {
      if (attendee.id === null) {
        verifiable = false;
        continue;
      }
      if (wanted.has(attendee.id) && attendee.response !== 'declined') return 'involves';
    }
  }
  return verifiable ? 'excludes' : 'unknown';
}
