import type { Database } from 'bun:sqlite';
import { sqliteTransaction } from '../../domain/sqlite-values';
import { isTeamCoordinatorId } from './contracts';
import { TeamCoordinatorRepository } from './repository';
import { openDatabase } from '../../persistence/sqlite/datastore';

type Owner = Readonly<{ workspaceId: string; actorId: string }>;
type Installation = Owner & Readonly<{ installationId: string; coordinatorId: string }>;
type ProjectScope = Owner & Readonly<{ projectId: string }>;
type Project = { id: string; name: string };
type InstallationRow = { installation_id: string; workspace_id: string; owner_actor_id: string; coordinator_id: string | null };
const HOST_SCHEMA_VERSION = 2;

function migrateHostSchema(db: Database): void {
  sqliteTransaction(db, 'immediate', () => {
    db.exec('CREATE TABLE IF NOT EXISTS tc_host_migrations (version INTEGER PRIMARY KEY) STRICT');
    const current = db.query<{ version: number }, []>('SELECT MAX(version) AS version FROM tc_host_migrations').get()?.version;
    if (current === HOST_SCHEMA_VERSION) return;
    if (current !== null && current !== undefined && current !== 1) throw new Error('Unsupported Team Coordinator host schema');
    if (current === null || current === undefined) {
    db.exec(`
      CREATE TABLE tc_host_installation (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        installation_id TEXT NOT NULL UNIQUE,
        workspace_id TEXT NOT NULL UNIQUE,
        owner_actor_id TEXT NOT NULL,
        provisioned_at INTEGER NOT NULL,
        UNIQUE (workspace_id, owner_actor_id)
      ) STRICT;
      CREATE TABLE tc_host_projects (
        workspace_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
        request_id TEXT NOT NULL,
        created_by TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, project_id),
        UNIQUE (workspace_id, request_id),
        FOREIGN KEY (workspace_id, project_id) REFERENCES tc_projects(workspace_id, project_id),
        FOREIGN KEY (workspace_id, created_by) REFERENCES tc_host_installation(workspace_id, owner_actor_id)
      ) STRICT;
      CREATE TABLE tc_host_project_authority (
        workspace_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role = 'owner'),
        granted_at INTEGER NOT NULL,
        revoked_at INTEGER,
        PRIMARY KEY (workspace_id, project_id, actor_id),
        FOREIGN KEY (workspace_id, project_id) REFERENCES tc_host_projects(workspace_id, project_id),
        FOREIGN KEY (workspace_id, actor_id) REFERENCES tc_host_installation(workspace_id, owner_actor_id)
      ) STRICT;
      CREATE INDEX tc_host_authority_owner ON tc_host_project_authority(workspace_id, actor_id, revoked_at, project_id);
    `);
    db.query('INSERT INTO tc_host_migrations(version) VALUES (1)').run();
    }
    db.exec(`
      CREATE TABLE tc_host_coordinator_identity (
        installation_id TEXT PRIMARY KEY REFERENCES tc_host_installation(installation_id),
        coordinator_id TEXT NOT NULL UNIQUE
      ) STRICT;
    `);
    const installation = db.query<{installation_id:string},[]>('SELECT installation_id FROM tc_host_installation WHERE singleton=1').get();
    if (installation) db.query('INSERT INTO tc_host_coordinator_identity VALUES (?,?)').run(installation.installation_id,crypto.randomUUID());
    db.query('INSERT INTO tc_host_migrations(version) VALUES (?)').run(HOST_SCHEMA_VERSION);
  });
}

export function isProjectName(value: unknown): value is string {
  return typeof value === 'string' && value === value.trim() && value.length >= 1 && value.length <= 100
    && !Array.from({length:value.length},(_,index)=>value.charCodeAt(index)).some(code=>code<32||code===127);
}

/** Single-installation dashboard principal. Project ownership is not participant consent or execution authority. */
export class ProductionTeamCoordinatorHost {
  readonly database: Database;
  readonly dashboardOwner: Owner | undefined;
  private readonly tasks: TeamCoordinatorRepository;
  private readonly bootInstallationId: string | undefined;
  readonly coordinatorId: string | undefined;

  constructor(dbPath: string) {
    this.database = openDatabase(dbPath, { create: false, foreignKeys: true });
    try {
      this.tasks = new TeamCoordinatorRepository(this.database);
      migrateHostSchema(this.database);
      const identity = this.readInstallation();
      this.bootInstallationId = identity?.installationId;
      this.coordinatorId = identity?.coordinatorId;
      this.dashboardOwner = identity && Object.freeze({ workspaceId: identity.workspaceId, actorId: identity.actorId });
    } catch (error) {
      this.database.close();
      throw error;
    }
  }

  private readInstallation(): Installation | undefined {
    const row = this.database.query<InstallationRow, []>(
      'SELECT i.installation_id, i.workspace_id, i.owner_actor_id, c.coordinator_id FROM tc_host_installation i LEFT JOIN tc_host_coordinator_identity c USING (installation_id) WHERE i.singleton=1'
    ).get();
    if (!row) {
      if (this.database.query('SELECT 1 FROM tc_host_coordinator_identity LIMIT 1').get()) throw new Error('Orphaned Team Coordinator principal');
      return undefined;
    }
    if (![row.installation_id, row.workspace_id, row.owner_actor_id, row.coordinator_id].every(isTeamCoordinatorId) || !isTeamCoordinatorId(row.coordinator_id) || row.coordinator_id === row.owner_actor_id) {
      throw new Error('Invalid persisted Team Coordinator installation');
    }
    return { installationId: row.installation_id, workspaceId: row.workspace_id, actorId: row.owner_actor_id, coordinatorId: row.coordinator_id };
  }

  status(): 'ready' | 'setup_required' | 'restart_required' {
    const current = this.readInstallation();
    if (!current) {
      if (this.dashboardOwner) throw new Error('Team Coordinator installation no longer exists');
      return 'setup_required';
    }
    if (!this.dashboardOwner) return 'restart_required';
    if (!this.matchesOwner(this.dashboardOwner)) throw new Error('Team Coordinator installation changed');
    return 'ready';
  }

  /** Called only after explicit setup confirmation by the currently verified browser owner. */
  provision(): boolean {
    return sqliteTransaction(this.database, 'immediate', () => {
      if (this.dashboardOwner) {
        if (!this.matchesOwner(this.dashboardOwner)) throw new Error('Team Coordinator installation changed');
        return false;
      }
      if (this.readInstallation()) return false;
      const installationId = crypto.randomUUID();
      this.database.query(`
        INSERT INTO tc_host_installation(singleton, installation_id, workspace_id, owner_actor_id, provisioned_at)
        VALUES (1, ?, ?, ?, ?)
      `).run(installationId, crypto.randomUUID(), crypto.randomUUID(), Date.now());
      this.database.query('INSERT INTO tc_host_coordinator_identity VALUES (?,?)').run(installationId,crypto.randomUUID());
      return true;
    });
  }

  private matchesOwner(scope: Owner): boolean {
    const current = this.readInstallation();
    return Boolean(current && this.dashboardOwner && current.installationId === this.bootInstallationId && current.coordinatorId === this.coordinatorId && current.workspaceId === scope.workspaceId && current.actorId === scope.actorId
      && this.dashboardOwner.workspaceId === scope.workspaceId && this.dashboardOwner.actorId === scope.actorId);
  }

  canReadProject = (scope: ProjectScope, db: Database): boolean => {
    if (db !== this.database || !db.inTransaction || !isTeamCoordinatorId(scope.projectId) || !this.matchesOwner(scope)) return false;
    return this.hasProjectAuthority(scope, db);
  };

  /**
   * #258 slice 12: project authority for any owner of this installation's
   * workspace, not only the dashboard owner. The authority table already
   * keys rows by actor; multi-account provisioning (#217/#219) adds owners
   * here, and owner-scoped surfaces (rosters, draft fencing) authorize
   * through this check instead of dashboard-owner equality.
   */
  hasProjectAuthority = (scope: ProjectScope, db: Database): boolean => {
    if (db !== this.database || !db.inTransaction
      || !isTeamCoordinatorId(scope.workspaceId) || !isTeamCoordinatorId(scope.actorId)
      || !isTeamCoordinatorId(scope.projectId)) return false;
    const installation = this.readInstallation();
    if (!installation || installation.workspaceId !== scope.workspaceId) return false;
    return db.query(`
      SELECT 1 FROM tc_host_project_authority
      WHERE workspace_id=? AND project_id=? AND actor_id=? AND role='owner' AND revoked_at IS NULL
    `).get(scope.workspaceId, scope.projectId, scope.actorId) !== null;
  };

  readProjectPage = (owner: Owner, db: Database, after: string | null, limit: number) => {
    if (db !== this.database || !db.inTransaction || !this.matchesOwner(owner)) return undefined;
    if (after !== null && !this.canReadProject({ ...owner, projectId: after }, db)) return undefined;
    const rows = db.query<Project, [string, string, string, number]>(`
      SELECT p.project_id AS id, p.name
      FROM tc_host_project_authority a JOIN tc_host_projects p USING (workspace_id, project_id)
      WHERE a.workspace_id=? AND a.actor_id=? AND a.role='owner' AND a.revoked_at IS NULL AND a.project_id>?
      ORDER BY a.project_id LIMIT ?
    `).all(owner.workspaceId, owner.actorId, after ?? '', limit + 1);
    const projects = rows.slice(0, limit);
    return { projects, nextCursor: rows.length > limit ? projects.at(-1)?.id ?? null : null };
  };

  createProject(name: string, requestId: string): { project: Project; created: boolean } | undefined {
    if (!isProjectName(name) || !isTeamCoordinatorId(requestId)) throw new TypeError('Invalid project creation input');
    const owner = this.dashboardOwner;
    if (!owner) return undefined;
    return sqliteTransaction(this.database, 'immediate', () => {
      if (!this.matchesOwner(owner)) return undefined;
      const existing = this.database.query<Project, [string, string]>(
        'SELECT project_id AS id, name FROM tc_host_projects WHERE workspace_id=? AND request_id=?'
      ).get(owner.workspaceId, requestId);
      if (existing) {
        if (existing.name !== name || !this.canReadProject({ ...owner, projectId: existing.id }, this.database)) return undefined;
        return { project: existing, created: false };
      }
      const id = crypto.randomUUID(), now = Date.now();
      this.tasks.createProject(owner.workspaceId, id);
      this.database.query(`
        INSERT INTO tc_host_projects(workspace_id, project_id, name, request_id, created_by, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(owner.workspaceId, id, name, requestId, owner.actorId, now);
      this.database.query(`
        INSERT INTO tc_host_project_authority(workspace_id, project_id, actor_id, role, granted_at)
        VALUES (?, ?, ?, 'owner', ?)
      `).run(owner.workspaceId, id, owner.actorId, now);
      return { project: { id, name }, created: true };
    });
  }

  close(): void { this.database.close(); }
}
