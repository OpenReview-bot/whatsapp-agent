import { readChoice, readSqliteRow, readSqliteText, readSqliteNumber, readNullableSqliteNumber } from '../domain/sqlite-values';

/** Identity directory types, errors, row decoders and input validators. Split out of contact-directory.ts for #270. */

export type AliasKind = 'direct_phone' | 'direct_lid' | 'group';
export type AliasSource = 'transport_observation' | 'history_import' | 'owner_verified' | 'provider_verified' | 'consent_alias';

/** Consent-alias lifecycle state (#461): a delivery binding, never identity proof. */
export interface ConsentAliasState {
  jid: string;
  state: 'active' | 'revoked';
  consentedAtMs: number;
  revokedAtMs: number | null;
}

export interface ConsentAliasAuditRow {
  action: 'bind' | 'bind_existing' | 'rebind' | 'revoke' | 'conflict_stale_consent' | 'upgraded_transport';
  atMs: number;
}
export type VerifiedSource = 'owner_verified' | 'provider_verified';
export type ReviewReason = 'matching_display_name' | 'import_overlap' | 'transport_candidate';

/** Called only by trusted host code after authenticating the owner or provider. */
export interface IdentityEvidenceClaim {
  brandId: string;
  primaryJid: string;
  relatedJid: string;
  source: VerifiedSource;
  evidenceRef: string;
}

export interface ContactIdentity {
  brandId: string;
  jid: string;
  aliasId: string;
  kind: 'direct' | 'group';
  rawContactId: string;
  contactId: string;
  source: AliasSource;
  confidence: number;
  verifiedAt?: number;
  verified: boolean;
  version: number;
}

export interface RecipientBinding {
  brandId: string;
  jid: string;
  aliasId: string;
  rawContactId: string;
  contactId: string;
  identityVersion: number;
}

export interface MergeDecision {
  id: string;
  winnerContactId: string;
  created: boolean;
  verifiedAt: number;
}

export interface IdentityReview {
  id: string;
  brandId: string;
  firstJid: string;
  secondJid: string;
  reason: ReviewReason;
  state: 'pending' | 'dismissed' | 'verified';
  createdAt: number;
}

export interface IdentityReviewCursor {
  createdAt: number;
  id: string;
}

export const IDENTITY_REVIEW_PAGE_LIMIT = 50;
export const REVIEW_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export function isIdentityReviewCursor(value: IdentityReviewCursor): boolean {
  return Number.isSafeInteger(value.createdAt) && value.createdAt >= 0 && REVIEW_ID.test(value.id);
}

export class IdentityEvidenceError extends Error {
  constructor() {
    super('Verified contact identity evidence required');
    this.name = 'IdentityEvidenceError';
  }
}

export class RecipientBindingChangedError extends Error {
  constructor() {
    super('Queued recipient binding changed; revalidation required before sending');
    this.name = 'RecipientBindingChangedError';
  }
}

export interface AliasRow {
  id: string;
  brand_id: string;
  jid: string;
  contact_id: string;
  kind: string;
  source: string;
  confidence: number;
  verified_at: number | null;
  version: number;
}

export function readAliasRow(value: unknown): AliasRow {
  const row = readSqliteRow(value);
  return {
    id: readSqliteText(row, 'id'),
    brand_id: readSqliteText(row, 'brand_id'),
    jid: readSqliteText(row, 'jid'),
    contact_id: readSqliteText(row, 'contact_id'),
    kind: readSqliteText(row, 'kind'),
    source: readSqliteText(row, 'source'),
    confidence: readSqliteNumber(row, 'confidence'),
    verified_at: readNullableSqliteNumber(row, 'verified_at'),
    version: readSqliteNumber(row, 'version'),
  };
}

export interface MergeRow {
  id: string;
  primary_contact_id: string;
  related_contact_id: string;
  primary_jid: string;
  related_jid: string;
  verified_at: number;
}

export function readMergeRow(value: unknown): MergeRow {
  const row = readSqliteRow(value);
  return {
    id: readSqliteText(row, 'id'),
    primary_contact_id: readSqliteText(row, 'primary_contact_id'),
    related_contact_id: readSqliteText(row, 'related_contact_id'),
    primary_jid: readSqliteText(row, 'primary_jid'),
    related_jid: readSqliteText(row, 'related_jid'),
    verified_at: readSqliteNumber(row, 'verified_at'),
  };
}

export function decodeReview(value: unknown): IdentityReview {
  const row = readSqliteRow(value);
  return {
    id: readSqliteText(row, 'id'),
    brandId: readSqliteText(row, 'brandId'),
    firstJid: readSqliteText(row, 'firstJid'),
    secondJid: readSqliteText(row, 'secondJid'),
    createdAt: readSqliteNumber(row, 'createdAt'),
    reason: readChoice(row.reason, [...REVIEW_REASONS], 'identity review reason'),
    state: readChoice(row.state, ['pending', 'dismissed', 'verified'], 'identity review state'),
  };
}

export const BRAND_ID = /^[A-Za-z0-9][A-Za-z0-9_:.-]{0,127}$/;
export const EVIDENCE_REF = /^[A-Za-z0-9][A-Za-z0-9_:.-]{5,127}$/;
export const PHONE_JID = /^[0-9]{5,20}@s\.whatsapp\.net$/;
export const LID_JID = /^[0-9]{5,20}@lid$/;
export const GROUP_JID = /^[0-9]{5,25}(?:-[0-9]{1,20})?@g\.us$/;
export const MAX_COMPONENT_SIZE = 4096;
export const REVIEW_REASONS = new Set<ReviewReason>([
  'matching_display_name', 'import_overlap', 'transport_candidate',
]);

export function validatedBrand(brandId: string): string {
  if (typeof brandId !== 'string' || !BRAND_ID.test(brandId)) {
    throw new TypeError('Invalid brand identity');
  }
  return brandId;
}

export function validatedJid(jid: string): { jid: string; kind: AliasKind } {
  if (typeof jid !== 'string') throw new TypeError('Invalid WhatsApp identifier');
  const normalized = jid.toLowerCase();
  if (PHONE_JID.test(normalized)) return { jid: normalized, kind: 'direct_phone' };
  if (LID_JID.test(normalized)) return { jid: normalized, kind: 'direct_lid' };
  if (GROUP_JID.test(normalized)) return { jid: normalized, kind: 'group' };
  throw new TypeError('Invalid WhatsApp identifier');
}

export function timestamp(now: () => number): number {
  const at = now();
  if (!Number.isSafeInteger(at) || at < 0) throw new RangeError('Invalid identity clock');
  return at;
}
