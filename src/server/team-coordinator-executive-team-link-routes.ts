/**
 * #260 slice 3: the owner links an executive follow-up to the Team Coordinator task it serves.
 *
 * This is the project/task structure ADR-0001 Option 1 adds to the executive model. Executive
 * state stays in its own store and project state stays in the main database's `tc_*`
 * tables; the link records ids only (the store convergence decision on #260). A link is accepted
 * only when the task exists in a project the owner can manage and its assignee's current active
 * enrollment is the follow-up's own chat, so a follow-up can never point at someone else's task.
 * Linking changes no delivery by itself.
 */
import type { Database } from 'bun:sqlite';
import type { Context, Hono } from 'hono';
import { readRequestBodyTextWithCap, MediaTooLargeError } from '../agent/media-bounds';
import { isTeamCoordinatorId } from '../agent/team-coordinator/contracts';
import type { CeoExecutiveSettingsStore } from '../agent/team-coordinator/executive/ceo-settings';
import { listPendingTeamProposals } from '../agent/team-coordinator/executive/team-bridge';
import { isRecord, sqliteTransaction } from '../domain/sqlite-values';
import type { TeamCoordinatorDigestRoutes } from './team-coordinator-routes';

export interface ExecutiveTeamLinkRoutes extends TeamCoordinatorDigestRoutes {
  readonly canManageProject: TeamCoordinatorDigestRoutes['canReadProject'];
  readonly store: CeoExecutiveSettingsStore;
  readonly now?: () => number;
}

const PATH = '/api/team-coordinator/v1/executive/followups/:id/team-task';
const TOO_LARGE = Symbol('too-large');

async function readBody(c: Context): Promise<unknown> {
  if (!/^application\/json(?:\s*;|\s*$)/i.test(c.req.header('content-type') ?? '')) return undefined;
  try {
    return JSON.parse(await readRequestBodyTextWithCap(c.req.raw, 1024)) as unknown;
  } catch (error) {
    return error instanceof MediaTooLargeError ? TOO_LARGE : undefined;
  }
}

type LinkCheck = 'ok' | 'project' | 'task' | 'assignee';

/** The task's assignee, read from the stored task record. */
function taskAssignee(db: Database, workspaceId: string, projectId: string, objectiveId: string, taskId: string): string | undefined {
  const row = db.query<{ task_json: string }, [string, string, string, string]>(
    'SELECT task_json FROM tc_tasks WHERE workspace_id = ? AND project_id = ? AND objective_id = ? AND task_id = ?'
  ).get(workspaceId, projectId, objectiveId, taskId);
  if (!row) return undefined;
  const task: unknown = JSON.parse(row.task_json);
  return isRecord(task) && isTeamCoordinatorId(task.assigneeId) ? task.assigneeId : '';
}

/** The jid on the member's newest enrollment, when that enrollment is active. */
function enrolledJid(db: Database, workspaceId: string, projectId: string, memberId: string): string | undefined {
  if (!db.query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'tc_enrollments'").get()) return undefined;
  const row = db.query<{ active: number; jid: string | null }, [string, string, string]>(`
    SELECT active, json_extract(record_json, '$.binding.jid') AS jid FROM tc_enrollments
    WHERE workspace_id = ? AND project_id = ? AND member_id = ?
    ORDER BY revision DESC LIMIT 1
  `).get(workspaceId, projectId, memberId);
  return row?.active === 1 && typeof row.jid === 'string' ? row.jid : undefined;
}

export function registerExecutiveTeamLinkRoutes(
  app: Hono,
  auth: (c: Context) => boolean,
  config?: ExecutiveTeamLinkRoutes,
  effectiveOrigin?: (c: Context) => string,
): void {
  const owner = config && Object.freeze({ ...config.dashboardOwner });
  const usable = Boolean(config && owner && isTeamCoordinatorId(owner.workspaceId) && isTeamCoordinatorId(owner.actorId));
  const guard = (c: Context) => {
    c.header('Cache-Control', 'no-store');
    if (!usable) return c.json({ error: 'TEAM_LINK_UNAVAILABLE' }, 503);
    if (!auth(c)) return c.json({ error: 'OWNER_AUTH_REQUIRED' }, 401);
    const origin = c.req.header('origin'), site = c.req.header('sec-fetch-site');
    return effectiveOrigin && ((origin && origin !== effectiveOrigin(c)) || (site && site !== 'same-origin' && site !== 'none'))
      ? c.json({ error: 'CROSS_ORIGIN_FORBIDDEN' }, 403)
      : undefined;
  };
  const check = (db: Database, chatId: string, projectId: string, objectiveId: string, taskId: string): LinkCheck => {
    if (!config || !owner) return 'project';
    const scope = { ...owner, projectId };
    if (!Object.is(config.canReadProject(scope, db), true) || !Object.is(config.canManageProject(scope, db), true)) return 'project';
    const assignee = taskAssignee(db, owner.workspaceId, projectId, objectiveId, taskId);
    if (assignee === undefined) return 'task';
    if (!assignee || enrolledJid(db, owner.workspaceId, projectId, assignee) !== chatId) return 'assignee';
    return 'ok';
  };

  app.put(PATH, async (c) => {
    const denied = guard(c);
    if (denied || !config || !owner) return denied ?? c.json({ error: 'TEAM_LINK_UNAVAILABLE' }, 503);
    const body = await readBody(c);
    if (!auth(c)) return c.json({ error: 'OWNER_AUTH_REQUIRED' }, 401);
    if (body === TOO_LARGE) return c.json({ error: 'REQUEST_TOO_LARGE' }, 413);
    if (!isRecord(body) || Object.keys(body).length !== 3 || !isTeamCoordinatorId(body.projectId)
      || !isTeamCoordinatorId(body.objectiveId) || !isTeamCoordinatorId(body.taskId)) {
      return c.json({ error: 'INVALID_REQUEST' }, 400);
    }
    const { projectId, objectiveId, taskId } = body;
    try {
      const thread = config.store.getFollowUpThread(c.req.param('id'));
      if (!thread) return c.json({ error: 'FOLLOW_UP_NOT_FOUND' }, 404);
      if (thread.status !== 'active') return c.json({ error: 'FOLLOW_UP_NOT_ACTIVE' }, 409);
      const other = config.store.findActiveByTeamTask(taskId);
      if (other && other.id !== thread.id) return c.json({ error: 'TASK_ALREADY_LINKED' }, 409);
      if (config.store.listActiveLinkedThreads(thread.chatId).some(linked => linked.id !== thread.id)) {
        return c.json({ error: 'CHAT_ALREADY_LINKED' }, 409);
      }
      const db = config.database;
      const result = sqliteTransaction(db, 'deferred', () => check(db, thread.chatId, projectId, objectiveId, taskId));
      if (result === 'project') return c.json({ error: 'PROJECT_NOT_FOUND' }, 404);
      if (result === 'task') return c.json({ error: 'TASK_NOT_FOUND' }, 404);
      if (result === 'assignee') return c.json({ error: 'ASSIGNEE_MISMATCH' }, 409);
      const linked = config.store.setTeamTaskLink(thread.id, { projectId, objectiveId, taskId }, config.now?.() ?? Date.now());
      return linked ? c.json({ thread: linked }) : c.json({ error: 'FOLLOW_UP_NOT_FOUND' }, 404);
    } catch (error) {
      // A concurrent link took the chat or the task between the checks above and the write.
      if (error instanceof Error && error.message === 'team_link_conflict') return c.json({ error: 'TEAM_LINK_CONFLICT' }, 409);
      return c.json({ error: 'TEAM_LINK_UNAVAILABLE' }, 503);
    }
  });

  // #260 slice 3: linked follow-up messages waiting for the owner's approval of their exact text,
  // limited to projects the owner can manage.
  app.get('/api/team-coordinator/v1/executive/team-proposals', (c) => {
    c.header('Cache-Control', 'no-store');
    if (!usable || !config || !owner) return c.json({ error: 'TEAM_LINK_UNAVAILABLE' }, 503);
    if (!auth(c)) return c.json({ error: 'OWNER_AUTH_REQUIRED' }, 401);
    if (new URL(c.req.url).search) return c.json({ error: 'INVALID_REQUEST' }, 400);
    try {
      const db = config.database;
      const items = sqliteTransaction(db, 'deferred', () => listPendingTeamProposals(db, owner.workspaceId,
        config.now?.() ?? Date.now(), (projectId) => {
          const scope = { ...owner, projectId };
          return Object.is(config.canReadProject(scope, db), true) && Object.is(config.canManageProject(scope, db), true);
        }));
      return c.json({ items });
    } catch {
      return c.json({ error: 'TEAM_LINK_UNAVAILABLE' }, 503);
    }
  });

  app.delete(PATH, (c) => {
    const denied = guard(c);
    if (denied || !config) return denied ?? c.json({ error: 'TEAM_LINK_UNAVAILABLE' }, 503);
    try {
      const thread = config.store.getFollowUpThread(c.req.param('id'));
      if (!thread) return c.json({ error: 'FOLLOW_UP_NOT_FOUND' }, 404);
      const cleared = config.store.setTeamTaskLink(thread.id, null, config.now?.() ?? Date.now());
      return cleared ? c.json({ thread: cleared }) : c.json({ error: 'FOLLOW_UP_NOT_FOUND' }, 404);
    } catch {
      return c.json({ error: 'TEAM_LINK_UNAVAILABLE' }, 503);
    }
  });
}
