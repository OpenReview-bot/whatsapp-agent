import type { Database } from 'bun:sqlite';
import { migrateOwnedDatabase } from '../persistence/sqlite/migrations';

/**
 * Schema of the contact directory database (split out of contact-directory.ts for #270).
 * ContactDirectory runs migrateContactDirectorySchema once when it opens.
 */
export function migrateContactDirectorySchema(database: Database): void {
  migrateOwnedDatabase(database, 'identity.contacts', [{ version: 1, name: 'baseline', up: (db) => {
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
}


