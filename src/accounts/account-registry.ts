/**
 * #217 (AC-22): isolated account instances and their registry.
 *
 * Decisions recorded on #217 (2026-12-22): identity A, data scoping A, registry A, sequencing A,
 * isolation unit B.
 * - Identity: every account gets a durable opaque ID (`acct_` + UUID) minted at creation. The
 *   WhatsApp JID or Meta phone number id is an attribute, never a key, so two accounts can carry
 *   the same JID and stay separate.
 * - Isolation unit: one process per account (the #505 ADR). The registry records which data and
 *   session directory each account process owns; directories are unique and never nested, so no
 *   account can reach another's files by construction. A supervisor comes only after #220's drills.
 * - Lifecycle: create, suspend, resume, then a two-phase delete (suspended → pending delete →
 *   deleted tombstone). Every transition is owner-authorized by the caller and lands in an
 *   append-only audit.
 * - Fail closed: `resolveForAttach` denies an unknown, suspended, pending-delete or deleted account
 *   with a typed reason, and the registry stays off until an owner points it at a directory.
 *
 * #218 (A on all six): an alias is a unique display name on the stable id, so a rename keeps the
 * id, data and session; an alias nobody holds now never silently points at another account. The
 * default account is explicit and persisted. When a request could mean more than one account, the
 * answer is a typed `account_selection_required` with the candidates, and no surface guesses.
 * Pairing takes a per-account lease: a second pair for the same account is refused while other
 * accounts may pair at the same time.
 *
 * The registry lives in its own SQLite file shared by the account processes, never in an account's
 * data directory. It holds no customer data: only account labels, transport mode and paths.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { isAbsolute, normalize, relative, sep } from 'node:path';
import type { Database } from 'bun:sqlite';
import { runMigrations } from '../persistence/sqlite/migrations';
import { sqliteTransaction } from '../domain/sqlite-values';

export type AccountTransport = 'baileys' | 'meta-cloud';
export type AccountStatus = 'active' | 'suspended' | 'pending_delete' | 'deleted';
export type AccountAuditAction = 'created' | 'suspended' | 'resumed' | 'delete_requested' | 'deleted' | 'renamed' | 'default_set' | 'pairing_started' | 'pairing_approved';

export interface AccountRecord {
  id: string;
  label: string;
  /** #218: unique display name (case-insensitive) that resolves to this id; null when unset. */
  alias: string | null;
  transport: AccountTransport;
  brandId: string;
  /** The WhatsApp JID or Meta phone number id this account serves. An attribute, never a key. */
  numberAttribute: string | null;
  dataDir: string;
  sessionDir: string;
  status: AccountStatus;
  statusReason: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface AccountAuditEntry {
  id: string;
  accountId: string;
  action: AccountAuditAction;
  actor: string;
  detail: string | null;
  at: number;
}

export interface NewAccount {
  label: string;
  alias?: string | null;
  transport: AccountTransport;
  brandId: string;
  numberAttribute?: string | null;
  dataDir: string;
  sessionDir: string;
}

export type AccountRefusal =
  | 'invalid_input' | 'account_not_found' | 'directory_in_use' | 'directory_overlap'
  | 'not_active' | 'not_suspended' | 'not_pending_delete' | 'deleted' | 'alias_taken' | 'pairing_in_progress' | 'pairing_not_approved';

export type AccountResult<T> = { ok: true; value: T } | { ok: false; refusal: AccountRefusal; detail?: string };

/** #218: the candidates a caller picks from when a request could mean more than one account. */
export interface AccountCandidate { id: string; alias: string | null; label: string; status: AccountStatus; isDefault: boolean }

export type AccountSelection =
  | { ok: true; account: AccountRecord }
  | { ok: false; outcome: 'account_selection_required'; reason: 'no_default' | 'unknown_selector' | 'alias_retired' | 'no_accounts'; candidates: AccountCandidate[] };

export type AttachDecision =
  | { allowed: true; account: AccountRecord }
  | { allowed: false; reason: 'unknown_account' | 'suspended' | 'pending_delete' | 'deleted' };

const ACCOUNT_ID = /^acct_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ACTOR = /^[a-z][a-z0-9_-]{0,31}$/;
const BRAND = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
// A JID (digits@s.whatsapp.net) or a Meta phone number id (digits). Nothing else is accepted.
const NUMBER_ATTRIBUTE = /^(?:\d{5,20}(?::\d{1,3})?@s\.whatsapp\.net|\d{5,20})$/;
const MAX_LABEL = 80;
const MAX_REASON = 500;
const MAX_PATH = 1024;
const TRANSPORTS: readonly AccountTransport[] = ['baileys', 'meta-cloud'];
const STATUSES: readonly AccountStatus[] = ['active', 'suspended', 'pending_delete', 'deleted'];
const ACTIONS: readonly AccountAuditAction[] = ['created', 'suspended', 'resumed', 'delete_requested', 'deleted', 'renamed', 'default_set', 'pairing_started', 'pairing_approved'];
const MAX_GRANT_TTL_MS = 60 * 60_000;
const ALIAS = /^[A-Za-z0-9][A-Za-z0-9_-]{1,39}$/;
const HOLDER = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}$/;
const MAX_PAIRING_TTL_MS = 15 * 60_000;
const DEFAULT_KEY = 'default_account_id';
const ACTION_CHECK_V2 = "action IN ('created', 'suspended', 'resumed', 'delete_requested', 'deleted', 'renamed', 'default_set', 'pairing_started')";
const ACTION_CHECK_V3 = "action IN ('created', 'suspended', 'resumed', 'delete_requested', 'deleted', 'renamed', 'default_set', 'pairing_started', 'pairing_approved')";

/** Rebuild the append-only audit under a new action check, keeping every row in order. */
function rebuildAudit(db: Database, actionCheck: string): void {
  db.run(`CREATE TABLE account_audit_v2 (
    id TEXT PRIMARY KEY, account_id TEXT NOT NULL, action TEXT NOT NULL CHECK (${actionCheck}),
    actor TEXT NOT NULL, detail TEXT, at INTEGER NOT NULL)`);
  db.run('INSERT INTO account_audit_v2 (id, account_id, action, actor, detail, at) SELECT id, account_id, action, actor, detail, at FROM account_audit ORDER BY rowid');
  db.run('DROP TRIGGER IF EXISTS account_audit_no_update');
  db.run('DROP TRIGGER IF EXISTS account_audit_no_delete');
  db.run('DROP TABLE account_audit');
  db.run('ALTER TABLE account_audit_v2 RENAME TO account_audit');
  db.run('CREATE INDEX IF NOT EXISTS idx_account_audit_account ON account_audit(account_id, at)');
  db.run(`CREATE TRIGGER IF NOT EXISTS account_audit_no_update BEFORE UPDATE ON account_audit
    BEGIN SELECT RAISE(ABORT, 'account_audit is append-only'); END`);
  db.run(`CREATE TRIGGER IF NOT EXISTS account_audit_no_delete BEFORE DELETE ON account_audit
    BEGIN SELECT RAISE(ABORT, 'account_audit is append-only'); END`);
}

export const isAccountId = (value: unknown): value is string => typeof value === 'string' && ACCOUNT_ID.test(value);
const isTransport = (value: unknown): value is AccountTransport => TRANSPORTS.some(t => t === value);
const isStatus = (value: unknown): value is AccountStatus => STATUSES.some(s => s === value);
const isAction = (value: unknown): value is AccountAuditAction => ACTIONS.some(a => a === value);
// Control characters are refused in every stored string; a label is shown in the dashboard.
const CONTROL = /\p{Cc}/u;
const hasControl = (value: string) => CONTROL.test(value);

interface AccountRow {
  id: string;
  label: string;
  alias: string | null;
  transport: string;
  brand_id: string;
  number_attribute: string | null;
  data_dir: string;
  session_dir: string;
  status: string;
  status_reason: string | null;
  created_at: number;
  updated_at: number;
}

interface AuditRow { id: string; account_id: string; action: string; actor: string; detail: string | null; at: number }

function recordOf(row: AccountRow): AccountRecord | undefined {
  if (!isTransport(row.transport) || !isStatus(row.status)) return undefined;
  return {
    id: row.id, label: row.label, alias: row.alias ?? null, transport: row.transport, brandId: row.brand_id, numberAttribute: row.number_attribute,
    dataDir: row.data_dir, sessionDir: row.session_dir, status: row.status, statusReason: row.status_reason,
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

/** An absolute, normalized directory path without a trailing separator, or undefined. */
export function canonicalDir(path: unknown): string | undefined {
  if (typeof path !== 'string' || path.length === 0 || path.length > MAX_PATH || hasControl(path) || !isAbsolute(path)) return undefined;
  const normalized = normalize(path);
  return normalized.length > 1 && normalized.endsWith(sep) ? normalized.slice(0, -1) : normalized;
}

/** True when `a` and `b` are the same directory or one contains the other. */
/**
 * The directory as the filesystem resolves it, so a symlink cannot make two accounts share a
 * tree. A directory that does not exist yet is compared as written.
 */
export function resolvedDir(path: string): string {
  try {
    return existsSync(path) ? (canonicalDir(realpathSync(path)) ?? path) : path;
  } catch {
    return path;
  }
}

const insideRelative = (rel: string) => rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));

export function dirsOverlap(a: string, b: string): boolean {
  return insideRelative(relative(a, b)) || insideRelative(relative(b, a));
}

const ok = <T>(value: T): AccountResult<T> => ({ ok: true, value });
const refuse = <T>(refusal: AccountRefusal, detail?: string): AccountResult<T> => (detail ? { ok: false, refusal, detail } : { ok: false, refusal });

/** #866: the reads a migration plan needs, from a registry it must not change. */
export type AccountRegistryReader = Pick<AccountRegistry, 'get' | 'findByNumber'>;

export class AccountRegistry {
  /** `migrate: false` reads the database as it is, for a read-only view (#866). */
  constructor(private readonly db: Database, private readonly registryDir?: string, options: { migrate?: boolean } = {}) {
    if (options.migrate === false) return;
    runMigrations(db, 'accounts.registry', [{ version: 1, name: 'baseline', up: () => {
      db.run(`
        CREATE TABLE IF NOT EXISTS account_instances (
          id TEXT PRIMARY KEY CHECK (id LIKE 'acct_%'),
          label TEXT NOT NULL,
          transport TEXT NOT NULL CHECK (transport IN ('baileys', 'meta-cloud')),
          brand_id TEXT NOT NULL,
          number_attribute TEXT,
          data_dir TEXT NOT NULL,
          session_dir TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('active', 'suspended', 'pending_delete', 'deleted')),
          status_reason TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )
      `);
      // A directory belongs to one live account; a deleted tombstone releases it.
      db.run(`CREATE UNIQUE INDEX IF NOT EXISTS idx_account_instances_data_dir ON account_instances(data_dir) WHERE status <> 'deleted'`);
      db.run(`CREATE UNIQUE INDEX IF NOT EXISTS idx_account_instances_session_dir ON account_instances(session_dir) WHERE status <> 'deleted'`);
      db.run(`
        CREATE TABLE IF NOT EXISTS account_audit (
          id TEXT PRIMARY KEY,
          account_id TEXT NOT NULL,
          action TEXT NOT NULL CHECK (action IN ('created', 'suspended', 'resumed', 'delete_requested', 'deleted')),
          actor TEXT NOT NULL,
          detail TEXT,
          at INTEGER NOT NULL
        )
      `);
      db.run('CREATE INDEX IF NOT EXISTS idx_account_audit_account ON account_audit(account_id, at)');
      db.run(`CREATE TRIGGER IF NOT EXISTS account_audit_no_update BEFORE UPDATE ON account_audit
        BEGIN SELECT RAISE(ABORT, 'account_audit is append-only'); END`);
      db.run(`CREATE TRIGGER IF NOT EXISTS account_audit_no_delete BEFORE DELETE ON account_audit
        BEGIN SELECT RAISE(ABORT, 'account_audit is append-only'); END`);
    } }, { version: 2, name: 'aliases-default-pairing', up: () => {
      // #218: alias, explicit default, per-account pairing lease, retired aliases.
      db.run('ALTER TABLE account_instances ADD COLUMN alias TEXT');
      db.run(`CREATE UNIQUE INDEX IF NOT EXISTS idx_account_instances_alias ON account_instances(lower(alias)) WHERE alias IS NOT NULL AND status <> 'deleted'`);
      db.run('CREATE TABLE IF NOT EXISTS account_alias_history (alias_key TEXT NOT NULL, account_id TEXT NOT NULL, retired_at INTEGER NOT NULL)');
      db.run('CREATE INDEX IF NOT EXISTS idx_account_alias_history_key ON account_alias_history(alias_key)');
      db.run('CREATE TABLE IF NOT EXISTS account_registry_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
      db.run(`CREATE TABLE IF NOT EXISTS account_pairing_leases (
        account_id TEXT PRIMARY KEY, holder TEXT NOT NULL, started_at INTEGER NOT NULL, expires_at INTEGER NOT NULL)`);
      // The audit keeps every row, in order, under a check that also allows the new actions.
      rebuildAudit(db, ACTION_CHECK_V2);
      // A single existing account becomes the explicit default, so its behaviour does not change.
      const live = db.query<{ id: string }, []>("SELECT id FROM account_instances WHERE status <> 'deleted'").all();
      if (live.length === 1 && live[0]) db.query('INSERT OR IGNORE INTO account_registry_settings (key, value) VALUES (?, ?)').run(DEFAULT_KEY, live[0].id);
    } }, { version: 3, name: 'pairing-grants', up: () => {
      // #220: live pairing needs an owner-approved, expiring grant for that account.
      db.run(`CREATE TABLE IF NOT EXISTS account_pairing_grants (
        account_id TEXT PRIMARY KEY, approved_by TEXT NOT NULL, approved_at INTEGER NOT NULL, expires_at INTEGER NOT NULL)`);
      rebuildAudit(db, ACTION_CHECK_V3);
    } }]);
  }

  /** Mint a new account with its own data and session directory. */
  create(input: NewAccount, actor: string, now: number): AccountResult<AccountRecord> {
    const label = typeof input.label === 'string' ? input.label.trim() : '';
    const dataDir = canonicalDir(input.dataDir);
    const sessionDir = canonicalDir(input.sessionDir);
    const numberAttribute = input.numberAttribute ?? null;
    const alias = input.alias ?? null;
    if (alias !== null && (typeof alias !== 'string' || !ALIAS.test(alias))) return refuse('invalid_input');
    if (!ACTOR.test(actor) || !label || label.length > MAX_LABEL || hasControl(label) || !isTransport(input.transport)
      || typeof input.brandId !== 'string' || !BRAND.test(input.brandId) || !dataDir || !sessionDir || !Number.isSafeInteger(now)
      || (numberAttribute !== null && (typeof numberAttribute !== 'string' || !NUMBER_ATTRIBUTE.test(numberAttribute)))) {
      return refuse('invalid_input');
    }
    // The session directory may sit inside the account's data directory, never the other way round.
    if (dataDir === sessionDir || (dirsOverlap(dataDir, sessionDir) && !sessionDir.startsWith(dataDir + sep))) return refuse('directory_overlap', 'data_session');
    const registryDir = canonicalDir(this.registryDir);
    if (registryDir && (dirsOverlap(registryDir, dataDir) || dirsOverlap(registryDir, sessionDir))) return refuse('directory_overlap', 'registry');
    return sqliteTransaction(this.db, 'immediate', () => {
      for (const other of this.live()) {
        for (const mine of [dataDir, sessionDir]) {
          for (const theirs of [other.dataDir, other.sessionDir]) {
            if (mine === theirs) return refuse<AccountRecord>('directory_in_use');
            if (dirsOverlap(mine, theirs) || dirsOverlap(resolvedDir(mine), resolvedDir(theirs))) return refuse<AccountRecord>('directory_overlap', 'other_account');
          }
        }
      }
      if (alias !== null && (this.aliasHolder(alias) || this.aliasRetiredByOther(alias, undefined))) return refuse<AccountRecord>('alias_taken');
      const id = `acct_${randomUUID()}`;
      this.db.query(`INSERT INTO account_instances (id, label, alias, transport, brand_id, number_attribute, data_dir, session_dir, status, status_reason, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL, ?, ?)`).run(id, label, alias, input.transport, input.brandId, numberAttribute, dataDir, sessionDir, now, now);
      this.audit(id, 'created', actor, alias, now);
      // The only live account becomes the explicit default; with others alive, nobody takes it implicitly.
      if (this.defaultAccountId() === undefined && this.live().length === 1) {
        this.writeDefault(id);
        this.audit(id, 'default_set', actor, null, now);
      }
      const created = this.get(id);
      return created ? ok(created) : refuse<AccountRecord>('account_not_found');
    });
  }

  /** Stop an active account: its process may no longer attach or act. */
  suspend(id: string, actor: string, reason: string, now: number): AccountResult<AccountRecord> {
    const trimmed = typeof reason === 'string' ? reason.trim() : '';
    if (!trimmed || trimmed.length > MAX_REASON || hasControl(trimmed)) return refuse('invalid_input');
    return this.transition(id, actor, now, ['active'], 'not_active', 'suspended', trimmed, 'suspended');
  }

  resume(id: string, actor: string, now: number): AccountResult<AccountRecord> {
    return this.transition(id, actor, now, ['suspended'], 'not_suspended', 'active', null, 'resumed');
  }

  /** Phase one of delete: only a suspended account can be marked for deletion, and it can still be resumed by an operator restoring the row. */
  requestDelete(id: string, actor: string, now: number): AccountResult<AccountRecord> {
    return this.transition(id, actor, now, ['suspended'], 'not_suspended', 'pending_delete', null, 'delete_requested');
  }

  /**
   * Phase two of delete: record the tombstone once the caller has purged the account's own data
   * and session directories (and nothing else). The directories are released for reuse.
   */
  confirmDeleted(id: string, actor: string, now: number): AccountResult<AccountRecord> {
    // The tombstone and its cleanup commit together, so the default, lease and alias history never lag.
    return this.transition(id, actor, now, ['pending_delete'], 'not_pending_delete', 'deleted', null, 'deleted', (record) => {
      if (this.defaultAccountId() === id) this.db.query('DELETE FROM account_registry_settings WHERE key = ?').run(DEFAULT_KEY);
      this.db.query('DELETE FROM account_pairing_leases WHERE account_id = ?').run(id);
      this.db.query('DELETE FROM account_pairing_grants WHERE account_id = ?').run(id);
      if (record.alias) this.retireAlias(record.alias, id, now);
    });
  }

  /** #218: change the alias only; the id, data and session stay. The old alias is retired. */
  rename(id: string, alias: string, actor: string, now: number): AccountResult<AccountRecord> {
    if (typeof alias !== 'string' || !ALIAS.test(alias) || !ACTOR.test(actor) || !Number.isSafeInteger(now)) return refuse('invalid_input');
    return sqliteTransaction(this.db, 'immediate', () => {
      const current = this.get(id);
      if (!current) return refuse<AccountRecord>('account_not_found');
      if (current.status === 'deleted') return refuse<AccountRecord>('deleted');
      const holder = this.aliasHolder(alias);
      // A retired alias stays with the account that held it, so it can never point somewhere new.
      if ((holder && holder !== id) || this.aliasRetiredByOther(alias, id)) return refuse<AccountRecord>('alias_taken');
      if (current.alias && current.alias.toLowerCase() !== alias.toLowerCase()) this.retireAlias(current.alias, id, now);
      this.db.query('UPDATE account_instances SET alias = ?, updated_at = ? WHERE id = ?').run(alias, now, id);
      this.audit(id, 'renamed', actor, `${current.alias ?? ''} -> ${alias}`, now);
      const updated = this.get(id);
      return updated ? ok(updated) : refuse<AccountRecord>('account_not_found');
    });
  }

  /** #218: the owner picks the default explicitly; only an active account can be it. */
  setDefault(id: string, actor: string, now: number): AccountResult<AccountRecord> {
    if (!ACTOR.test(actor) || !Number.isSafeInteger(now)) return refuse('invalid_input');
    return sqliteTransaction(this.db, 'immediate', () => {
      const current = this.get(id);
      if (!current) return refuse<AccountRecord>('account_not_found');
      if (current.status === 'deleted') return refuse<AccountRecord>('deleted');
      if (current.status !== 'active') return refuse<AccountRecord>('not_active');
      this.writeDefault(id);
      this.audit(id, 'default_set', actor, null, now);
      return ok(current);
    });
  }

  defaultAccountId(): string | undefined {
    const row = this.db.query<{ value: string }, [string]>('SELECT value FROM account_registry_settings WHERE key = ?').get(DEFAULT_KEY);
    return row && isAccountId(row.value) ? row.value : undefined;
  }

  /**
   * #218: resolve an id or alias, or the default when no selector is given. Anything that could
   * mean more than one account, or no account, comes back as `account_selection_required` with the
   * candidates; nothing is guessed. Status is reported, not judged: attaching still goes through
   * `resolveForAttach`.
   */
  resolveSelector(selector?: string): AccountSelection {
    const pick = (reason: 'no_default' | 'unknown_selector' | 'alias_retired' | 'no_accounts'): AccountSelection => ({
      ok: false, outcome: 'account_selection_required', reason, candidates: this.candidates(),
    });
    const wanted = typeof selector === 'string' ? selector.trim() : '';
    if (!wanted) {
      const id = this.defaultAccountId();
      const account = id ? this.get(id) : undefined;
      if (account && account.status !== 'deleted') return { ok: true, account };
      return pick(this.list().length === 0 ? 'no_accounts' : 'no_default');
    }
    if (ACCOUNT_ID.test(wanted)) {
      const account = this.get(wanted);
      return account && account.status !== 'deleted' ? { ok: true, account } : pick('unknown_selector');
    }
    if (!ALIAS.test(wanted)) return pick('unknown_selector');
    const holder = this.aliasHolder(wanted);
    const account = holder ? this.get(holder) : undefined;
    if (account) return { ok: true, account };
    const retired = this.db.query<{ n: number }, [string]>('SELECT COUNT(*) AS n FROM account_alias_history WHERE alias_key = ?').get(wanted.toLowerCase());
    return pick((retired?.n ?? 0) > 0 ? 'alias_retired' : 'unknown_selector');
  }

  /**
   * #218: take the per-account pairing lease. The same holder renews it; another holder is refused
   * while it lasts; other accounts pair independently. Only an active account may pair.
   */
  beginPairing(id: string, holder: string, now: number, ttlMs: number): AccountResult<{ accountId: string; holder: string; expiresAt: number }> {
    if (!HOLDER.test(holder) || !Number.isSafeInteger(now) || !Number.isSafeInteger(ttlMs) || ttlMs < 1_000 || ttlMs > MAX_PAIRING_TTL_MS) return refuse('invalid_input');
    return sqliteTransaction(this.db, 'immediate', () => {
      const decision = this.resolveForAttach(id);
      if (!decision.allowed) return refuse<{ accountId: string; holder: string; expiresAt: number }>(decision.reason === 'unknown_account' ? 'account_not_found' : decision.reason === 'deleted' ? 'deleted' : 'not_active');
      const lease = this.db.query<{ holder: string; expires_at: number }, [string]>('SELECT holder, expires_at FROM account_pairing_leases WHERE account_id = ?').get(id);
      if (lease && lease.holder !== holder && lease.expires_at > now) return refuse<{ accountId: string; holder: string; expiresAt: number }>('pairing_in_progress');
      const renewing = lease !== null && lease.holder === holder && lease.expires_at > now;
      // #220: a new pairing needs the owner's unexpired grant, and one grant starts one pairing.
      if (!renewing) {
        const grant = this.db.query<{ expires_at: number }, [string]>('SELECT expires_at FROM account_pairing_grants WHERE account_id = ?').get(id);
        if (!grant || grant.expires_at <= now) return refuse<{ accountId: string; holder: string; expiresAt: number }>('pairing_not_approved');
        this.db.query('DELETE FROM account_pairing_grants WHERE account_id = ?').run(id);
      }
      const expiresAt = now + ttlMs;
      this.db.query(`INSERT INTO account_pairing_leases (account_id, holder, started_at, expires_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(account_id) DO UPDATE SET holder = excluded.holder, started_at = excluded.started_at, expires_at = excluded.expires_at`).run(id, holder, now, expiresAt);
      if (!renewing) this.audit(id, 'pairing_started', 'owner', holder, now);
      return ok({ accountId: id, holder, expiresAt });
    });
  }

  /**
   * #220: the owner approves one live pairing for an active account, valid until it expires. The
   * approval is audited; pairing without one is refused.
   */
  grantPairing(id: string, actor: string, now: number, ttlMs: number): AccountResult<{ accountId: string; expiresAt: number }> {
    if (!ACTOR.test(actor) || !Number.isSafeInteger(now) || !Number.isSafeInteger(ttlMs) || ttlMs < 60_000 || ttlMs > MAX_GRANT_TTL_MS) return refuse('invalid_input');
    return sqliteTransaction(this.db, 'immediate', () => {
      const decision = this.resolveForAttach(id);
      if (!decision.allowed) return refuse<{ accountId: string; expiresAt: number }>(decision.reason === 'unknown_account' ? 'account_not_found' : decision.reason === 'deleted' ? 'deleted' : 'not_active');
      const expiresAt = now + ttlMs;
      this.db.query(`INSERT INTO account_pairing_grants (account_id, approved_by, approved_at, expires_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(account_id) DO UPDATE SET approved_by = excluded.approved_by, approved_at = excluded.approved_at, expires_at = excluded.expires_at`).run(id, actor, now, expiresAt);
      this.audit(id, 'pairing_approved', actor, `until ${expiresAt}`, now);
      return ok({ accountId: id, expiresAt });
    });
  }

  /** Release the pairing lease, only for the holder that took it. */
  endPairing(id: string, holder: string): boolean {
    if (!isAccountId(id) || !HOLDER.test(holder)) return false;
    return this.db.query('DELETE FROM account_pairing_leases WHERE account_id = ? AND holder = ?').run(id, holder).changes > 0;
  }

  /** Fail closed: only an active, known account may attach a socket or run work. */
  resolveForAttach(id: unknown): AttachDecision {
    const account = isAccountId(id) ? this.get(id) : undefined;
    if (!account) return { allowed: false, reason: 'unknown_account' };
    if (account.status === 'active') return { allowed: true, account };
    return { allowed: false, reason: account.status };
  }

  get(id: string): AccountRecord | undefined {
    if (!isAccountId(id)) return undefined;
    const row = this.db.query<AccountRow, [string]>('SELECT * FROM account_instances WHERE id = ?').get(id);
    return row ? recordOf(row) : undefined;
  }

  /** Every account, newest first; deleted tombstones only when asked. */
  list(includeDeleted = false): AccountRecord[] {
    const rows = this.db.query<AccountRow, []>(`SELECT * FROM account_instances ${includeDeleted ? '' : "WHERE status <> 'deleted'"} ORDER BY created_at DESC, id`).all();
    return rows.map(recordOf).filter((record): record is AccountRecord => record !== undefined);
  }

  /** Accounts that serve this JID or phone number id. More than one is allowed by design. */
  findByNumber(numberAttribute: string): AccountRecord[] {
    if (!NUMBER_ATTRIBUTE.test(numberAttribute)) return [];
    const rows = this.db.query<AccountRow, [string]>(`SELECT * FROM account_instances WHERE number_attribute = ? AND status <> 'deleted' ORDER BY created_at, id`).all(numberAttribute);
    return rows.map(recordOf).filter((record): record is AccountRecord => record !== undefined);
  }

  auditTrail(id: string): AccountAuditEntry[] {
    if (!isAccountId(id)) return [];
    return this.db.query<AuditRow, [string]>('SELECT * FROM account_audit WHERE account_id = ? ORDER BY at, rowid').all(id)
      .flatMap(row => (isAction(row.action) ? [{ id: row.id, accountId: row.account_id, action: row.action, actor: row.actor, detail: row.detail, at: row.at }] : []));
  }

  private live(): AccountRecord[] {
    return this.list(false);
  }

  private candidates(): AccountCandidate[] {
    const defaultId = this.defaultAccountId();
    return this.list().map(account => ({ id: account.id, alias: account.alias, label: account.label, status: account.status, isDefault: account.id === defaultId }));
  }

  private aliasHolder(alias: string): string | undefined {
    return this.db.query<{ id: string }, [string]>(`SELECT id FROM account_instances WHERE lower(alias) = ? AND status <> 'deleted'`).get(alias.toLowerCase())?.id;
  }

  /** True when another account (or, with no id, any account) once held this alias. */
  private aliasRetiredByOther(alias: string, id: string | undefined): boolean {
    const row = this.db.query<{ n: number }, [string, string]>('SELECT COUNT(*) AS n FROM account_alias_history WHERE alias_key = ? AND account_id <> ?')
      .get(alias.toLowerCase(), id ?? '');
    return (row?.n ?? 0) > 0;
  }

  private retireAlias(alias: string, accountId: string, now: number): void {
    this.db.query('INSERT INTO account_alias_history (alias_key, account_id, retired_at) VALUES (?, ?, ?)').run(alias.toLowerCase(), accountId, now);
  }

  private writeDefault(id: string): void {
    this.db.query(`INSERT INTO account_registry_settings (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(DEFAULT_KEY, id);
  }

  private transition(id: string, actor: string, now: number, from: readonly AccountStatus[], wrongState: AccountRefusal,
    to: AccountStatus, reason: string | null, action: AccountAuditAction, inSameTransaction?: (record: AccountRecord) => void): AccountResult<AccountRecord> {
    if (!ACTOR.test(actor) || !Number.isSafeInteger(now)) return refuse('invalid_input');
    return sqliteTransaction(this.db, 'immediate', () => {
      const current = this.get(id);
      if (!current) return refuse<AccountRecord>('account_not_found');
      if (current.status === 'deleted') return refuse<AccountRecord>('deleted');
      if (!from.includes(current.status)) return refuse<AccountRecord>(wrongState);
      this.db.query('UPDATE account_instances SET status = ?, status_reason = ?, updated_at = ? WHERE id = ?').run(to, reason, now, id);
      this.audit(id, action, actor, reason, now);
      const updated = this.get(id);
      if (updated) inSameTransaction?.(updated);
      return updated ? ok(updated) : refuse<AccountRecord>('account_not_found');
    });
  }

  private audit(accountId: string, action: AccountAuditAction, actor: string, detail: string | null, at: number): void {
    this.db.query('INSERT INTO account_audit (id, account_id, action, actor, detail, at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(randomUUID(), accountId, action, actor, detail, at);
  }
}
