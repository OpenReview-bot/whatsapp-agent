/**
 * #223: approve, activate, revoke and roll back an exact integration revision.
 *
 * Decisions recorded on #223 (A on all seven):
 * 1. Approval binds the manifest digest; activation also binds the risk-review digest.
 * 2. Approval is an owner-session act behind a principal-ready seam (`actor` is a typed label).
 * 3. Activation needs that approval, a passed #222 sandbox verification of the same digest, and a
 *    risk review with no blocking finding.
 * 4. Revocation is terminal and is checked on every execution (`resolveExecutableTool`).
 * 5. Rollback is manual, to the last approved revision that is not revoked.
 * 6. Capability publication happens in the same transaction as activation.
 * 7. Every row carries a scope column from day one, and every act lands in an append-only audit.
 *
 * Nothing here calls an integration. It decides which exact revision may run.
 */
import { randomUUID } from 'node:crypto';
import type { Database } from 'bun:sqlite';
import { runMigrations } from '../persistence/sqlite/migrations';
import { sqliteTransaction } from '../domain/sqlite-values';
import { manifestDigest, type ToolEffect } from './manifest';
import type { IntegrationDraftStore, StoredIntegrationDraft } from './manifest-drafts';

export const DEFAULT_INTEGRATION_SCOPE = 'default';
const ACTOR = /^[a-z][a-z0-9_-]{0,31}$/;
const SCOPE = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const MAX_REASON = 500;

export type RevisionState = 'approved' | 'active' | 'inactive' | 'revoked';
export type AuditAction = 'approved' | 'activated' | 'deactivated' | 'revoked' | 'rolled_back';

export interface IntegrationRevision {
  draftId: string;
  scopeId: string;
  integrationId: string;
  revision: number;
  state: RevisionState;
  manifestDigest: string;
  riskDigest: string;
  approvedBy: string;
  approvedAt: number;
  activatedAt: number | null;
  revokedAt: number | null;
  revokeReason: string | null;
}

export interface PublishedTool {
  scopeId: string;
  integrationId: string;
  toolName: string;
  effect: ToolEffect;
  draftId: string;
  manifestDigest: string;
}

export interface IntegrationAuditEntry {
  id: string;
  scopeId: string;
  integrationId: string;
  draftId: string;
  action: AuditAction;
  actor: string;
  manifestDigest: string;
  detail: string | null;
  at: number;
}

export type LifecycleRefusal =
  | 'draft_not_found' | 'draft_superseded' | 'already_approved' | 'not_approved' | 'digest_changed'
  | 'risk_changed' | 'risk_blocking' | 'verification_missing' | 'verification_failed' | 'revoked'
  | 'already_active' | 'not_active' | 'no_rollback_target' | 'invalid_input';

export type LifecycleResult<T> = { ok: true; value: T } | { ok: false; refusal: LifecycleRefusal };

export type ExecutionDecision =
  | { allowed: true; tool: PublishedTool }
  | { allowed: false; reason: 'not_published' | 'revoked' | 'digest_mismatch' };

interface RevisionRow {
  draft_id: string;
  scope_id: string;
  integration_id: string;
  revision: number;
  state: string;
  manifest_digest: string;
  risk_digest: string;
  approved_by: string;
  approved_at: number;
  activated_at: number | null;
  revoked_at: number | null;
  revoke_reason: string | null;
}

const STATES: readonly RevisionState[] = ['approved', 'active', 'inactive', 'revoked'];
const isState = (value: string): value is RevisionState => STATES.some(state => state === value);
const EFFECTS: readonly ToolEffect[] = ['read', 'write', 'destructive'];
const isEffect = (value: string): value is ToolEffect => EFFECTS.some(effect => effect === value);
const ACTIONS: readonly AuditAction[] = ['approved', 'activated', 'deactivated', 'revoked', 'rolled_back'];
const isAction = (value: string): value is AuditAction => ACTIONS.some(action => action === value);

function revisionOf(row: RevisionRow): IntegrationRevision | undefined {
  if (!isState(row.state)) return undefined;
  return {
    draftId: row.draft_id, scopeId: row.scope_id, integrationId: row.integration_id, revision: row.revision,
    state: row.state, manifestDigest: row.manifest_digest, riskDigest: row.risk_digest, approvedBy: row.approved_by,
    approvedAt: row.approved_at, activatedAt: row.activated_at, revokedAt: row.revoked_at, revokeReason: row.revoke_reason,
  };
}

/** The digest activation binds: the risk review exactly as stored with the draft. */
export const riskDigestOf = (draft: StoredIntegrationDraft): string => manifestDigest(draft.risk);

const ok = <T>(value: T): LifecycleResult<T> => ({ ok: true, value });
const refuse = <T>(refusal: LifecycleRefusal): LifecycleResult<T> => ({ ok: false, refusal });

export class IntegrationLifecycleStore {
  constructor(private readonly db: Database, private readonly drafts: IntegrationDraftStore) {
    runMigrations(db, 'integrations.lifecycle', [{ version: 1, name: 'baseline', up: () => {
      db.run(`
        CREATE TABLE IF NOT EXISTS integration_revisions (
          draft_id TEXT PRIMARY KEY,
          scope_id TEXT NOT NULL,
          integration_id TEXT NOT NULL,
          revision INTEGER NOT NULL CHECK (revision >= 1),
          state TEXT NOT NULL CHECK (state IN ('approved', 'active', 'inactive', 'revoked')),
          manifest_digest TEXT NOT NULL CHECK (length(manifest_digest) = 64),
          risk_digest TEXT NOT NULL CHECK (length(risk_digest) = 64),
          approved_by TEXT NOT NULL,
          approved_at INTEGER NOT NULL,
          activated_at INTEGER,
          revoked_at INTEGER,
          revoke_reason TEXT
        )
      `);
      db.run(`CREATE UNIQUE INDEX IF NOT EXISTS idx_integration_revisions_active
        ON integration_revisions(scope_id, integration_id) WHERE state = 'active'`);
      db.run(`
        CREATE TABLE IF NOT EXISTS integration_published_tools (
          scope_id TEXT NOT NULL,
          integration_id TEXT NOT NULL,
          tool_name TEXT NOT NULL,
          effect TEXT NOT NULL CHECK (effect IN ('read', 'write', 'destructive')),
          draft_id TEXT NOT NULL,
          manifest_digest TEXT NOT NULL CHECK (length(manifest_digest) = 64),
          PRIMARY KEY (scope_id, integration_id, tool_name)
        )
      `);
      db.run(`
        CREATE TABLE IF NOT EXISTS integration_audit (
          id TEXT PRIMARY KEY,
          scope_id TEXT NOT NULL,
          integration_id TEXT NOT NULL,
          draft_id TEXT NOT NULL,
          action TEXT NOT NULL CHECK (action IN ('approved', 'activated', 'deactivated', 'revoked', 'rolled_back')),
          actor TEXT NOT NULL,
          manifest_digest TEXT NOT NULL,
          detail TEXT,
          at INTEGER NOT NULL
        )
      `);
      db.run('CREATE INDEX IF NOT EXISTS idx_integration_audit_integration ON integration_audit(scope_id, integration_id, at, id)');
      // Append-only: the audit trail can be added to and never changed or removed.
      db.run(`CREATE TRIGGER IF NOT EXISTS integration_audit_no_update BEFORE UPDATE ON integration_audit
        BEGIN SELECT RAISE(ABORT, 'integration_audit is append-only'); END`);
      db.run(`CREATE TRIGGER IF NOT EXISTS integration_audit_no_delete BEFORE DELETE ON integration_audit
        BEGIN SELECT RAISE(ABORT, 'integration_audit is append-only'); END`);
    } }]);
  }

  /** Approve the exact manifest of a current draft. */
  approve(draftId: string, actor: string, now: number, scopeId = DEFAULT_INTEGRATION_SCOPE): LifecycleResult<IntegrationRevision> {
    if (!ACTOR.test(actor) || !SCOPE.test(scopeId)) return refuse('invalid_input');
    return sqliteTransaction(this.db, 'immediate', () => {
      const draft = this.drafts.get(draftId);
      if (!draft) return refuse<IntegrationRevision>('draft_not_found');
      if (draft.state !== 'current') return refuse<IntegrationRevision>('draft_superseded');
      if (this.revision(draftId)) return refuse<IntegrationRevision>('already_approved');
      this.db.query(`
        INSERT INTO integration_revisions (draft_id, scope_id, integration_id, revision, state, manifest_digest, risk_digest, approved_by, approved_at)
        VALUES (?, ?, ?, ?, 'approved', ?, ?, ?, ?)
      `).run(draftId, scopeId, draft.integrationId, draft.revision, draft.manifestDigest, riskDigestOf(draft), actor, now);
      this.audit(scopeId, draft.integrationId, draftId, 'approved', actor, draft.manifestDigest, null, now);
      return this.okRevision(draftId);
    });
  }

  /**
   * Activate an approved revision. The manifest and risk digests must still match what was approved,
   * the latest sandbox run for that digest must have passed, and no risk finding may be blocking.
   * The previous active revision of the integration is deactivated and its tools replaced in the
   * same transaction.
   */
  activate(draftId: string, actor: string, now: number): LifecycleResult<IntegrationRevision> {
    if (!ACTOR.test(actor)) return refuse('invalid_input');
    return sqliteTransaction(this.db, 'immediate', () => {
      const revision = this.revision(draftId);
      if (!revision) return refuse<IntegrationRevision>('not_approved');
      if (revision.state === 'revoked') return refuse<IntegrationRevision>('revoked');
      if (revision.state === 'active') return refuse<IntegrationRevision>('already_active');
      const checked = this.checkActivatable(revision);
      if (!checked.ok) return refuse<IntegrationRevision>(checked.refusal);
      this.switchActive(revision, checked.value, actor, now, 'activated');
      return this.okRevision(draftId);
    });
  }

  /** Revoke a revision for good. An active one stops at once: its tools are withdrawn. */
  revoke(draftId: string, actor: string, reason: string, now: number): LifecycleResult<IntegrationRevision> {
    const trimmed = reason.trim();
    if (!ACTOR.test(actor) || trimmed.length === 0 || trimmed.length > MAX_REASON) return refuse('invalid_input');
    return sqliteTransaction(this.db, 'immediate', () => {
      const revision = this.revision(draftId);
      if (!revision) return refuse<IntegrationRevision>('not_approved');
      if (revision.state === 'revoked') return refuse<IntegrationRevision>('revoked');
      if (revision.state === 'active') this.withdrawTools(revision.scopeId, revision.integrationId, draftId);
      this.db.query("UPDATE integration_revisions SET state = 'revoked', revoked_at = ?, revoke_reason = ? WHERE draft_id = ?")
        .run(now, trimmed, draftId);
      this.audit(revision.scopeId, revision.integrationId, draftId, 'revoked', actor, revision.manifestDigest, trimmed, now);
      return this.okRevision(draftId);
    });
  }

  /**
   * Manual rollback: activate the newest approved revision of the integration older than the active
   * one that is not revoked, with every activation check run again.
   */
  rollback(integrationId: string, actor: string, now: number, scopeId = DEFAULT_INTEGRATION_SCOPE): LifecycleResult<IntegrationRevision> {
    if (!ACTOR.test(actor) || !SCOPE.test(scopeId)) return refuse('invalid_input');
    return sqliteTransaction(this.db, 'immediate', () => {
      const active = this.activeRevision(integrationId, scopeId);
      if (!active) return refuse<IntegrationRevision>('not_active');
      const target = this.db.query<RevisionRow, [string, string, number]>(`
        SELECT * FROM integration_revisions
        WHERE scope_id = ? AND integration_id = ? AND revision < ? AND state IN ('approved', 'inactive')
        ORDER BY revision DESC LIMIT 1
      `).get(scopeId, integrationId, active.revision);
      const revision = target ? revisionOf(target) : undefined;
      if (!revision) return refuse<IntegrationRevision>('no_rollback_target');
      const checked = this.checkActivatable(revision);
      if (!checked.ok) return refuse<IntegrationRevision>(checked.refusal);
      this.switchActive(revision, checked.value, actor, now, 'rolled_back');
      return this.okRevision(revision.draftId);
    });
  }

  /** Checked on every execution: only a published tool of an active, unrevoked revision runs. */
  resolveExecutableTool(integrationId: string, toolName: string, scopeId = DEFAULT_INTEGRATION_SCOPE): ExecutionDecision {
    const row = this.db.query<{ scope_id: string; integration_id: string; tool_name: string; effect: string; draft_id: string; manifest_digest: string }, [string, string, string]>(
      'SELECT * FROM integration_published_tools WHERE scope_id = ? AND integration_id = ? AND tool_name = ?',
    ).get(scopeId, integrationId, toolName);
    if (!row || !isEffect(row.effect)) return { allowed: false, reason: 'not_published' };
    const revision = this.revision(row.draft_id);
    if (!revision || revision.state === 'revoked') return { allowed: false, reason: 'revoked' };
    if (revision.state !== 'active') return { allowed: false, reason: 'not_published' };
    if (revision.manifestDigest !== row.manifest_digest) return { allowed: false, reason: 'digest_mismatch' };
    return {
      allowed: true,
      tool: { scopeId: row.scope_id, integrationId: row.integration_id, toolName: row.tool_name, effect: row.effect, draftId: row.draft_id, manifestDigest: row.manifest_digest },
    };
  }

  revision(draftId: string): IntegrationRevision | undefined {
    const row = this.db.query<RevisionRow, [string]>('SELECT * FROM integration_revisions WHERE draft_id = ?').get(draftId);
    return row ? revisionOf(row) : undefined;
  }

  activeRevision(integrationId: string, scopeId = DEFAULT_INTEGRATION_SCOPE): IntegrationRevision | undefined {
    const row = this.db.query<RevisionRow, [string, string]>(
      "SELECT * FROM integration_revisions WHERE scope_id = ? AND integration_id = ? AND state = 'active'",
    ).get(scopeId, integrationId);
    return row ? revisionOf(row) : undefined;
  }

  publishedTools(scopeId = DEFAULT_INTEGRATION_SCOPE): PublishedTool[] {
    return this.db.query<{ scope_id: string; integration_id: string; tool_name: string; effect: string; draft_id: string; manifest_digest: string }, [string]>(
      'SELECT * FROM integration_published_tools WHERE scope_id = ? ORDER BY integration_id, tool_name LIMIT 500',
    ).all(scopeId).flatMap(row => (isEffect(row.effect)
      ? [{ scopeId: row.scope_id, integrationId: row.integration_id, toolName: row.tool_name, effect: row.effect, draftId: row.draft_id, manifestDigest: row.manifest_digest }]
      : []));
  }

  auditTrail(integrationId: string, scopeId = DEFAULT_INTEGRATION_SCOPE): IntegrationAuditEntry[] {
    return this.db.query<{ id: string; scope_id: string; integration_id: string; draft_id: string; action: string; actor: string; manifest_digest: string; detail: string | null; at: number }, [string, string]>(
      'SELECT * FROM integration_audit WHERE scope_id = ? AND integration_id = ? ORDER BY at ASC, rowid ASC LIMIT 200',
    ).all(scopeId, integrationId).flatMap(row => (isAction(row.action)
      ? [{ id: row.id, scopeId: row.scope_id, integrationId: row.integration_id, draftId: row.draft_id, action: row.action, actor: row.actor, manifestDigest: row.manifest_digest, detail: row.detail, at: row.at }]
      : []));
  }

  private checkActivatable(revision: IntegrationRevision): LifecycleResult<StoredIntegrationDraft> {
    const draft = this.drafts.get(revision.draftId);
    if (!draft) return refuse('draft_not_found');
    if (draft.manifestDigest !== revision.manifestDigest) return refuse('digest_changed');
    if (riskDigestOf(draft) !== revision.riskDigest) return refuse('risk_changed');
    if (draft.blocked || draft.risk.some(finding => finding.severity === 'blocking')) return refuse('risk_blocking');
    const verification = this.drafts.latestVerification(revision.draftId);
    if (!verification) return refuse('verification_missing');
    if (verification.verdict !== 'passed') return refuse('verification_failed');
    return ok(draft);
  }

  private switchActive(revision: IntegrationRevision, draft: StoredIntegrationDraft, actor: string, now: number, action: 'activated' | 'rolled_back'): void {
    const previous = this.activeRevision(revision.integrationId, revision.scopeId);
    if (previous) {
      this.db.query("UPDATE integration_revisions SET state = 'inactive' WHERE draft_id = ?").run(previous.draftId);
      this.audit(previous.scopeId, previous.integrationId, previous.draftId, 'deactivated', actor, previous.manifestDigest, null, now);
    }
    this.withdrawTools(revision.scopeId, revision.integrationId);
    this.db.query("UPDATE integration_revisions SET state = 'active', activated_at = ? WHERE draft_id = ?").run(now, revision.draftId);
    const insert = this.db.query(`
      INSERT INTO integration_published_tools (scope_id, integration_id, tool_name, effect, draft_id, manifest_digest)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    for (const tool of draft.manifest.tools) {
      insert.run(revision.scopeId, revision.integrationId, tool.name, tool.effect, revision.draftId, revision.manifestDigest);
    }
    this.audit(revision.scopeId, revision.integrationId, revision.draftId, action, actor, revision.manifestDigest,
      previous ? `replaced revision ${previous.revision}` : null, now);
  }

  private withdrawTools(scopeId: string, integrationId: string, draftId?: string): void {
    if (draftId) {
      this.db.query('DELETE FROM integration_published_tools WHERE scope_id = ? AND integration_id = ? AND draft_id = ?').run(scopeId, integrationId, draftId);
    } else {
      this.db.query('DELETE FROM integration_published_tools WHERE scope_id = ? AND integration_id = ?').run(scopeId, integrationId);
    }
  }

  private audit(scopeId: string, integrationId: string, draftId: string, action: AuditAction, actor: string, digest: string, detail: string | null, at: number): void {
    this.db.query(`
      INSERT INTO integration_audit (id, scope_id, integration_id, draft_id, action, actor, manifest_digest, detail, at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(randomUUID(), scopeId, integrationId, draftId, action, actor, digest, detail, at);
  }

  private okRevision(draftId: string): LifecycleResult<IntegrationRevision> {
    const revision = this.revision(draftId);
    if (!revision) throw new Error('integration_revision_unreadable');
    return ok(revision);
  }
}
