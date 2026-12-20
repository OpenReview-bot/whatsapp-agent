/**
 * #622: owner-configured shareable sources — the only locations and contact
 * cards the moderator may send. The model (and every agent tool) selects a
 * source by id; coordinates and card fields are read from these settings at
 * delivery time, so model-invented payloads are structurally impossible.
 * Inbound pins/cards parse through the same validators (#621) and keep the
 * outbound summary contract: no raw coordinates in logs or catalog events.
 */
import {
  validateContactCardPayload, validateLiveLocationUpdate, validateLocationPayload,
  type ContactCardPayload, type LiveLocationUpdate, type LocationPayload,
} from './location-contact-message';
import { normalizeAlif, normalizeTaaMarbuta, normalizeYaa, removeDiacritics, removeTatweel } from './arabic-normalizer';

export type ShareableKind = 'location' | 'contact';

export interface BusinessLocationSource {
  id: string;
  label: string;
  enabled: boolean;
  location: LocationPayload;
}

export type ShareableCardField = 'name' | 'phone' | 'organization' | 'title' | 'email' | 'url' | 'address';
export const SHAREABLE_CARD_FIELDS: readonly ShareableCardField[] = ['name', 'phone', 'organization', 'title', 'email', 'url', 'address'];

export interface ShareableContactCardSource {
  id: string;
  label: string;
  enabled: boolean;
  card: ContactCardPayload;
  /** CRM chat the card was materialized from, when the owner picked a contact. */
  sourceContactId?: string;
  /** Fields the owner designated shareable when materializing from a contact. */
  sharedFields?: ShareableCardField[];
}

export interface ShareableSources {
  businessLocations?: BusinessLocationSource[];
  shareableContactCards?: ShareableContactCardSource[];
}

/** The only thing a model or tool may express: which configured source to send. */
export interface ShareSelection {
  kind: ShareableKind;
  sourceId: string;
}

export interface ShareSourceMetadata {
  id: string;
  kind: ShareableKind;
  label: string;
  enabled: boolean;
  hasAddress?: boolean;
}

export const SHAREABLE_LIMITS = {
  maxLocations: 10,
  maxCards: 10,
  labelMax: 80,
  idMax: 64,
} as const;

const SOURCE_ID = /^[a-z0-9][a-z0-9_-]*$/;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export interface ShareableValidationError { field: string; message: string }
export type ShareableValidation<T> = { ok: true; value: T } | { ok: false; errors: ShareableValidationError[] };

function sourceShell(
  value: unknown, prefix: string, allowed: readonly string[], errors: ShareableValidationError[],
): { id: string; label: string; enabled: boolean } | undefined {
  if (!isRecord(value)) {
    errors.push({ field: prefix, message: 'must be an object' });
    return undefined;
  }
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) errors.push({ field: `${prefix}.${key}`, message: 'unknown field' });
  }
  const id = value.id;
  if (typeof id !== 'string' || id.length > SHAREABLE_LIMITS.idMax || !SOURCE_ID.test(id)) {
    errors.push({ field: `${prefix}.id`, message: 'must be a lowercase slug (a-z, 0-9, - or _)' });
    return undefined;
  }
  const label = value.label;
  if (typeof label !== 'string' || !label.trim() || Array.from(label.trim()).length > SHAREABLE_LIMITS.labelMax) {
    errors.push({ field: `${prefix}.label`, message: `must be a non-empty label of at most ${SHAREABLE_LIMITS.labelMax} characters` });
    return undefined;
  }
  if (typeof value.enabled !== 'boolean') {
    errors.push({ field: `${prefix}.enabled`, message: 'must be a boolean' });
    return undefined;
  }
  return { id, label: label.trim(), enabled: value.enabled };
}

export function validateBusinessLocations(input: unknown): ShareableValidation<BusinessLocationSource[]> {
  const errors: ShareableValidationError[] = [];
  if (!Array.isArray(input)) return { ok: false, errors: [{ field: 'businessLocations', message: 'must be an array' }] };
  if (input.length > SHAREABLE_LIMITS.maxLocations) {
    errors.push({ field: 'businessLocations', message: `at most ${SHAREABLE_LIMITS.maxLocations} locations` });
  }
  const value: BusinessLocationSource[] = [];
  const seen = new Set<string>();
  input.forEach((entry, index) => {
    const prefix = `businessLocations[${index}]`;
    const shell = sourceShell(entry, prefix, ['id', 'label', 'enabled', 'location'], errors);
    if (!shell || !isRecord(entry)) return;
    if (seen.has(shell.id)) {
      errors.push({ field: `${prefix}.id`, message: 'duplicate source id' });
      return;
    }
    seen.add(shell.id);
    const location = validateLocationPayload(entry.location);
    if (!location.ok) {
      for (const error of location.errors) errors.push({ field: `${prefix}.location.${error.field}`, message: error.message });
      return;
    }
    value.push({ ...shell, location: location.value });
  });
  return errors.length > 0 ? { ok: false, errors } : { ok: true, value };
}

export function validateShareableContactCards(input: unknown): ShareableValidation<ShareableContactCardSource[]> {
  const errors: ShareableValidationError[] = [];
  if (!Array.isArray(input)) return { ok: false, errors: [{ field: 'shareableContactCards', message: 'must be an array' }] };
  if (input.length > SHAREABLE_LIMITS.maxCards) {
    errors.push({ field: 'shareableContactCards', message: `at most ${SHAREABLE_LIMITS.maxCards} cards` });
  }
  const value: ShareableContactCardSource[] = [];
  const seen = new Set<string>();
  input.forEach((entry, index) => {
    const prefix = `shareableContactCards[${index}]`;
    const shell = sourceShell(entry, prefix, ['id', 'label', 'enabled', 'card', 'sourceContactId', 'sharedFields'], errors);
    if (!shell || !isRecord(entry)) return;
    if (seen.has(shell.id)) {
      errors.push({ field: `${prefix}.id`, message: 'duplicate source id' });
      return;
    }
    seen.add(shell.id);
    const card = validateContactCardPayload(entry.card);
    if (!card.ok) {
      for (const error of card.errors) errors.push({ field: `${prefix}.card.${error.field}`, message: error.message });
      return;
    }
    let sourceContactId: string | undefined;
    if (entry.sourceContactId !== undefined) {
      if (typeof entry.sourceContactId !== 'string' || !entry.sourceContactId.trim() || entry.sourceContactId.length > 160) {
        errors.push({ field: `${prefix}.sourceContactId`, message: 'must be a contact id' });
        return;
      }
      sourceContactId = entry.sourceContactId;
    }
    let sharedFields: ShareableCardField[] | undefined;
    if (entry.sharedFields !== undefined) {
      if (!Array.isArray(entry.sharedFields) ||
        !entry.sharedFields.every((field: unknown) => SHAREABLE_CARD_FIELDS.some((known) => known === field))) {
        errors.push({ field: `${prefix}.sharedFields`, message: 'must list shareable fields' });
        return;
      }
      sharedFields = [...new Set(entry.sharedFields.filter(
        (field): field is ShareableCardField => SHAREABLE_CARD_FIELDS.some((known) => known === field),
      ))];
    }
    value.push({ ...shell, card: card.value, ...(sourceContactId ? { sourceContactId } : {}), ...(sharedFields ? { sharedFields } : {}) });
  });
  return errors.length > 0 ? { ok: false, errors } : { ok: true, value };
}

export interface ShareableCardExtras {
  organization?: string;
  title?: string;
  email?: string;
  url?: string;
  address?: ContactCardPayload['address'];
}

/**
 * Builds a shareable card from a CRM contact carrying only the fields the
 * owner designated shareable; everything else on the contact stays private.
 */
export function materializeShareableCard(
  contact: { name: string; phoneNumber?: string },
  fields: readonly ShareableCardField[],
  extras: ShareableCardExtras = {},
): ShareableValidation<ContactCardPayload> {
  const selected = new Set(fields);
  const candidate: Record<string, unknown> = {
    displayName: selected.has('name') ? contact.name : '',
    phones: selected.has('phone') && contact.phoneNumber ? [{ phone: contact.phoneNumber }] : [],
    ...(selected.has('organization') && extras.organization ? { organization: extras.organization } : {}),
    ...(selected.has('title') && extras.title ? { title: extras.title } : {}),
    ...(selected.has('email') && extras.email ? { emails: [extras.email] } : {}),
    ...(selected.has('url') && extras.url ? { url: extras.url } : {}),
    ...(selected.has('address') && extras.address ? { address: extras.address } : {}),
  };
  const validated = validateContactCardPayload(candidate);
  return validated.ok
    ? { ok: true, value: validated.value }
    : { ok: false, errors: validated.errors.map((error) => ({ field: error.field, message: error.message })) };
}

/** Prompt/tool/API-safe view: ids and labels only, never coordinates or numbers. */
export function shareSourceMetadata(sources: ShareableSources): ShareSourceMetadata[] {
  return [
    ...(sources.businessLocations ?? []).map((source) => ({
      id: source.id, kind: 'location' as const, label: source.label, enabled: source.enabled,
      hasAddress: Boolean(source.location.address),
    })),
    ...(sources.shareableContactCards ?? []).map((source) => ({
      id: source.id, kind: 'contact' as const, label: source.label, enabled: source.enabled,
    })),
  ];
}

export type ShareResolution =
  | { status: 'selected'; selection: ShareSelection }
  | { status: 'none' }
  | { status: 'ambiguous'; labels: string[] };

/** Normalizes Arabic/English text for label and phrase matching, in one pass. */
export function normalizeShareText(text: string): string {
  const lowered = removeTatweel(removeDiacritics(text.slice(0, 1000))).toLowerCase();
  return normalizeYaa(normalizeTaaMarbuta(normalizeAlif(lowered))).replace(/\s+/g, ' ').trim();
}

function enabledOfKind(sources: ShareableSources, kind: ShareableKind): Array<{ id: string; label: string }> {
  return kind === 'location'
    ? (sources.businessLocations ?? []).filter((source) => source.enabled)
    : (sources.shareableContactCards ?? []).filter((source) => source.enabled);
}

/**
 * Deterministic selection: one enabled source wins; several need the label
 * the customer named; anything else is ambiguous and must be clarified,
 * never guessed.
 */
export function resolveShareSelection(sources: ShareableSources, kind: ShareableKind, inboundText: string): ShareResolution {
  const enabled = enabledOfKind(sources, kind);
  if (enabled.length === 0) return { status: 'none' };
  const [only] = enabled;
  if (enabled.length === 1 && only) return { status: 'selected', selection: { kind, sourceId: only.id } };
  const normalized = normalizeShareText(inboundText);
  const named = enabled.filter((source) => {
    const label = normalizeShareText(source.label);
    return label.length > 0 && normalized.includes(label);
  });
  const [namedOnly] = named;
  if (named.length === 1 && namedOnly) return { status: 'selected', selection: { kind, sourceId: namedOnly.id } };
  return { status: 'ambiguous', labels: enabled.map((source) => source.label) };
}

/** The payload for a selection, read from settings; disabled or unknown ids resolve to nothing. */
export function resolveSharePayload(
  sources: ShareableSources, selection: ShareSelection,
): { location: LocationPayload } | { contact: ContactCardPayload } | undefined {
  if (selection.kind === 'location') {
    const source = (sources.businessLocations ?? []).find((entry) => entry.id === selection.sourceId && entry.enabled);
    return source ? { location: source.location } : undefined;
  }
  const source = (sources.shareableContactCards ?? []).find((entry) => entry.id === selection.sourceId && entry.enabled);
  return source ? { contact: source.card } : undefined;
}

/**
 * Strict model/tool selection schema: exactly {kind, sourceId}. Any payload
 * field (latitude, phones, …) makes the selection unreadable, so a model can
 * never smuggle coordinates or card fields through it.
 */
export function parseShareSelection(value: unknown): ShareSelection | undefined {
  if (!isRecord(value)) return undefined;
  const keys = Object.keys(value);
  if (keys.length !== 2 || !keys.includes('kind') || !keys.includes('sourceId')) return undefined;
  if (value.kind !== 'location' && value.kind !== 'contact') return undefined;
  if (typeof value.sourceId !== 'string' || value.sourceId.length > SHAREABLE_LIMITS.idMax || !SOURCE_ID.test(value.sourceId)) {
    return undefined;
  }
  return { kind: value.kind, sourceId: value.sourceId };
}

const LOCATION_PHRASES = [
  'send location', 'send me your location', 'send your location', 'your location', 'location please',
  'where are you', 'where is your shop', 'where is your store', 'how to reach', 'directions',
  'اللوكيشن', 'لوكيشن', 'ابعت الموقع', 'ابعتي الموقع', 'ابعتلي الموقع', 'ابعت موقع', 'موقعكم', 'مكانكم فين', 'فين مكانكم',
  'عنوانكم', 'العنوان ايه', 'ازاي اوصل', 'ازاي أوصل', 'كيف اوصل', 'وين موقعكم', 'وين مكانكم', 'الموقع بتاعكم', 'ابعت العنوان',
];
const CONTACT_PHRASES = [
  'send contact', 'share contact', 'contact card', 'send me your number', 'send your number', 'your phone number', 'phone number',
  'رقم التواصل', 'ابعت الرقم', 'ابعتي الرقم', 'ابعتلي الرقم', 'رقمكم', 'رقم التليفون', 'كارت التواصل', 'ابعت الكارت', 'الكارت بتاعكم',
  'بيانات التواصل', 'شارك الرقم', 'رقم المحل', 'رقم الشركه', 'رقم الشركة',
];
/** Weak signals that only count outside order/shipping talk. */
const WEAK_LOCATION_PHRASES = ['العنوان', 'address', 'الموقع'];
const ORDER_CONTEXT = ['شحن', 'توصيل', 'اوردر', 'أوردر', 'طلب', 'shipping', 'delivery', 'order'];
/** A weak word is a request only with a question or a request verb beside it. */
const REQUEST_SIGNAL = ['؟', '?', 'ايه', 'فين', 'ازاي', 'ابعت', 'ممكن', 'عايز', 'محتاج', 'send', 'please', 'where', 'what'];

export interface ShareRequestDetection { location: boolean; contact: boolean }

/**
 * Deterministic "send location / share contact" detection. Linear phrase
 * scan over a bounded normalized copy; weak words (address/الموقع) never
 * fire inside shipping talk, where they mean the customer's own address.
 */
export function detectShareRequest(text: string): ShareRequestDetection {
  if (!text.trim() || text.length > 2000) return { location: false, contact: false };
  const normalized = normalizeShareText(text);
  const has = (phrases: readonly string[]) => phrases.some((phrase) => normalized.includes(normalizeShareText(phrase)));
  let location = has(LOCATION_PHRASES);
  if (!location && has(WEAK_LOCATION_PHRASES) && !has(ORDER_CONTEXT) && has(REQUEST_SIGNAL)) location = true;
  const contact = has(CONTACT_PHRASES);
  return { location, contact };
}

export interface ShareTexts {
  accompanyLocation: string;
  accompanyContact: string;
  noneConfigured: string;
  ambiguous: (labels: string[]) => string;
  bothKinds: string;
}

/** FL-089: deterministic share replies localise like generated ones. */
export function shareTextsFor(inboundText: string, language: string): ShareTexts {
  const arabic = /[\u0600-\u06FF]/.test(inboundText) || !language.trim().toLowerCase().startsWith('en');
  if (!arabic) {
    return {
      accompanyLocation: 'Here is our location — we look forward to seeing you.',
      accompanyContact: 'Here is our contact card — save it and reach us anytime.',
      noneConfigured: 'I do not have a location or contact card set up to share yet. Let me check with the team and get back to you.',
      ambiguous: (labels) => `We have more than one place: ${labels.join(', ')}. Which one shall I send?`,
      bothKinds: 'Shall I send our location, our contact card, or both?',
    };
  }
  return {
    accompanyLocation: 'ده موقعنا، مستنيينك.',
    accompanyContact: 'دي بطاقة التواصل بتاعتنا، احفظها وكلمنا في أي وقت.',
    noneConfigured: 'لسه مش مظبط عندي موقع أو بطاقة تواصل أبعتها دلوقتي، هراجع مع الفريق وأرجعلك.',
    ambiguous: (labels) => `عندنا أكتر من مكان: ${labels.join('، ')}. أبعت أنهي واحد؟`,
    bothKinds: 'أبعت الموقع ولا بطاقة التواصل ولا الاتنين؟',
  };
}

// --- Inbound parsing (#622 remainder 2) ------------------------------------

export type InboundShareable =
  | { kind: 'location'; location?: LocationPayload }
  | { kind: 'contact'; contacts: ContactCardPayload[]; droppedCount: number }
  | { kind: 'live-location'; live?: LiveLocationUpdate };

const VCARD_MAX_BYTES = 8192;
const VCARD_MAX_CARDS = 10;

function vcardValue(line: string): string {
  const colon = line.indexOf(':');
  return colon === -1 ? '' : line.slice(colon + 1).trim();
}

function vcardParams(line: string): Map<string, string> {
  const params = new Map<string, string>();
  const colon = line.indexOf(':');
  const head = colon === -1 ? line : line.slice(0, colon);
  for (const part of head.split(';').slice(1)) {
    const eq = part.indexOf('=');
    if (eq > 0) params.set(part.slice(0, eq).trim().toUpperCase(), part.slice(eq + 1).trim().toUpperCase());
    // vCard 3.0 bare params (TEL;CELL:) are type values without a key.
    else if (part.trim() && !params.has('TYPE')) params.set('TYPE', part.trim().toUpperCase());
  }
  return params;
}

/**
 * Linear vCard text unescaping (FL-086): `\,` `\;` `\\` lose the
 * backslash, `\n` becomes a space (the validator rejects control
 * characters, and a display name has no business carrying one).
 */
function unescapeVCardText(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const char = value[i] ?? '';
    if (char === '\\' && i + 1 < value.length) {
      const next = value[i + 1] ?? '';
      out += next === 'n' || next === 'N' ? ' ' : next;
      i += 1;
    } else {
      out += char;
    }
  }
  return out;
}

/** Splits a structured vCard value on unescaped separators, unescaping each part. */
function splitVCardParts(value: string, separator: string): string[] {
  const parts: string[] = [];
  let current = '';
  for (let i = 0; i < value.length; i += 1) {
    const char = value[i] ?? '';
    if (char === '\\' && i + 1 < value.length) {
      current += char + (value[i + 1] ?? '');
      i += 1;
    } else if (char === separator) {
      parts.push(unescapeVCardText(current));
      current = '';
    } else {
      current += char;
    }
  }
  parts.push(unescapeVCardText(current));
  return parts;
}

/** Linear vCard reader for inbound cards; the #621 validator has the last word. */
export function parseVCard(raw: string): ContactCardPayload | undefined {
  if (typeof raw !== 'string' || raw.length > VCARD_MAX_BYTES) return undefined;
  const lines: string[] = [];
  for (const physical of raw.split(/\r\n|\r|\n/)) {
    if ((physical.startsWith(' ') || physical.startsWith('\t')) && lines.length > 0) {
      lines[lines.length - 1] += physical.slice(1);
    } else if (physical.trim()) {
      lines.push(physical);
    }
    if (lines.length > 200) return undefined;
  }
  const phones: unknown[] = [];
  const candidate: Record<string, unknown> = { displayName: '', phones };
  const emails: string[] = [];
  for (const line of lines) {
    const rawName = line.slice(0, line.search(/[:;]/) === -1 ? line.length : line.search(/[:;]/)).trim().toUpperCase();
    // Grouped properties (item1.TEL) carry the group before the name.
    const name = rawName.slice(rawName.lastIndexOf('.') + 1);
    const value = vcardValue(line);
    if (!value) continue;
    if (name === 'FN') candidate.displayName = unescapeVCardText(value);
    else if (name === 'N') {
      const [last = '', first = ''] = splitVCardParts(value, ';');
      if (first) candidate.firstName = first;
      if (last) candidate.lastName = last;
    } else if (name === 'TEL') {
      const params = vcardParams(line);
      const type = params.get('TYPE');
      const phone = value.toLowerCase().startsWith('tel:') ? value.slice(4) : value;
      phones.push({ phone, ...(type ? { type: type.split(',')[0] } : {}) });
    } else if (name === 'EMAIL') emails.push(unescapeVCardText(value));
    else if (name === 'ORG') candidate.organization = splitVCardParts(value, ';')[0];
    else if (name === 'TITLE') candidate.title = unescapeVCardText(value);
    else if (name === 'URL') candidate.url = value;
    else if (name === 'ADR') {
      const [, , street = '', city = '', region = '', postalCode = '', country = ''] = splitVCardParts(value, ';');
      candidate.address = {
        ...(street ? { street } : {}), ...(city ? { city } : {}), ...(region ? { region } : {}),
        ...(postalCode ? { postalCode } : {}), ...(country ? { country } : {}),
      };
    }
    // Every other property (BDAY, NOTE, PHOTO, …) is dropped here: the
    // mirror carries validated card fields only, never raw vCard PII.
  }
  if (candidate.displayName === '' && (candidate.firstName || candidate.lastName)) {
    candidate.displayName = [candidate.firstName, candidate.lastName].filter(Boolean).join(' ');
  }
  if (emails.length > 0) candidate.emails = emails;
  const validated = validateContactCardPayload(candidate);
  return validated.ok ? validated.value : undefined;
}

function baileysLocation(message: Record<string, unknown>): LocationPayload | undefined {
  const validated = validateLocationPayload({
    latitude: message.degreesLatitude,
    longitude: message.degreesLongitude,
    ...(typeof message.name === 'string' && message.name.trim() ? { name: message.name } : {}),
    ...(typeof message.address === 'string' && message.address.trim() ? { address: message.address } : {}),
  });
  return validated.ok ? validated.value : undefined;
}

function baileysContacts(entries: unknown): { contacts: ContactCardPayload[]; droppedCount: number } {
  if (!Array.isArray(entries)) return { contacts: [], droppedCount: 0 };
  const cards: ContactCardPayload[] = [];
  for (const entry of entries.slice(0, VCARD_MAX_CARDS)) {
    if (!isRecord(entry) || typeof entry.vcard !== 'string') continue;
    const card = parseVCard(entry.vcard);
    if (card) cards.push(card);
  }
  // Cards past the cap and cards that failed validation both count as
  // dropped: the mirror note names the shortfall instead of hiding it.
  return { contacts: cards, droppedCount: entries.length - cards.length };
}

/** Baileys sequence numbers arrive as numbers, Longs, or plain {low, high}. */
function sequenceNumberOf(value: unknown): number | undefined {
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && value.length <= 16 && /^\d+$/.test(value)) return Number(value);
  if (isRecord(value)) {
    const toNumber = value.toNumber;
    if (typeof toNumber === 'function') {
      try {
        const n: unknown = toNumber.call(value);
        return typeof n === 'number' ? n : undefined;
      } catch {
        return undefined;
      }
    }
    if (typeof value.low === 'number' && typeof value.high === 'number') {
      return value.high * 4_294_967_296 + (value.low >>> 0);
    }
  }
  return undefined;
}

function wholeSeconds(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : undefined;
}

function optionalTrimmedText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function optionalFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** Envelope facts Baileys carries beside the message body. */
export interface BaileysShareableEnvelope {
  /** WebMessageInfo.duration: the live-share window in seconds. */
  durationSeconds?: number;
  /** WebMessageInfo.finalLiveLocation: the settlement position. */
  finalLiveLocation?: unknown;
}

function baileysLiveUpdate(
  message: Record<string, unknown>,
  envelope: BaileysShareableEnvelope | undefined,
): LiveLocationUpdate | undefined {
  const finalRaw = isRecord(envelope?.finalLiveLocation) ? envelope.finalLiveLocation : undefined;
  const source = finalRaw ?? message;
  const caption = optionalTrimmedText(source.caption) ?? optionalTrimmedText(message.caption);
  const accuracyInMeters = optionalFiniteNumber(source.accuracyInMeters);
  const speedInMps = optionalFiniteNumber(source.speedInMps);
  const validated = validateLiveLocationUpdate({
    latitude: source.degreesLatitude,
    longitude: source.degreesLongitude,
    sequenceNumber: sequenceNumberOf(source.sequenceNumber) ?? sequenceNumberOf(message.sequenceNumber),
    ...(caption ? { caption } : {}),
    ...(accuracyInMeters !== undefined ? { accuracyInMeters } : {}),
    ...(speedInMps !== undefined ? { speedInMps } : {}),
    ...(wholeSeconds(source.timeOffset) ?? wholeSeconds(message.timeOffset)) !== undefined
      ? { timeOffsetSeconds: wholeSeconds(source.timeOffset) ?? wholeSeconds(message.timeOffset) }
      : {},
    ...(wholeSeconds(envelope?.durationSeconds) !== undefined
      ? { durationSeconds: wholeSeconds(envelope?.durationSeconds) }
      : {}),
    ...(finalRaw ? { final: true } : {}),
  });
  return validated.ok ? validated.value : undefined;
}

/** Baileys locationMessage / liveLocationMessage / contactMessage / contactsArrayMessage → typed shareable. */
export function parseBaileysShareable(message: unknown, envelope?: BaileysShareableEnvelope): InboundShareable | undefined {
  if (!isRecord(message)) return undefined;
  if (isRecord(message.locationMessage)) {
    const location = baileysLocation(message.locationMessage);
    return { kind: 'location', ...(location ? { location } : {}) };
  }
  if (isRecord(message.liveLocationMessage)) {
    const live = baileysLiveUpdate(message.liveLocationMessage, envelope);
    return { kind: 'live-location', ...(live ? { live } : {}) };
  }
  if (isRecord(message.contactMessage)) {
    return { kind: 'contact', ...baileysContacts([message.contactMessage]) };
  }
  if (isRecord(message.contactsArrayMessage)) {
    return { kind: 'contact', ...baileysContacts(message.contactsArrayMessage.contacts) };
  }
  return undefined;
}

function metaContact(entry: unknown): ContactCardPayload | undefined {
  if (!isRecord(entry)) return undefined;
  const name = isRecord(entry.name) ? entry.name : {};
  const org = isRecord(entry.org) ? entry.org : {};
  const phones = Array.isArray(entry.phones) ? entry.phones.slice(0, 5).flatMap((phone) => {
    if (!isRecord(phone) || typeof phone.phone !== 'string') return [];
    return [{ phone: phone.phone, ...(typeof phone.type === 'string' ? { type: phone.type } : {}) }];
  }) : [];
  const emails = Array.isArray(entry.emails) ? entry.emails.flatMap((email) =>
    isRecord(email) && typeof email.email === 'string' ? [email.email] : []) : [];
  const urls = Array.isArray(entry.urls) ? entry.urls.flatMap((url) =>
    isRecord(url) && typeof url.url === 'string' ? [url.url] : []) : [];
  const addresses = Array.isArray(entry.addresses) ? entry.addresses : [];
  const address = isRecord(addresses[0]) ? addresses[0] : undefined;
  const validated = validateContactCardPayload({
    displayName: typeof name.formatted_name === 'string' ? name.formatted_name : '',
    ...(typeof name.first_name === 'string' && name.first_name ? { firstName: name.first_name } : {}),
    ...(typeof name.last_name === 'string' && name.last_name ? { lastName: name.last_name } : {}),
    phones,
    ...(emails.length > 0 ? { emails } : {}),
    ...(typeof org.company === 'string' && org.company ? { organization: org.company } : {}),
    ...(typeof org.title === 'string' && org.title ? { title: org.title } : {}),
    ...(urls[0] ? { url: urls[0] } : {}),
    ...(address ? {
      address: {
        ...(typeof address.street === 'string' && address.street ? { street: address.street } : {}),
        ...(typeof address.city === 'string' && address.city ? { city: address.city } : {}),
        ...(typeof address.state === 'string' && address.state ? { region: address.state } : {}),
        ...(typeof address.zip === 'string' && address.zip ? { postalCode: address.zip } : {}),
        ...(typeof address.country === 'string' && address.country ? { country: address.country } : {}),
      },
    } : {}),
  });
  return validated.ok ? validated.value : undefined;
}

/** Meta webhook `location` / `contacts` message shapes → typed shareable. */
export function parseMetaShareable(messageType: string, message: unknown): InboundShareable | undefined {
  if (!isRecord(message)) return undefined;
  if (messageType === 'location') {
    const raw = isRecord(message.location) ? message.location : {};
    const validated = validateLocationPayload({
      latitude: raw.latitude, longitude: raw.longitude,
      ...(typeof raw.name === 'string' && raw.name.trim() ? { name: raw.name } : {}),
      ...(typeof raw.address === 'string' && raw.address.trim() ? { address: raw.address } : {}),
    });
    return { kind: 'location', ...(validated.ok ? { location: validated.value } : {}) };
  }
  if (messageType === 'contacts') {
    const all = Array.isArray(message.contacts) ? message.contacts : [];
    const contacts = all.slice(0, VCARD_MAX_CARDS).flatMap((entry) => {
      const card = metaContact(entry);
      return card ? [card] : [];
    });
    return { kind: 'contact', contacts, droppedCount: all.length - contacts.length };
  }
  return undefined;
}
