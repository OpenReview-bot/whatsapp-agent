/**
 * #260 slice 2: the host-owned runtime facts behind the team delivery fence.
 *
 * The live reader (`live-delivery.ts`) denies any team send whose facts port returns nothing.
 * This module is the production port. Every fact comes from trusted stored state, never from a
 * proposal, inbound text or model output, and every missing or unreadable fact denies the send
 * (decision recorded on #260):
 *
 * - `projectMode`: the project's runtime controls; default `shadow`, which sends nothing.
 * - `paused`: an owner switch in the same controls; a failed read denies.
 * - `risk`: the owner's classification of the project; unset reads as `sensitive`, so every
 *   send needs a specific owner approval.
 * - `usedActions`: team intents already queued or sent for the project, counted in the send
 *   ledger through the fenced handle.
 * - `releaseApproved`: an explicit owner release record on the project; absent means no.
 * - `recipientOptIn`: an owner-recorded opt-in for the enrolled recipient, recorded after the
 *   current enrollment was verified; absent or older means no.
 * - `humanEscalation`: an owner-confirmed escalation path for the project; absent means no.
 *
 * Nothing in production queues team intents yet (slice 3), and every default is closed, so
 * wiring this port changes no behavior until the owner turns each piece on.
 */
import type { Database } from 'bun:sqlite';
import type { AgentMode } from '../../domain/types';
import type { ContactIdentityDirectory } from '../../identity/contact-directory';
import type { TransportKind } from '../../transport/capabilities';
import { isTeamSendProvenance, type TeamSendProvenance } from './delivery';
import type { TeamRuntimeFacts, TeamRuntimeFactsPort } from './live-delivery';
import { TeamPolicyStore, type TeamAuthority, type TeamMode } from './policy-store';

export type TeamRisk = TeamRuntimeFacts['risk'];

export interface TeamRuntimeControls {
  workspaceId: string;
  projectId: string;
  projectMode: TeamMode;
  paused: boolean;
  risk: TeamRisk;
  releaseApprovedAt: number | null;
  humanEscalationReady: boolean;
  updatedBy: string;
  updatedAt: number;
}

const MODES: readonly TeamMode[] = ['shadow', 'copilot', 'autopilot', 'paused'];
const RISKS: readonly TeamRisk[] = ['standard', 'sensitive', 'employment'];
const SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;
/** States in which a team intent has used one of the project's actions. */
const USED_STATES = ['queued', 'attempting', 'accepted', 'delivered', 'read', 'uncertain'];

const isMode = (value: unknown): value is TeamMode => MODES.some((mode) => mode === value);
const isRisk = (value: unknown): value is TeamRisk => RISKS.some((risk) => risk === value);

interface ControlsRow {
  workspace_id: string;
  project_id: string;
  project_mode: string;
  paused: number;
  risk: string;
  release_approved_at: number | null;
  human_escalation_ready: number;
  updated_by: string;
  updated_at: number;
}

/** Owner-set runtime controls per project, plus owner-recorded recipient opt-ins. */
export class TeamRuntimeControlsStore {
  constructor(private readonly db: Database) {
    db.run(`
      CREATE TABLE IF NOT EXISTS tc_runtime_controls (
        workspace_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        project_mode TEXT NOT NULL DEFAULT 'shadow',
        paused INTEGER NOT NULL DEFAULT 0,
        risk TEXT NOT NULL DEFAULT 'sensitive',
        release_approved_at INTEGER,
        human_escalation_ready INTEGER NOT NULL DEFAULT 0,
        updated_by TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, project_id)
      )
    `);
    db.run(`
      CREATE TABLE IF NOT EXISTS tc_recipient_opt_ins (
        workspace_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        contact_id TEXT NOT NULL,
        recorded_by TEXT NOT NULL,
        recorded_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, project_id, contact_id)
      )
    `);
  }

  /** Stored controls, or undefined when the owner never set any (every fact then reads closed). */
  read(workspaceId: string, projectId: string): TeamRuntimeControls | undefined {
    const row = this.db.query<ControlsRow, [string, string]>(
      'SELECT * FROM tc_runtime_controls WHERE workspace_id = ? AND project_id = ?'
    ).get(workspaceId, projectId);
    if (!row) return undefined;
    if (!isMode(row.project_mode) || !isRisk(row.risk)) throw new Error('Invalid team runtime controls');
    return {
      workspaceId: row.workspace_id,
      projectId: row.project_id,
      projectMode: row.project_mode,
      paused: row.paused === 1,
      risk: row.risk,
      releaseApprovedAt: row.release_approved_at,
      humanEscalationReady: row.human_escalation_ready === 1,
      updatedBy: row.updated_by,
      updatedAt: row.updated_at,
    };
  }

  /** Owner write. Fields left out keep their stored (or closed default) value. */
  set(input: {
    workspaceId: string; projectId: string; updatedBy: string; now: number;
    projectMode?: TeamMode; paused?: boolean; risk?: TeamRisk;
    releaseApproved?: boolean; humanEscalationReady?: boolean;
  }): TeamRuntimeControls {
    if (!input.workspaceId.trim() || !input.projectId.trim() || !input.updatedBy.trim() || !Number.isSafeInteger(input.now)) {
      throw new TypeError('Invalid team runtime controls update');
    }
    if (input.projectMode !== undefined && !isMode(input.projectMode)) throw new TypeError('Invalid project mode');
    if (input.risk !== undefined && !isRisk(input.risk)) throw new TypeError('Invalid project risk');
    const current = this.read(input.workspaceId, input.projectId);
    const next = {
      projectMode: input.projectMode ?? current?.projectMode ?? 'shadow',
      paused: input.paused ?? current?.paused ?? false,
      risk: input.risk ?? current?.risk ?? 'sensitive',
      releaseApprovedAt: input.releaseApproved === undefined
        ? current?.releaseApprovedAt ?? null
        : input.releaseApproved ? input.now : null,
      humanEscalationReady: input.humanEscalationReady ?? current?.humanEscalationReady ?? false,
    };
    this.db.prepare(`
      INSERT INTO tc_runtime_controls (workspace_id, project_id, project_mode, paused, risk, release_approved_at, human_escalation_ready, updated_by, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (workspace_id, project_id) DO UPDATE SET
        project_mode = excluded.project_mode, paused = excluded.paused, risk = excluded.risk,
        release_approved_at = excluded.release_approved_at, human_escalation_ready = excluded.human_escalation_ready,
        updated_by = excluded.updated_by, updated_at = excluded.updated_at
    `).run(input.workspaceId, input.projectId, next.projectMode, next.paused ? 1 : 0, next.risk,
      next.releaseApprovedAt, next.humanEscalationReady ? 1 : 0, input.updatedBy, input.now);
    const stored = this.read(input.workspaceId, input.projectId);
    if (!stored) throw new Error('Team runtime controls did not persist');
    return stored;
  }

  recordOptIn(input: { workspaceId: string; projectId: string; contactId: string; recordedBy: string; now: number }): void {
    if (![input.workspaceId, input.projectId, input.contactId, input.recordedBy].every((value) => value.trim())) {
      throw new TypeError('Invalid recipient opt-in');
    }
    this.db.prepare(`
      INSERT INTO tc_recipient_opt_ins (workspace_id, project_id, contact_id, recorded_by, recorded_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (workspace_id, project_id, contact_id) DO UPDATE SET recorded_by = excluded.recorded_by, recorded_at = excluded.recorded_at
    `).run(input.workspaceId, input.projectId, input.contactId, input.recordedBy, input.now);
  }

  revokeOptIn(workspaceId: string, projectId: string, contactId: string): boolean {
    return this.db.prepare('DELETE FROM tc_recipient_opt_ins WHERE workspace_id = ? AND project_id = ? AND contact_id = ?')
      .run(workspaceId, projectId, contactId).changes > 0;
  }

  /** When the owner recorded the recipient's opt-in, or undefined when there is none. */
  optInRecordedAt(workspaceId: string, projectId: string, contactId: string): number | undefined {
    return this.db.query<{ recorded_at: number }, [string, string, string]>(
      'SELECT recorded_at FROM tc_recipient_opt_ins WHERE workspace_id = ? AND project_id = ? AND contact_id = ?'
    ).get(workspaceId, projectId, contactId)?.recorded_at;
  }

  hasOptIn(workspaceId: string, projectId: string, contactId: string): boolean {
    return this.db.query('SELECT 1 FROM tc_recipient_opt_ins WHERE workspace_id = ? AND project_id = ? AND contact_id = ?')
      .get(workspaceId, projectId, contactId) !== null;
  }
}

export interface TeamRuntimeFactsDeps {
  authority: TeamAuthority;
  directory: ContactIdentityDirectory;
  /** Host Team Coordinator connection (foreign keys on); see `LiveTeamDeliveryDeps.database`. */
  database: Database;
  transport: TransportKind;
  /** The recipient chat's agent mode, or undefined when the chat is unknown. */
  chatMode: (chatId: string) => AgentMode | undefined;
  /** The recipient's latest inbound message time on this transport account, or null when none. */
  lastInboundAt: (chatId: string, now: number) => number | null;
}

/** Counts the project's team intents that used an action, through the fenced ledger handle. */
export function countTeamActions(db: Database, team: Pick<TeamSendProvenance, 'workspaceId' | 'projectId'>): number {
  const placeholders = USED_STATES.map(() => '?').join(', ');
  const row = db.query<{ n: number }, string[]>(`
    SELECT COUNT(*) AS n FROM send_intents
    WHERE source_kind = 'team' AND state IN (${placeholders})
      AND json_extract(payload_json, '$.team.workspaceId') = ?
      AND json_extract(payload_json, '$.team.projectId') = ?
  `).get(...USED_STATES, team.workspaceId, team.projectId);
  return row?.n ?? 0;
}

/**
 * The production `TeamRuntimeFactsPort`. Stores are built once here, outside the ledger fence
 * transaction (constructing them inside it collides with its write lock on the same file).
 */
export function createTeamRuntimeFactsPort(deps: TeamRuntimeFactsDeps): TeamRuntimeFactsPort & { controls: TeamRuntimeControlsStore } {
  const controls = new TeamRuntimeControlsStore(deps.database);
  const policyStore = new TeamPolicyStore(deps.database, deps.authority, deps.directory);
  return {
    controls,
    readRuntimeFacts(team, db, now): TeamRuntimeFacts | undefined {
      try {
        if (!isTeamSendProvenance(team) || team.workspaceId !== deps.authority.workspaceId
          || team.transportAccountId !== deps.authority.transportAccountId) return undefined;
        const stored = controls.read(team.workspaceId, team.projectId);
        const enrollment = policyStore.readEnrollment(team, team.memberId);
        if (!enrollment) return undefined;
        const chatId = enrollment.binding.jid;
        const chatMode = deps.chatMode(chatId);
        if (!chatMode) return undefined;
        const lastInboundAt = deps.lastInboundAt(chatId, now);
        const initiating = lastInboundAt === null || now - lastInboundAt >= SERVICE_WINDOW_MS;
        return {
          projectMode: stored?.projectMode ?? 'shadow',
          chatMode,
          usedActions: countTeamActions(db, team),
          paused: stored?.paused ?? false,
          risk: stored?.risk ?? 'sensitive',
          delivery: {
            transport: deps.transport,
            transportAccountId: deps.authority.transportAccountId,
            releaseApproved: stored?.releaseApprovedAt !== null && stored?.releaseApprovedAt !== undefined,
            // An opt-in counts only for the current enrollment: one recorded before a
            // revocation never carries over to a later re-enrollment of the same contact.
            recipientOptIn: (controls.optInRecordedAt(team.workspaceId, team.projectId, enrollment.binding.contactId)
              ?? Number.NEGATIVE_INFINITY) >= enrollment.verifiedAt,
            humanEscalation: stored?.humanEscalationReady ?? false,
            initiating,
            lastInboundAt,
            approvedTemplate: false,
          },
        };
      } catch {
        // An unreadable fact denies the send.
        return undefined;
      }
    },
  };
}
