import { createHash, randomUUID } from 'node:crypto';
import type { Database } from 'bun:sqlite';
import { readChoice, sqliteTransaction, readSqliteRow, readSqliteText, readSqliteNumber, readNullableSqliteNumber } from '../domain/sqlite-values';
import { canonicalizePhoneDigits } from '../crm/phone';
import { migrateOwnedDatabase } from '../persistence/sqlite/migrations';
import { openDatabase } from '../persistence/sqlite/datastore';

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
const REVIEW_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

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

interface AliasRow {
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

function readAliasRow(value: unknown): AliasRow {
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

interface MergeRow {
  id: string;
  primary_contact_id: string;
  related_contact_id: string;
  primary_jid: string;
  related_jid: string;
  verified_at: number;
}

function readMergeRow(value: unknown): MergeRow {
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

function decodeReview(value: unknown): IdentityReview {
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

const BRAND_ID = /^[A-Za-z0-9][A-Za-z0-9_:.-]{0,127}$/;
const EVIDENCE_REF = /^[A-Za-z0-9][A-Za-z0-9_:.-]{5,127}$/;
const PHONE_JID = /^[0-9]{5,20}@s\.whatsapp\.net$/;
const LID_JID = /^[0-9]{5,20}@lid$/;
const GROUP_JID = /^[0-9]{5,25}(?:-[0-9]{1,20})?@g\.us$/;
const MAX_COMPONENT_SIZE = 4096;
const REVIEW_REASONS = new Set<ReviewReason>([
  'matching_display_name', 'import_overlap', 'transport_candidate',
]);

function validatedBrand(brandId: string): string {
  if (typeof brandId !== 'string' || !BRAND_ID.test(brandId)) {
    throw new TypeError('Invalid brand identity');
  }
  return brandId;
}

function validatedJid(jid: string): { jid: string; kind: AliasKind } {
  if (typeof jid !== 'string') throw new TypeError('Invalid WhatsApp identifier');
  const normalized = jid.toLowerCase();
  if (PHONE_JID.test(normalized)) return { jid: normalized, kind: 'direct_phone' };
  if (LID_JID.test(normalized)) return { jid: normalized, kind: 'direct_lid' };
  if (GROUP_JID.test(normalized)) return { jid: normalized, kind: 'group' };
  throw new TypeError('Invalid WhatsApp identifier');
}

function timestamp(now: () => number): number {
  const at = now();
  if (!Number.isSafeInteger(at) || at < 0) throw new RangeError('Invalid identity clock');
  return at;
}

/**
 * S07 identity directory. Alias ownership is immutable: verified joins create
 * reversible edges, never reparenting historical messages or alias rows.
 * Phone/LID equivalence must be supplied by an authenticated provider mapping
 * or explicit owner review, never inferred from names or number fragments.
 */
export class ContactIdentityDirectory {
  private readonly db: Database;
  private readonly now: () => number;
  private readonly verifyEvidence?: (claim: Readonly<IdentityEvidenceClaim>) => boolean;

  constructor(options: {
    dbPath?: string;
    now?: () => number;
    verifyEvidence?: (claim: Readonly<IdentityEvidenceClaim>) => boolean;
  } = {}) {
    this.db = openDatabase(options.dbPath ?? ':memory:', { foreignKeys: true });
    this.now = options.now ?? Date.now;
    this.verifyEvidence = options.verifyEvidence;
    migrateOwnedDatabase(this.db, 'identity.contacts', [{ version: 1, name: 'baseline', up: (db) => {
      db.run([
        'CREATE TABLE IF NOT EXISTS identity_contacts (',
        'id TEXT PRIMARY KEY, brand_id TEXT NOT NULL, kind TEXT NOT NULL,',
        'version INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL)',
      ].join(' '));
      db.run([
        'CREATE TABLE IF NOT EXISTS identity_aliases (',
        'id TEXT PRIMARY KEY, brand_id TEXT NOT NULL, jid TEXT NOT NULL,',
        'contact_id TEXT NOT NULL REFERENCES identity_contacts(id),',
        'kind TEXT NOT NULL, source TEXT NOT NULL, confidence REAL NOT NULL,',
        'verified_at INTEGER, created_at INTEGER NOT NULL,',
        'UNIQUE(brand_id, jid))',
      ].join(' '));
      db.run('CREATE INDEX IF NOT EXISTS idx_identity_aliases_contact ON identity_aliases(brand_id, contact_id)');
      db.run('CREATE TABLE IF NOT EXISTS identity_direct_evidence (brand_id TEXT NOT NULL, jid TEXT NOT NULL, evidence_sha256 TEXT NOT NULL, verified_at INTEGER NOT NULL, PRIMARY KEY(brand_id,jid), UNIQUE(brand_id,evidence_sha256), FOREIGN KEY(brand_id,jid) REFERENCES identity_aliases(brand_id,jid)) STRICT');

      db.run([
        'CREATE TABLE IF NOT EXISTS identity_merges (',
        'id TEXT PRIMARY KEY, brand_id TEXT NOT NULL,',
        'primary_contact_id TEXT NOT NULL REFERENCES identity_contacts(id),',
        'related_contact_id TEXT NOT NULL REFERENCES identity_contacts(id),',
        'primary_jid TEXT NOT NULL, related_jid TEXT NOT NULL,',
        'verification_source TEXT NOT NULL, evidence_sha256 TEXT NOT NULL,',
        'prior_source TEXT NOT NULL, prior_confidence REAL NOT NULL,',
        'prior_verified_at INTEGER, verified_at INTEGER NOT NULL,',
        'active INTEGER NOT NULL DEFAULT 1, undone_at INTEGER)',
      ].join(' '));
      db.run([
        'CREATE INDEX IF NOT EXISTS idx_identity_merges_components',
        'ON identity_merges(brand_id, active, primary_contact_id, related_contact_id)',
      ].join(' '));
      db.run([
        'CREATE TABLE IF NOT EXISTS identity_reviews (',
        'id TEXT PRIMARY KEY, brand_id TEXT NOT NULL,',
        'first_jid TEXT NOT NULL, second_jid TEXT NOT NULL, reason TEXT NOT NULL,',
        'state TEXT NOT NULL, created_at INTEGER NOT NULL, resolved_at INTEGER)',
      ].join(' '));
      db.run('CREATE INDEX IF NOT EXISTS idx_identity_reviews_pending ON identity_reviews(brand_id, state, created_at)');
    } }, { version: 2, name: 'review_keyset', up: (db) => {
      db.run('CREATE INDEX IF NOT EXISTS idx_identity_reviews_keyset ON identity_reviews(brand_id, state, created_at, id)');
      db.run('DROP INDEX IF EXISTS idx_identity_reviews_pending');
    } }, { version: 3, name: 'consent_aliases', up: (db) => {
      // #461: consent-based delivery aliases for never-messaged public
      // visitors. The consent row is the lifecycle record (active/revoked);
      // the audit trail stores only a digest of the consent reference.
      db.run([
        'CREATE TABLE IF NOT EXISTS identity_consent_aliases (',
        'brand_id TEXT NOT NULL, jid TEXT NOT NULL,',
        "state TEXT NOT NULL CHECK(state IN ('active','revoked')),",
        'consent_ref_sha256 TEXT NOT NULL, consented_at INTEGER NOT NULL,',
        'revoked_at INTEGER, revoke_reason TEXT,',
        'PRIMARY KEY(brand_id, jid),',
        'FOREIGN KEY(brand_id, jid) REFERENCES identity_aliases(brand_id, jid)) STRICT',
      ].join(' '));
      db.run([
        'CREATE TABLE IF NOT EXISTS identity_consent_audit (',
        'id TEXT PRIMARY KEY, brand_id TEXT NOT NULL, jid TEXT NOT NULL,',
        'action TEXT NOT NULL, consent_ref_sha256 TEXT, at INTEGER NOT NULL) STRICT',
      ].join(' '));
      db.run('CREATE INDEX IF NOT EXISTS idx_identity_consent_audit_jid ON identity_consent_audit(brand_id, jid, at)');
    } }]);
    // A repair, so it runs on every open: earlier forest-based snapshots, or a release rolled back to,
    // may carry a one-parent constraint.
    try {
      this.db.run('DROP INDEX IF EXISTS idx_identity_merges_active_child');
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private atomic<T>(run: () => T): T {
    return sqliteTransaction(this.db, 'immediate', run);
  }

  private alias(brandId: string, jid: string): AliasRow | undefined {
    const value = this.db.prepare<unknown, [string, string]>(
      'SELECT a.*, c.version FROM identity_aliases a JOIN identity_contacts c ON c.id=a.contact_id AND c.brand_id=a.brand_id WHERE a.brand_id=? AND a.jid=?',
    ).get(brandId, jid);
    if (value === null) return undefined;
    const row = readAliasRow(value);
    readChoice(row.kind, ['direct_phone', 'direct_lid', 'group'], 'identity alias kind');
    return row;
  }

  /**
   * Active evidence decisions are undirected edges. An existing relationship can
   * have several independent proofs; undo removes only one proof and recomputes
   * the connected component without rewriting historical alias ownership.
   */
  private membersUnder(brandId: string, id: string): string[] {
    const rows = this.db.prepare<unknown, [string, string, string]>([
      'WITH RECURSIVE members(id) AS (',
      'SELECT ?',
      'UNION',
      'SELECT CASE WHEN m.primary_contact_id=members.id',
      'THEN m.related_contact_id ELSE m.primary_contact_id END',
      'FROM identity_merges m JOIN members',
      'ON (m.primary_contact_id=members.id OR m.related_contact_id=members.id)',
      "WHERE m.brand_id=? AND m.active=1 AND m.verification_source IN ('owner_verified','provider_verified')",
      "AND typeof(m.verified_at)='integer' AND m.verified_at BETWEEN 0 AND 9007199254740991",
      ') SELECT c.id FROM identity_contacts c JOIN members ON members.id=c.id',
      'WHERE c.brand_id=? ORDER BY c.created_at,c.id',
    ].join(' ')).all(id, brandId, brandId);
    return rows.map(row => readSqliteText(readSqliteRow(row), 'id'));
  }

  private root(brandId: string, originalId: string): string {
    const members = this.membersUnder(brandId, originalId);
    const first = members[0];
    if (!first) throw new Error('Missing contact identity');
    return first;
  }

  private bumpVersions(brandId: string, ids: readonly string[]): void {
    const stmt = this.db.prepare(
      'UPDATE identity_contacts SET version=version+1 WHERE brand_id=? AND id=?',
    );
    for (const id of ids) stmt.run(brandId, id);
  }

  private result(row: AliasRow): ContactIdentity {
    const value = this.db.prepare<unknown, [string, string, string]>([
      'SELECT verification_source AS source,verified_at AS verifiedAt',
      'FROM identity_merges WHERE brand_id=? AND active=1',
      'AND (primary_jid=? OR related_jid=?)',
      'ORDER BY verified_at DESC,id DESC LIMIT 1',
    ].join(' ')).get(row.brand_id, row.jid, row.jid);
    let evidence: { source: VerifiedSource; verifiedAt: number } | undefined;
    if (value !== null) {
      const { source, verifiedAt } = readSqliteRow(value);
      if ((source !== 'owner_verified' && source !== 'provider_verified')
          || typeof verifiedAt !== 'number' || !Number.isSafeInteger(verifiedAt)
          || verifiedAt < 0) throw new IdentityEvidenceError();
      evidence = { source, verifiedAt };
    }
    const direct = this.db.query<{verified_at:number},[string,string]>('SELECT verified_at FROM identity_direct_evidence WHERE brand_id=? AND jid=?').get(row.brand_id,row.jid);
    if (direct) {
      if (row.kind !== 'direct_phone' || !Number.isSafeInteger(direct.verified_at) || direct.verified_at < 0) throw new IdentityEvidenceError();
      if (!evidence || direct.verified_at > evidence.verifiedAt) evidence = {source:'provider_verified',verifiedAt:direct.verified_at};
    }
    const source = readChoice(row.source, ['transport_observation', 'history_import', 'owner_verified', 'provider_verified', 'consent_alias'], 'identity alias source');
    return {
      brandId: row.brand_id,
      jid: row.jid,
      aliasId: row.id,
      kind: row.kind === 'group' ? 'group' : 'direct',
      rawContactId: row.contact_id,
      contactId: this.root(row.brand_id, row.contact_id),
      source: evidence?.source ?? source,
      confidence: evidence ? 1 : row.confidence,
      verifiedAt: evidence?.verifiedAt,
      verified: !!evidence,
      version: row.version,
    };
  }

  observeAlias(input: {
    brandId: string;
    jid: string;
    displayName?: string;
    source?: 'transport_observation' | 'history_import';
  }): ContactIdentity {
    const brandId = validatedBrand(input.brandId);
    const { jid, kind } = validatedJid(input.jid);
    const source = input.source ?? 'transport_observation';
    if (source !== 'transport_observation' && source !== 'history_import') {
      throw new IdentityEvidenceError();
    }
    // Display names are deliberately not persisted as proof of identity.
    return this.atomic(() => {
      const existing = this.alias(brandId, jid);
      if (existing) {
        // #461: the phone messaging the business upgrades its consent alias
        // in place — same contact, now transport-backed. A later consent
        // revoke then no longer unbinds the real contact.
        if (existing.source === 'consent_alias') {
          this.db.prepare(
            "UPDATE identity_aliases SET source='transport_observation' WHERE brand_id=? AND jid=?",
          ).run(brandId, jid);
          this.auditConsent(brandId, jid, 'upgraded_transport', null, timestamp(this.now));
          this.bumpVersions(brandId, this.membersUnder(brandId, existing.contact_id));
          const upgraded = this.alias(brandId, jid);
          if (!upgraded) throw new Error('Failed to persist identity alias');
          return this.result(upgraded);
        }
        return this.result(existing);
      }
      const id = randomUUID();
      const at = timestamp(this.now);
      this.db.prepare(
        'INSERT INTO identity_contacts(id,brand_id,kind,version,created_at) VALUES (?,?,?,1,?)',
      ).run(id, brandId, kind === 'group' ? 'group' : 'direct', at);
      this.db.prepare([
        'INSERT INTO identity_aliases',
        '(id,brand_id,jid,contact_id,kind,source,confidence,verified_at,created_at)',
        'VALUES (?,?,?,?,?,?,0,NULL,?)',
      ].join(' ')).run(randomUUID(), brandId, jid, id, kind, source, at);
      const created = this.alias(brandId, jid);
      if (!created) throw new Error('Failed to persist identity alias');
      return this.result(created);
    });
  }

  private auditConsent(brandId: string, jid: string, action: ConsentAliasAuditRow['action'], consentRef: string | null, at: number): void {
    this.db.prepare(
      'INSERT INTO identity_consent_audit(id,brand_id,jid,action,consent_ref_sha256,at) VALUES (?,?,?,?,?,?)',
    ).run(randomUUID(), brandId, jid, action,
      consentRef === null ? null : createHash('sha256').update(consentRef).digest('hex'), at);
  }

  private consentRow(brandId: string, jid: string): { state: string; consented_at: number; revoked_at: number | null } | undefined {
    return this.db.query<{ state: string; consented_at: number; revoked_at: number | null }, [string, string]>(
      'SELECT state, consented_at, revoked_at FROM identity_consent_aliases WHERE brand_id=? AND jid=?',
    ).get(brandId, jid) ?? undefined;
  }

  /**
   * #461: bind a public visitor's phone as a delivery identity from their
   * explicit form consent, so agenda offers/reminders stop holding as
   * recipient_identity_unbound. Consent is a literal, never an assertion
   * (FL-088): anything but `true` binds nothing. The phone canonicalizes
   * through the one CRM normalizer, so trunk/00-prefixed/Arabic-digit forms
   * land on the same JID the send boundary computes. A consent alias is a
   * delivery binding only — it never verifies identity, never merges, and
   * a transport observation of the same phone upgrades it in place.
   */
  bindConsentAlias(input: {
    brandId: string; phone: string; consent: unknown; consentRef: string; consentAtMs: number;
  }): { identity: ContactIdentity; created: boolean } {
    const brandId = validatedBrand(input.brandId);
    if (input.consent !== true || typeof input.consentRef !== 'string' || !EVIDENCE_REF.test(input.consentRef)
        || !Number.isSafeInteger(input.consentAtMs) || input.consentAtMs < 0) {
      throw new IdentityEvidenceError();
    }
    const digits = typeof input.phone === 'string' ? canonicalizePhoneDigits(input.phone) : null;
    if (!digits) throw new IdentityEvidenceError();
    const { jid, kind } = validatedJid(`${digits}@s.whatsapp.net`);
    const prior = this.consentRow(brandId, jid);
    if (prior?.state === 'revoked' && prior.revoked_at !== null && input.consentAtMs <= prior.revoked_at) {
      // A replayed pre-revoke submission must not resurrect delivery. The
      // audit commits in its own transaction so the refusal still records.
      this.atomic(() => this.auditConsent(brandId, jid, 'conflict_stale_consent', input.consentRef, timestamp(this.now)));
      throw new IdentityEvidenceError();
    }
    return this.atomic(() => {
      const at = timestamp(this.now);
      const consent = this.consentRow(brandId, jid);
      const digest = createHash('sha256').update(input.consentRef).digest('hex');
      const existing = this.alias(brandId, jid);
      if (existing) {
        this.db.prepare([
          'INSERT INTO identity_consent_aliases(brand_id,jid,state,consent_ref_sha256,consented_at,revoked_at,revoke_reason)',
          "VALUES (?,?, 'active', ?, ?, NULL, NULL)",
          'ON CONFLICT(brand_id,jid) DO UPDATE SET state=\'active\', consent_ref_sha256=excluded.consent_ref_sha256,',
          'consented_at=excluded.consented_at, revoked_at=NULL, revoke_reason=NULL',
        ].join(' ')).run(brandId, jid, digest, input.consentAtMs);
        this.auditConsent(brandId, jid, consent?.state === 'revoked' ? 'rebind' : 'bind_existing', input.consentRef, at);
        if (consent?.state === 'revoked') this.bumpVersions(brandId, this.membersUnder(brandId, existing.contact_id));
        return { identity: this.result(existing), created: false };
      }
      const id = randomUUID();
      this.db.prepare(
        'INSERT INTO identity_contacts(id,brand_id,kind,version,created_at) VALUES (?,?,?,1,?)',
      ).run(id, brandId, kind === 'group' ? 'group' : 'direct', at);
      this.db.prepare([
        'INSERT INTO identity_aliases',
        '(id,brand_id,jid,contact_id,kind,source,confidence,verified_at,created_at)',
        "VALUES (?,?,?,?,?,'consent_alias',0,NULL,?)",
      ].join(' ')).run(randomUUID(), brandId, jid, id, kind, at);
      this.db.prepare([
        'INSERT INTO identity_consent_aliases(brand_id,jid,state,consent_ref_sha256,consented_at,revoked_at,revoke_reason)',
        "VALUES (?,?, 'active', ?, ?, NULL, NULL)",
      ].join(' ')).run(brandId, jid, digest, input.consentAtMs);
      this.auditConsent(brandId, jid, 'bind', input.consentRef, at);
      const created = this.alias(brandId, jid);
      if (!created) throw new Error('Failed to persist identity alias');
      return { identity: this.result(created), created: true };
    });
  }

  /**
   * Revoke a consent alias (owner action, opt-out, erasure): consent-only
   * aliases stop binding immediately, including queued revalidation.
   * Returns false when there is no active consent alias to revoke.
   */
  revokeConsentAlias(input: { brandId: string; jid: string; reason: string }): boolean {
    const brandId = validatedBrand(input.brandId);
    const { jid } = validatedJid(input.jid);
    const reason = typeof input.reason === 'string' && input.reason ? input.reason.slice(0, 64) : 'revoked';
    return this.atomic(() => {
      const at = timestamp(this.now);
      const changed = this.db.prepare(
        "UPDATE identity_consent_aliases SET state='revoked', revoked_at=?, revoke_reason=? WHERE brand_id=? AND jid=? AND state='active'",
      ).run(at, reason, brandId, jid).changes === 1;
      if (!changed) return false;
      this.auditConsent(brandId, jid, 'revoke', null, at);
      const alias = this.alias(brandId, jid);
      if (alias) this.bumpVersions(brandId, this.membersUnder(brandId, alias.contact_id));
      return true;
    });
  }

  consentAliasState(brandId: string, jid: string): ConsentAliasState | undefined {
    const brand = validatedBrand(brandId);
    const parsed = validatedJid(jid).jid;
    const row = this.consentRow(brand, parsed);
    if (!row) return undefined;
    return {
      jid: parsed,
      state: row.state === 'revoked' ? 'revoked' : 'active',
      consentedAtMs: row.consented_at,
      revokedAtMs: row.revoked_at,
    };
  }

  listConsentAliases(brandId: string, limit = 100): ConsentAliasState[] {
    const brand = validatedBrand(brandId);
    const bounded = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 500) : 100;
    return this.db.query<{ jid: string; state: string; consented_at: number; revoked_at: number | null }, [string, number]>(
      'SELECT jid, state, consented_at, revoked_at FROM identity_consent_aliases WHERE brand_id=? ORDER BY consented_at ASC, jid ASC LIMIT ?',
    ).all(brand, bounded).map(row => ({
      jid: row.jid,
      state: row.state === 'revoked' ? 'revoked' as const : 'active' as const,
      consentedAtMs: row.consented_at,
      revokedAtMs: row.revoked_at,
    }));
  }

  consentAliasAudit(brandId: string, jid: string): ConsentAliasAuditRow[] {
    const brand = validatedBrand(brandId);
    const parsed = validatedJid(jid).jid;
    return this.db.query<{ action: string; at: number }, [string, string]>(
      'SELECT action, at FROM identity_consent_audit WHERE brand_id=? AND jid=? ORDER BY at ASC, rowid ASC',
    ).all(brand, parsed).map(row => ({
      action: readChoice(row.action,
        ['bind', 'bind_existing', 'rebind', 'revoke', 'conflict_stale_consent', 'upgraded_transport'] as const,
        'consent alias audit action'),
      atMs: row.at,
    }));
  }

  /** A revoked consent-only alias must not bind; transport identities stand. */
  private consentBlocksBinding(brandId: string, jid: string, source: string): boolean {
    if (source !== 'consent_alias') return false;
    return this.consentRow(brandId, jid)?.state !== 'active';
  }

  resolve(input: { brandId: string; jid: string }): ContactIdentity | undefined {
    const brandId = validatedBrand(input.brandId);
    const { jid } = validatedJid(input.jid);
    return sqliteTransaction(this.db, 'deferred', () => {
      const row = this.alias(brandId, jid);
      return row ? this.result(row) : undefined;
    });
  }

  /**
   * #582: every direct JID (phone + LID) in the verified component containing
   * `jid`, sorted. Unknown JIDs return an empty list; group aliases never join
   * a direct component. Read-only: retrieval uses this to widen a contact's
   * sender set, never to assert identity the evidence does not carry.
   */
  componentAliases(brandId: string, jid: string): string[] {
    const brand = validatedBrand(brandId);
    let parsed: { jid: string; kind: AliasKind };
    try {
      parsed = validatedJid(jid);
    } catch {
      return [];
    }
    if (parsed.kind === 'group') return [];
    return sqliteTransaction(this.db, 'deferred', () => {
      const row = this.alias(brand, parsed.jid);
      if (!row) return [];
      const members = this.membersUnder(brand, row.contact_id);
      if (members.length === 0) return [];
      const placeholders = members.map(() => '?').join(',');
      const rows = this.db.prepare<unknown, string[]>(
        `SELECT jid FROM identity_aliases WHERE brand_id=? AND kind != 'group' AND contact_id IN (${placeholders}) ORDER BY jid ASC`,
      ).all(brand, ...members);
      return rows.map((value) => readSqliteText(readSqliteRow(value), 'jid'));
    });
  }

  /** Explicit provider proof of control of a direct phone JID, without inventing an alias. */
  verifyDirectIdentity(input: {brandId:string; jid:string; evidenceRef:string}): ContactIdentity {
    const brandId=validatedBrand(input.brandId), parsed=validatedJid(input.jid);
    if(parsed.kind!=='direct_phone'||typeof input.evidenceRef!=='string'||!EVIDENCE_REF.test(input.evidenceRef)
      ||this.verifyEvidence?.(Object.freeze({brandId,primaryJid:parsed.jid,relatedJid:parsed.jid,source:'provider_verified',evidenceRef:input.evidenceRef}))!==true)throw new IdentityEvidenceError();
    return this.atomic(()=>{
      const alias=this.alias(brandId,parsed.jid);
      if(!alias)throw new IdentityEvidenceError();
      const digest=createHash('sha256').update(input.evidenceRef).digest('hex');
      const prior=this.db.query('SELECT 1 FROM identity_direct_evidence WHERE brand_id=? AND jid=?').get(brandId,parsed.jid);
      if(!prior){
        this.db.query('INSERT INTO identity_direct_evidence(brand_id,jid,evidence_sha256,verified_at) VALUES (?,?,?,?)').run(brandId,parsed.jid,digest,timestamp(this.now));
        this.bumpVersions(brandId,this.membersUnder(brandId,alias.contact_id));
      }
      const current=this.alias(brandId,parsed.jid);
      if(!current)throw new IdentityEvidenceError();
      return this.result(current);
    });
  }

  /** A live provider mapping must not extend a component to another verified phone or LID. */
  hasConflictingProviderPair(brandId:string,phone:string,lid:string):boolean {
    const p=validatedJid(phone),l=validatedJid(lid);
    if(p.kind!=='direct_phone'||l.kind!=='direct_lid')return true;
    return sqliteTransaction(this.db,'deferred',()=>{
      const rows=this.db.query<{primary_jid:string;related_jid:string},[string,string,string,string,string]>(
        'SELECT primary_jid,related_jid FROM identity_merges WHERE brand_id=? AND active=1 AND (primary_jid IN (?,?) OR related_jid IN (?,?))'
      ).all(validatedBrand(brandId),p.jid,l.jid,p.jid,l.jid);
      return rows.some(row=>!(row.primary_jid===p.jid&&row.related_jid===l.jid)&&!(row.primary_jid===l.jid&&row.related_jid===p.jid));
    });
  }

  verifyAliasRelationship(input: IdentityEvidenceClaim): MergeDecision {
    const brandId = validatedBrand(input.brandId);
    const primaryJid = validatedJid(input.primaryJid).jid;
    const relatedJid = validatedJid(input.relatedJid).jid;
    if ((input.source !== 'owner_verified' && input.source !== 'provider_verified')
        || typeof input.evidenceRef !== 'string' || !EVIDENCE_REF.test(input.evidenceRef)
        || primaryJid === relatedJid) {
      throw new IdentityEvidenceError();
    }
    // Only an authenticated owner/provider adapter may approve this evidence.
    // An allowed source label and syntactically valid reference alone prove nothing.
    const claim = Object.freeze({
      brandId, primaryJid, relatedJid, source: input.source, evidenceRef: input.evidenceRef,
    });
    if (this.verifyEvidence?.(claim) !== true) throw new IdentityEvidenceError();

    return this.atomic(() => {
      const primary = this.alias(brandId, primaryJid);
      const related = this.alias(brandId, relatedJid);
      if (!primary || !related || primary.kind === 'group' || related.kind === 'group') {
        throw new IdentityEvidenceError();
      }
      const digest = createHash('sha256').update(input.evidenceRef).digest('hex');
      // This lookup includes undone evidence: redelivery cannot silently reverse
      // a deliberate owner undo. A fresh event must carry a fresh evidence reference.
      const existing = this.db.prepare<unknown, [string, string, string, string, string, string]>([
        'SELECT * FROM identity_merges WHERE brand_id=? AND evidence_sha256=?',
        'AND ((primary_jid=? AND related_jid=?) OR (primary_jid=? AND related_jid=?))',
        'ORDER BY verified_at DESC,id DESC LIMIT 1',
      ].join(' ')).get(brandId, digest, primaryJid, relatedJid, relatedJid, primaryJid);
      if (existing !== null) {
        const previous = readMergeRow(existing);
        return {
          id: previous.id,
          winnerContactId: this.root(brandId, primary.contact_id),
          created: false,
          verifiedAt: previous.verified_at,
        };
      }
      const affected = [...new Set([
        ...this.membersUnder(brandId, primary.contact_id),
        ...this.membersUnder(brandId, related.contact_id),
      ])];
      if (affected.length > MAX_COMPONENT_SIZE) {
        throw new RangeError('Verified identity component exceeds safe size');
      }
      const id = randomUUID();
      const at = timestamp(this.now);
      this.db.prepare([
        'INSERT INTO identity_merges',
        '(id,brand_id,primary_contact_id,related_contact_id,primary_jid,related_jid,',
        'verification_source,evidence_sha256,prior_source,prior_confidence,',
        'prior_verified_at,verified_at,active)',
        'VALUES (?,?,?,?,?,?,?,?,?,?,?,?,1)',
      ].join(' ')).run(
        id, brandId, primary.contact_id, related.contact_id, primaryJid, relatedJid,
        input.source, digest, related.source, related.confidence, related.verified_at, at,
      );
      this.bumpVersions(brandId, affected);
      const [firstJid, secondJid] = primaryJid <= relatedJid ? [primaryJid, relatedJid] : [relatedJid, primaryJid];
      this.db.prepare(
        "UPDATE identity_reviews SET state='verified',resolved_at=? WHERE brand_id=? AND first_jid=? AND second_jid=? AND state='pending'",
      ).run(at, brandId, firstJid, secondJid);
      return {
        id,
        winnerContactId: this.root(brandId, primary.contact_id),
        created: true,
        verifiedAt: at,
      };
    });
  }

  undoMerge(input: { brandId: string; decisionId: string }): boolean {
    const brandId = validatedBrand(input.brandId);
    if (typeof input.decisionId !== 'string' || !input.decisionId) return false;
    return this.atomic(() => {
      const existing = this.db.prepare<unknown, [string, string]>(
        'SELECT * FROM identity_merges WHERE brand_id=? AND id=? AND active=1',
      ).get(brandId, input.decisionId);
      if (existing === null) return false;
      const decision = readMergeRow(existing);
      const affected = this.membersUnder(brandId, decision.related_contact_id);
      this.db.prepare(
        'UPDATE identity_merges SET active=0,undone_at=? WHERE brand_id=? AND id=? AND active=1',
      ).run(timestamp(this.now), brandId, input.decisionId);
      // All aliases derive verification from live decisions; older independent
      // proofs survive undo and unsupported verification disappears immediately.
      this.bumpVersions(brandId, affected);
      if (this.root(brandId, decision.primary_contact_id)
          !== this.root(brandId, decision.related_contact_id)) {
        const [firstJid, secondJid] =
          decision.primary_jid <= decision.related_jid
            ? [decision.primary_jid, decision.related_jid]
            : [decision.related_jid, decision.primary_jid];
        this.db.prepare(
          "UPDATE identity_reviews SET state='pending',resolved_at=NULL WHERE brand_id=? AND first_jid=? AND second_jid=? AND state='verified'",
        ).run(brandId, firstJid, secondJid);
      }
      return true;
    });
  }

  /** A JSON-serializable immutable recipient reference for the durable send ledger. */
  bindRecipient(input: { brandId: string; jid: string }): RecipientBinding {
    const identity = this.resolve(input);
    if (!identity || identity.kind !== 'direct'
        || this.consentBlocksBinding(identity.brandId, identity.jid, identity.source)) {
      throw new RecipientBindingChangedError();
    }
    return Object.freeze({
      brandId: identity.brandId,
      jid: identity.jid,
      aliasId: identity.aliasId,
      rawContactId: identity.rawContactId,
      contactId: identity.contactId,
      identityVersion: identity.version,
    });
  }

  /** Must be called immediately before any WhatsApp network attempt. */
  revalidateRecipient(binding: RecipientBinding): string {
    try {
      if (!binding || !Number.isSafeInteger(binding.identityVersion)
          || binding.identityVersion < 1
          || typeof binding.aliasId !== 'string'
          || typeof binding.rawContactId !== 'string'
          || typeof binding.contactId !== 'string') {
        throw new RecipientBindingChangedError();
      }
      const identity = this.resolve({ brandId: binding.brandId, jid: binding.jid });
      if (!identity || identity.kind !== 'direct'
          || this.consentBlocksBinding(identity.brandId, identity.jid, identity.source)
          || identity.aliasId !== binding.aliasId
          || identity.rawContactId !== binding.rawContactId
          || identity.contactId !== binding.contactId
          || identity.version !== binding.identityVersion) {
        throw new RecipientBindingChangedError();
      }
      return identity.jid;
    } catch {
      throw new RecipientBindingChangedError();
    }
  }

  queueReview(input: {
    brandId: string;
    firstJid: string;
    secondJid: string;
    reason: ReviewReason;
  }): IdentityReview {
    const brandId = validatedBrand(input.brandId);
    const { jid: a, kind: aKind } = validatedJid(input.firstJid);
    const { jid: b, kind: bKind } = validatedJid(input.secondJid);
    if (!REVIEW_REASONS.has(input.reason)
        || aKind === 'group' || bKind === 'group' || a === b) {
      throw new IdentityEvidenceError();
    }
    return this.atomic(() => {
      const first = this.alias(brandId, a);
      const second = this.alias(brandId, b);
      if (!first || !second || this.root(brandId, first.contact_id) === this.root(brandId, second.contact_id)) {
        throw new IdentityEvidenceError();
      }
      const [firstJid, secondJid] = a <= b ? [a, b] : [b, a];
      const previous = this.db.prepare<unknown, [string, string, string, string]>([
        'SELECT id,brand_id AS brandId,first_jid AS firstJid,second_jid AS secondJid,',
        'reason,state,created_at AS createdAt FROM identity_reviews',
        'WHERE brand_id=? AND first_jid=? AND second_jid=? AND state=?',
        'LIMIT 1',
      ].join(' ')).get(brandId, firstJid, secondJid, 'pending');
      if (previous) return decodeReview(previous);
      const id = randomUUID();
      const at = timestamp(this.now);
      this.db.prepare([
        'INSERT INTO identity_reviews(id,brand_id,first_jid,second_jid,reason,state,created_at)',
        'VALUES (?,?,?,?,?,?,?)',
      ].join(' ')).run(id, brandId, firstJid, secondJid, input.reason, 'pending', at);
      return { id, brandId, firstJid, secondJid, reason: input.reason, state: 'pending', createdAt: at };
    });
  }

  listPendingReviews(brandId: string): IdentityReview[] {
    const brand = validatedBrand(brandId);
    return this.db.prepare<unknown, [string, string]>([
      'SELECT id,brand_id AS brandId,first_jid AS firstJid,second_jid AS secondJid,',
      'reason,state,created_at AS createdAt FROM identity_reviews',
      'WHERE brand_id=? AND state=? ORDER BY created_at ASC,id ASC',
    ].join(' ')).all(brand, 'pending').map(decodeReview);
  }

  pendingReviewPage(
    brandId: string,
    input: { limit: number; after?: IdentityReviewCursor },
  ): { reviews: IdentityReview[]; next: IdentityReviewCursor | null } {
    const brand = validatedBrand(brandId);
    const { limit, after } = input;
    if (!Number.isInteger(limit) || limit < 1 || limit > IDENTITY_REVIEW_PAGE_LIMIT ||
        (after && !isIdentityReviewCursor(after))) throw new RangeError('Invalid identity review page');
    const filters = after ? 'AND (created_at, id) > (?, ?)' : '';
    const bindings: Array<string | number> = after ? [brand, after.createdAt, after.id, limit + 1] : [brand, limit + 1];
    const reviews = this.db.prepare<unknown, Array<string | number>>(
      `SELECT id,brand_id AS brandId,first_jid AS firstJid,second_jid AS secondJid,
       reason,state,created_at AS createdAt FROM identity_reviews
       WHERE brand_id=? AND state='pending' ${filters} ORDER BY created_at ASC,id ASC LIMIT ?`,
    ).all(...bindings).map(decodeReview);
    const hasMore = reviews.length > limit;
    const page = reviews.slice(0, limit);
    const last = hasMore ? page.at(-1) : undefined;
    return { reviews: page, next: last ? { createdAt: last.createdAt, id: last.id } : null };
  }

  dismissReview(input: { brandId: string; reviewId: string }): boolean {
    const brandId = validatedBrand(input.brandId);
    if (typeof input.reviewId !== 'string' || !input.reviewId) return false;
    return this.db.prepare(
      'UPDATE identity_reviews SET state=?,resolved_at=? WHERE brand_id=? AND id=? AND state=?',
    ).run('dismissed', timestamp(this.now), brandId, input.reviewId, 'pending').changes === 1;
  }

  close(): void {
    this.db.close();
  }
}