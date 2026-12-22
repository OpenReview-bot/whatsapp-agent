/**
 * #221 slice 2: drafts of imported integration manifests, kept as rows.
 *
 * `importIntegrationSpec` (slice 1) turns an untrusted spec into a draft without any I/O. This store
 * keeps those drafts: each import of an integration id becomes the next revision, and the previous
 * current draft is marked superseded in the same transaction, so there is one current draft per
 * integration. Re-importing a spec whose manifest digest matches the current draft returns that
 * draft unchanged instead of adding a revision.
 *
 * Nothing here approves, activates or calls an integration. Approval binds to `manifestDigest` at the
 * #223 gate; a blocked draft (any blocking risk finding) is stored so the owner can see why.
 */
import { randomUUID } from 'node:crypto';
import type { Database } from 'bun:sqlite';
import { runMigrations } from '../persistence/sqlite/migrations';
import { sqliteTransaction } from '../domain/sqlite-values';
import type { IntegrationManifest, ManifestDraft, RiskFinding } from './manifest';
import type { SandboxCheck, SandboxVerificationReport } from './sandbox-verify';

export type IntegrationDraftState = 'current' | 'superseded';

export interface StoredIntegrationDraft {
  id: string;
  integrationId: string;
  revision: number;
  state: IntegrationDraftState;
  manifest: IntegrationManifest;
  manifestDigest: string;
  sourceDigest: string;
  risk: RiskFinding[];
  blocked: boolean;
  /** Who imported it: `owner` for a dashboard session, `mcp` for an attached operator tool. */
  importedBy: string;
  createdAt: number;
  supersededAt: number | null;
}

/** A list row: enough to choose a draft, without the manifest body. */
export interface IntegrationDraftSummary {
  id: string;
  integrationId: string;
  name: string;
  revision: number;
  state: IntegrationDraftState;
  manifestDigest: string;
  blocked: boolean;
  riskCounts: { blocking: number; warning: number; info: number };
  createdAt: number;
}

export interface SaveIntegrationDraftResult {
  draft: StoredIntegrationDraft;
  /** False when the current draft already had this manifest digest and was returned as is. */
  created: boolean;
  /** The id of the draft this one superseded, if any. */
  supersededId: string | null;
}

interface DraftRow {
  id: string;
  integration_id: string;
  revision: number;
  state: string;
  manifest_json: string;
  manifest_digest: string;
  source_digest: string;
  risk_json: string;
  blocked: number;
  imported_by: string;
  created_at: number;
  superseded_at: number | null;
}

export interface StoredVerification extends SandboxVerificationReport {
  id: string;
  draftId: string;
  runBy: string;
}

interface VerificationRow {
  id: string;
  draft_id: string;
  manifest_digest: string;
  verdict: string;
  checks_json: string;
  run_by: string;
  started_at: number;
  finished_at: number;
}

function isCheck(value: unknown): value is SandboxCheck {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && 'kind' in value && typeof value.kind === 'string' && 'subject' in value && typeof value.subject === 'string'
    && 'passed' in value && typeof value.passed === 'boolean' && 'code' in value && typeof value.code === 'string';
}

function decodeVerification(row: VerificationRow): StoredVerification | undefined {
  if (row.verdict !== 'passed' && row.verdict !== 'failed') return undefined;
  try {
    const checks: unknown = JSON.parse(row.checks_json);
    if (!Array.isArray(checks) || !checks.every(isCheck)) return undefined;
    return {
      id: row.id, draftId: row.draft_id, manifestDigest: row.manifest_digest, verdict: row.verdict, checks,
      runBy: row.run_by, startedAt: row.started_at, finishedAt: row.finished_at,
    };
  } catch {
    return undefined;
  }
}

const MAX_PAGE = 50;
const IMPORTER = /^[a-z][a-z0-9_-]{0,31}$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Rows are written only by `save` from a parsed draft; this shape check guards a hand-edited file. */
function isManifest(value: unknown): value is IntegrationManifest {
  return isRecord(value) && typeof value.id === 'string' && typeof value.name === 'string'
    && typeof value.manifestVersion === 'number' && Array.isArray(value.capabilities) && Array.isArray(value.secrets)
    && Array.isArray(value.endpoints) && Array.isArray(value.tools);
}

function isFinding(value: unknown): value is RiskFinding {
  return isRecord(value) && typeof value.code === 'string' && typeof value.path === 'string' && typeof value.message === 'string'
    && (value.severity === 'blocking' || value.severity === 'warning' || value.severity === 'info');
}

function decode(row: DraftRow): StoredIntegrationDraft | undefined {
  try {
    const manifest: unknown = JSON.parse(row.manifest_json);
    const risk: unknown = JSON.parse(row.risk_json);
    if (!isManifest(manifest) || !Array.isArray(risk) || !risk.every(isFinding)) return undefined;
    if (row.state !== 'current' && row.state !== 'superseded') return undefined;
    return {
      id: row.id, integrationId: row.integration_id, revision: row.revision, state: row.state, manifest,
      manifestDigest: row.manifest_digest, sourceDigest: row.source_digest, risk, blocked: row.blocked === 1,
      importedBy: row.imported_by, createdAt: row.created_at, supersededAt: row.superseded_at,
    };
  } catch {
    return undefined;
  }
}

export function summarizeDraft(draft: StoredIntegrationDraft): IntegrationDraftSummary {
  const riskCounts = { blocking: 0, warning: 0, info: 0 };
  for (const finding of draft.risk) riskCounts[finding.severity] += 1;
  return {
    id: draft.id, integrationId: draft.integrationId, name: draft.manifest.name, revision: draft.revision,
    state: draft.state, manifestDigest: draft.manifestDigest, blocked: draft.blocked, riskCounts, createdAt: draft.createdAt,
  };
}

export class IntegrationDraftStore {
  constructor(private readonly db: Database) {
    runMigrations(db, 'integrations.manifest_drafts', [{ version: 1, name: 'baseline', up: () => {
      db.run(`
        CREATE TABLE IF NOT EXISTS integration_manifest_drafts (
          id TEXT PRIMARY KEY,
          integration_id TEXT NOT NULL,
          revision INTEGER NOT NULL CHECK (revision >= 1),
          state TEXT NOT NULL CHECK (state IN ('current', 'superseded')),
          manifest_json TEXT NOT NULL,
          manifest_digest TEXT NOT NULL CHECK (length(manifest_digest) = 64),
          source_digest TEXT NOT NULL CHECK (length(source_digest) = 64),
          risk_json TEXT NOT NULL,
          blocked INTEGER NOT NULL CHECK (blocked IN (0, 1)),
          imported_by TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          superseded_at INTEGER,
          UNIQUE (integration_id, revision)
        )
      `);
      db.run(`CREATE UNIQUE INDEX IF NOT EXISTS idx_integration_drafts_current
        ON integration_manifest_drafts(integration_id) WHERE state = 'current'`);
      db.run('CREATE INDEX IF NOT EXISTS idx_integration_drafts_created ON integration_manifest_drafts(created_at DESC, id)');
    } }, { version: 2, name: 'verifications', up: () => {
      // #222: each sandbox verification run, bound to the manifest digest it checked. Append-only.
      db.run(`
        CREATE TABLE IF NOT EXISTS integration_draft_verifications (
          id TEXT PRIMARY KEY,
          draft_id TEXT NOT NULL,
          manifest_digest TEXT NOT NULL CHECK (length(manifest_digest) = 64),
          verdict TEXT NOT NULL CHECK (verdict IN ('passed', 'failed')),
          checks_json TEXT NOT NULL,
          run_by TEXT NOT NULL,
          started_at INTEGER NOT NULL,
          finished_at INTEGER NOT NULL
        )
      `);
      db.run('CREATE INDEX IF NOT EXISTS idx_integration_verifications_draft ON integration_draft_verifications(draft_id, finished_at DESC, id)');
    } }]);
  }

  /** Store a draft as the next revision of its integration, superseding the current one. */
  save(draft: ManifestDraft, importedBy: string, now: number): SaveIntegrationDraftResult {
    if (!IMPORTER.test(importedBy)) throw new TypeError('invalid_importer');
    if (!Number.isSafeInteger(now) || now < 0) throw new TypeError('invalid_time');
    const integrationId = draft.manifest.id;
    return sqliteTransaction(this.db, 'immediate', () => {
      const current = this.currentRow(integrationId);
      if (current && current.manifest_digest === draft.manifestDigest) {
        const existing = decode(current);
        if (existing) return { draft: existing, created: false, supersededId: null };
      }
      const revision = (this.db.query<{ n: number | null }, [string]>(
        'SELECT MAX(revision) AS n FROM integration_manifest_drafts WHERE integration_id = ?',
      ).get(integrationId)?.n ?? 0) + 1;
      if (current) {
        this.db.query("UPDATE integration_manifest_drafts SET state = 'superseded', superseded_at = ? WHERE id = ?")
          .run(now, current.id);
      }
      const id = randomUUID();
      this.db.query(`
        INSERT INTO integration_manifest_drafts
          (id, integration_id, revision, state, manifest_json, manifest_digest, source_digest, risk_json, blocked, imported_by, created_at, superseded_at)
        VALUES (?, ?, ?, 'current', ?, ?, ?, ?, ?, ?, ?, NULL)
      `).run(id, integrationId, revision, JSON.stringify(draft.manifest), draft.manifestDigest, draft.sourceDigest,
        JSON.stringify(draft.risk), draft.blocked ? 1 : 0, importedBy, now);
      const saved = this.get(id);
      if (!saved) throw new Error('integration_draft_unreadable');
      return { draft: saved, created: true, supersededId: current?.id ?? null };
    });
  }

  get(id: string): StoredIntegrationDraft | undefined {
    if (typeof id !== 'string' || id.length === 0 || id.length > 64) return undefined;
    const row = this.db.query<DraftRow, [string]>('SELECT * FROM integration_manifest_drafts WHERE id = ?').get(id);
    return row ? decode(row) : undefined;
  }

  current(integrationId: string): StoredIntegrationDraft | undefined {
    const row = this.currentRow(integrationId);
    return row ? decode(row) : undefined;
  }

  /** Newest first. Superseded revisions are left out unless asked for. */
  list(options: { limit?: number; offset?: number; includeSuperseded?: boolean } = {}): { items: IntegrationDraftSummary[]; total: number; nextOffset: number | null } {
    const limit = Math.max(1, Math.min(options.limit ?? 20, MAX_PAGE));
    const offset = Math.max(0, Math.trunc(options.offset ?? 0));
    const where = options.includeSuperseded ? '' : "WHERE state = 'current'";
    const total = this.db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM integration_manifest_drafts ${where}`).get()?.n ?? 0;
    const items = this.db.query<DraftRow, [number, number]>(
      `SELECT * FROM integration_manifest_drafts ${where} ORDER BY created_at DESC, id ASC LIMIT ? OFFSET ?`,
    ).all(limit, offset).flatMap(row => {
      const draft = decode(row);
      return draft ? [summarizeDraft(draft)] : [];
    });
    return { items, total, nextOffset: offset + limit < total ? offset + limit : null };
  }

  /** Every revision of one integration, newest first. */
  history(integrationId: string): IntegrationDraftSummary[] {
    return this.db.query<DraftRow, [string]>(
      'SELECT * FROM integration_manifest_drafts WHERE integration_id = ? ORDER BY revision DESC LIMIT 100',
    ).all(integrationId).flatMap(row => {
      const draft = decode(row);
      return draft ? [summarizeDraft(draft)] : [];
    });
  }

  /** #222: record a verification run against the digest it checked. Runs are never edited. */
  recordVerification(draftId: string, report: SandboxVerificationReport, runBy: string): StoredVerification {
    if (!IMPORTER.test(runBy)) throw new TypeError('invalid_runner');
    const draft = this.get(draftId);
    if (!draft) throw new Error('integration_draft_not_found');
    if (draft.manifestDigest !== report.manifestDigest) throw new Error('integration_verification_digest_mismatch');
    const id = randomUUID();
    this.db.query(`
      INSERT INTO integration_draft_verifications (id, draft_id, manifest_digest, verdict, checks_json, run_by, started_at, finished_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, draftId, report.manifestDigest, report.verdict, JSON.stringify(report.checks), runBy, report.startedAt, report.finishedAt);
    return { id, draftId, ...report, runBy };
  }

  /** Newest first, at most 20. */
  verifications(draftId: string): StoredVerification[] {
    return this.db.query<VerificationRow, [string]>(
      'SELECT * FROM integration_draft_verifications WHERE draft_id = ? ORDER BY finished_at DESC, id ASC LIMIT 20',
    ).all(draftId).flatMap(row => {
      const decoded = decodeVerification(row);
      return decoded ? [decoded] : [];
    });
  }

  /** The newest run for this draft's current digest, which is what #223 activation reads. */
  latestVerification(draftId: string): StoredVerification | undefined {
    const draft = this.get(draftId);
    if (!draft) return undefined;
    return this.verifications(draftId).find(run => run.manifestDigest === draft.manifestDigest);
  }

  private currentRow(integrationId: string): DraftRow | null {
    return this.db.query<DraftRow, [string]>(
      "SELECT * FROM integration_manifest_drafts WHERE integration_id = ? AND state = 'current'",
    ).get(integrationId);
  }
}
