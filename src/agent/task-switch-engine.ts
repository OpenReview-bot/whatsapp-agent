import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { defaultArabicNormalizer } from '../domain/arabic-normalizer';
import { isRecord } from '../domain/sqlite-values';
import type { TeamRosterMember } from './team-coordinator/executive/ceo-settings';
import { migrateOwnedDatabase } from '../persistence/sqlite/migrations';
import { openDatabase } from '../persistence/sqlite/datastore';
import { dataFilePath } from '../persistence/sqlite/data-files';

const TOKEN_RE = /[\w\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]+/g;
function tokenizeText(text: string): string[] {
  return defaultArabicNormalizer.normalize(text.toLowerCase()).match(TOKEN_RE) ?? [];
}

export type TaskClaimStatus =
  | 'active'
  | 'paused'
  | 'handoff_pending'
  | 'review_requested'
  | 'blocked'
  | 'stealable'
  | 'completed';

export type TaskPriorityLevel = 'urgent' | 'high' | 'normal' | 'low';

export interface TaskCheckpoint {
  summary: string;
  pendingIntent?: string;
  nextStep?: string;
  contextUris: string[];
  savedAt: number;
}

export interface TaskClaimRecord {
  id: string;
  brandId: string;
  title: string;
  description: string;
  chatId: string | null;
  assigneeId: string | null;
  assigneeName: string | null;
  status: TaskClaimStatus;
  priority: TaskPriorityLevel;
  requiredCapabilities: string[];
  stealReason: string | null;
  checkpoint: TaskCheckpoint | null;
  createdAt: number;
  updatedAt: number;
}

export interface AssigneeRecommendation {
  memberId: string;
  name: string;
  role: string;
  chatId: string;
  score: number;
  activeLoad: number;
  inWorkingHours: boolean;
  reasons: string[];
}

export interface RebalanceSuggestion {
  taskId: string;
  taskTitle: string;
  fromMemberId: string;
  toMemberId: string;
  toMemberName: string;
  reason: string;
}

interface TaskRow {
  id: string;
  brand_id: string;
  title: string;
  description: string;
  chat_id: string | null;
  assignee_id: string | null;
  assignee_name: string | null;
  status: TaskClaimStatus;
  priority: TaskPriorityLevel;
  capabilities_json: string;
  steal_reason: string | null;
  checkpoint_json: string | null;
  created_at: number;
  updated_at: number;
}

const PRIORITY_WEIGHT: Record<TaskPriorityLevel, number> = {
  urgent: 4,
  high: 3,
  normal: 2,
  low: 1,
};

function parseStringArray(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

function parseCheckpoint(raw: string | null): TaskCheckpoint | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return null;
    if (typeof parsed.summary !== 'string' || typeof parsed.savedAt !== 'number') return null;
    return {
      summary: parsed.summary,
      pendingIntent: typeof parsed.pendingIntent === 'string' ? parsed.pendingIntent : undefined,
      nextStep: typeof parsed.nextStep === 'string' ? parsed.nextStep : undefined,
      contextUris: Array.isArray(parsed.contextUris)
        ? parsed.contextUris.filter((u): u is string => typeof u === 'string')
        : [],
      savedAt: parsed.savedAt,
    };
  } catch {
    return null;
  }
}

function toRecord(row: TaskRow): TaskClaimRecord {
  return {
    id: row.id,
    brandId: row.brand_id,
    title: row.title,
    description: row.description,
    chatId: row.chat_id,
    assigneeId: row.assignee_id,
    assigneeName: row.assignee_name,
    status: row.status,
    priority: row.priority,
    requiredCapabilities: parseStringArray(row.capabilities_json),
    stealReason: row.steal_reason,
    checkpoint: parseCheckpoint(row.checkpoint_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function isInWorkingHours(hour: number, start: number, end: number): boolean {
  if (start === end) return true;
  if (start < end) return hour >= start && hour < end;
  return hour >= start || hour < end;
}

/**
 * TaskSwitchEngine (Ruflo @claude-flow/claims + TaskOrchestrator + MoERouter inspired)
 * Manages task claiming, instant context-checkpoint task switching, DAG dependencies,
 * MoE-style capability/load assignee scoring, work-stealing, and overload rebalancing.
 */
export class TaskSwitchEngine {
  private readonly db: Database;

  constructor({ dbPath = dataFilePath('taskClaims') }: { dbPath?: string } = {}) {
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = openDatabase(dbPath);
    migrateOwnedDatabase(this.db, 'agent.task_claims', [{ version: 1, name: 'baseline', up: (db) => {
      db.run(`
        CREATE TABLE IF NOT EXISTS task_claims (
          id TEXT PRIMARY KEY,
          brand_id TEXT NOT NULL,
          title TEXT NOT NULL,
          description TEXT NOT NULL,
          chat_id TEXT,
          assignee_id TEXT,
          assignee_name TEXT,
          status TEXT NOT NULL,
          priority TEXT NOT NULL,
          capabilities_json TEXT NOT NULL,
          steal_reason TEXT,
          checkpoint_json TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )
      `);
      db.run(`
        CREATE TABLE IF NOT EXISTS task_dependencies (
          task_id TEXT NOT NULL,
          depends_on_id TEXT NOT NULL,
          PRIMARY KEY (task_id, depends_on_id)
        )
      `);
      db.run('CREATE INDEX IF NOT EXISTS idx_task_claims_brand_status ON task_claims(brand_id, status)');
      db.run('CREATE INDEX IF NOT EXISTS idx_task_claims_assignee ON task_claims(assignee_id, status)');
    } }]);
  }

  close(): void {
    this.db.close();
  }

  createAndClaimTask(input: {
    id?: string;
    brandId?: string;
    title: string;
    description?: string;
    chatId?: string;
    assigneeId?: string;
    assigneeName?: string;
    priority?: TaskPriorityLevel;
    requiredCapabilities?: string[];
    status?: TaskClaimStatus;
    now?: number;
  }): TaskClaimRecord {
    const id = input.id?.trim() || `task-${randomUUID().slice(0, 8)}`;
    const brandId = input.brandId ?? 'default';
    const now = input.now ?? Date.now();
    const status: TaskClaimStatus = input.status ?? (input.assigneeId ? 'active' : 'paused');

    this.db.query(`
      INSERT INTO task_claims (
        id, brand_id, title, description, chat_id, assignee_id, assignee_name,
        status, priority, capabilities_json, steal_reason, checkpoint_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)
    `).run(
      id,
      brandId,
      input.title.trim(),
      (input.description ?? '').trim(),
      input.chatId ?? null,
      input.assigneeId ?? null,
      input.assigneeName ?? null,
      status,
      input.priority ?? 'normal',
      JSON.stringify(input.requiredCapabilities ?? []),
      now,
      now
    );

    const created = this.getTask(id);
    if (!created) throw new Error(`Failed to load created task: ${id}`);
    return created;
  }

  getTask(taskId: string): TaskClaimRecord | null {
    const row = this.db.query<TaskRow, [string]>('SELECT * FROM task_claims WHERE id = ? LIMIT 1').get(taskId);
    return row ? toRecord(row) : null;
  }

  listTasks(filters: { brandId?: string; status?: TaskClaimStatus; assigneeId?: string; limit?: number } = {}): TaskClaimRecord[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filters.brandId) { clauses.push('brand_id = ?'); params.push(filters.brandId); }
    if (filters.status) { clauses.push('status = ?'); params.push(filters.status); }
    if (filters.assigneeId) { clauses.push('assignee_id = ?'); params.push(filters.assigneeId); }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(200, filters.limit ?? 50));
    params.push(limit);

    const rows = this.db.query<TaskRow, Array<string | number>>(
      `SELECT * FROM task_claims ${where} ORDER BY updated_at DESC LIMIT ?`
    ).all(...params);
    return rows.map(toRecord);
  }

  /**
   * Atomically checkpoint and pause `fromTaskId` (if provided) and activate `toTaskId`.
   */
  pauseAndSwitch(input: {
    fromTaskId?: string;
    toTaskId: string;
    checkpoint?: Omit<TaskCheckpoint, 'savedAt'>;
    now?: number;
  }): { pausedTask: TaskClaimRecord | null; activeTask: TaskClaimRecord } {
    const now = input.now ?? Date.now();
    const run = this.db.transaction(() => {
      let pausedTask: TaskClaimRecord | null = null;
      if (input.fromTaskId) {
        const existingFrom = this.getTask(input.fromTaskId);
        if (!existingFrom) throw new Error(`Source task not found: ${input.fromTaskId}`);
        const cp: TaskCheckpoint = {
          summary: input.checkpoint?.summary ?? existingFrom.checkpoint?.summary ?? existingFrom.title,
          pendingIntent: input.checkpoint?.pendingIntent ?? existingFrom.checkpoint?.pendingIntent,
          nextStep: input.checkpoint?.nextStep ?? existingFrom.checkpoint?.nextStep,
          contextUris: input.checkpoint?.contextUris ?? existingFrom.checkpoint?.contextUris ?? [],
          savedAt: now,
        };
        this.db.query('UPDATE task_claims SET status = ?, checkpoint_json = ?, updated_at = ? WHERE id = ?')
          .run('paused', JSON.stringify(cp), now, input.fromTaskId);
        pausedTask = this.getTask(input.fromTaskId);
      }

      const target = this.getTask(input.toTaskId);
      if (!target) throw new Error(`Target task not found: ${input.toTaskId}`);
      if (this.isBlocked(input.toTaskId)) {
        throw new Error(`Target task ${input.toTaskId} is blocked by incomplete dependencies`);
      }

      this.db.query('UPDATE task_claims SET status = ?, updated_at = ? WHERE id = ?')
        .run('active', now, input.toTaskId);
      const activeTask = this.getTask(input.toTaskId);
      if (!activeTask) throw new Error(`Target task disappeared: ${input.toTaskId}`);
      return { pausedTask, activeTask };
    });

    return run();
  }

  resumeTask(taskId: string, now = Date.now()): { task: TaskClaimRecord; checkpoint: TaskCheckpoint | null } {
    const existing = this.getTask(taskId);
    if (!existing) throw new Error(`Task not found: ${taskId}`);
    if (this.isBlocked(taskId)) throw new Error(`Task ${taskId} is blocked by incomplete dependencies`);

    this.db.query('UPDATE task_claims SET status = ?, updated_at = ? WHERE id = ?').run('active', now, taskId);
    const updated = this.getTask(taskId);
    if (!updated) throw new Error(`Task disappeared: ${taskId}`);
    return { task: updated, checkpoint: updated.checkpoint };
  }

  completeTask(taskId: string, now = Date.now()): TaskClaimRecord {
    const existing = this.getTask(taskId);
    if (!existing) throw new Error(`Task not found: ${taskId}`);
    this.db.query('UPDATE task_claims SET status = ?, updated_at = ? WHERE id = ?').run('completed', now, taskId);
    return this.getTask(taskId) ?? existing;
  }

  /**
   * Add DAG dependency `taskId` -> `dependsOnId` with DFS cycle detection.
   */
  addDependency(taskId: string, dependsOnId: string): void {
    if (taskId === dependsOnId) throw new Error('Task cannot depend on itself');
    if (!this.getTask(taskId) || !this.getTask(dependsOnId)) {
      throw new Error('Both tasks must exist before adding dependency');
    }

    // Check if `dependsOnId` transitively depends on `taskId`
    const visited = new Set<string>();
    const stack = [dependsOnId];
    while (stack.length > 0) {
      const current = stack.pop();
      if (!current) continue;
      if (current === taskId) {
        throw new Error(`Dependency cycle detected: ${taskId} <-> ${dependsOnId}`);
      }
      if (visited.has(current)) continue;
      visited.add(current);
      const deps = this.getDependencies(current);
      for (const dep of deps) stack.push(dep);
    }

    this.db.query('INSERT OR IGNORE INTO task_dependencies (task_id, depends_on_id) VALUES (?, ?)')
      .run(taskId, dependsOnId);
  }

  getDependencies(taskId: string): string[] {
    const rows = this.db.query<{ depends_on_id: string }, [string]>(
      'SELECT depends_on_id FROM task_dependencies WHERE task_id = ?'
    ).all(taskId);
    return rows.map((r) => r.depends_on_id);
  }

  isBlocked(taskId: string): boolean {
    const deps = this.getDependencies(taskId);
    for (const depId of deps) {
      const dep = this.getTask(depId);
      if (dep && dep.status !== 'completed') return true;
    }
    return false;
  }

  /**
   * Return unblocked non-completed tasks sorted by priority weight then age.
   */
  getReadyQueue(brandId = 'default', limit = 20): TaskClaimRecord[] {
    const all = this.listTasks({ brandId, limit: 200 }).filter((t) => t.status !== 'completed');
    return all
      .filter((t) => !this.isBlocked(t.id))
      .toSorted((a, b) => PRIORITY_WEIGHT[b.priority] - PRIORITY_WEIGHT[a.priority] || a.createdAt - b.createdAt)
      .slice(0, limit);
  }

  markStealable(taskId: string, reason: string, now = Date.now()): TaskClaimRecord {
    const existing = this.getTask(taskId);
    if (!existing) throw new Error(`Task not found: ${taskId}`);
    if (existing.status === 'completed') throw new Error('Completed task cannot be marked stealable');
    this.db.query('UPDATE task_claims SET status = ?, steal_reason = ?, updated_at = ? WHERE id = ?')
      .run('stealable', reason.trim(), now, taskId);
    return this.getTask(taskId) ?? existing;
  }

  stealTask(taskId: string, newAssigneeId: string, newAssigneeName: string, now = Date.now()): TaskClaimRecord {
    const existing = this.getTask(taskId);
    if (!existing) throw new Error(`Task not found: ${taskId}`);
    if (existing.status !== 'stealable' && existing.status !== 'paused' && existing.status !== 'blocked') {
      throw new Error(`Task ${taskId} is not stealable in status ${existing.status}`);
    }
    this.db.query(
      'UPDATE task_claims SET assignee_id = ?, assignee_name = ?, status = ?, steal_reason = NULL, updated_at = ? WHERE id = ?'
    ).run(newAssigneeId, newAssigneeName, 'active', now, taskId);
    return this.getTask(taskId) ?? existing;
  }

  /**
   * MoE-inspired specialist scoring: matches required capabilities against member role/aliases,
   * penalizes active load, boosts working-hours availability and past completions.
   */
  recommendAssignee(
    roster: TeamRosterMember[],
    requiredCapabilities: string[],
    options: { now?: number; unavailableChatIds?: Set<string> } = {}
  ): AssigneeRecommendation[] {
    const now = options.now ?? Date.now();
    const hour = new Date(now).getHours();
    const reqTokens = new Set(
      requiredCapabilities.flatMap((cap) => tokenizeText(cap))
    );

    const activeTasks = this.listTasks({ status: 'active', limit: 200 });
    const completedTasks = this.listTasks({ status: 'completed', limit: 200 });

    const recommendations: AssigneeRecommendation[] = [];
    for (const member of roster) {
      if (!member.active) continue;
      if (options.unavailableChatIds?.has(member.chatId)) continue;

      // What the owner wrote about the member's responsibilities counts as capabilities too.
      const memberText = [member.name, member.role, ...member.aliases, member.context ?? ''].join(' ');
      const memberTokens = new Set(tokenizeText(memberText));
      let capMatches = 0;
      for (const req of reqTokens) {
        if (memberTokens.has(req)) capMatches++;
      }
      const capScore = reqTokens.size > 0 ? capMatches / reqTokens.size : 0.5;

      const activeLoad = activeTasks.filter((t) => t.assigneeId === member.id || t.assigneeId === member.chatId).length;
      const completedCount = completedTasks.filter((t) => t.assigneeId === member.id || t.assigneeId === member.chatId).length;
      const loadPenalty = Math.min(0.6, activeLoad * 0.18);
      const experienceBoost = Math.min(0.25, completedCount * 0.05);
      const inHours = isInWorkingHours(hour, member.workStartHour, member.workEndHour);
      const hoursFactor = inHours ? 0.2 : -0.15;

      const totalScore = Number(Math.max(0, capScore * 0.65 + hoursFactor + experienceBoost - loadPenalty).toFixed(3));
      const reasons: string[] = [];
      if (capMatches > 0) reasons.push(`capability_match:${capMatches}/${reqTokens.size}`);
      if (inHours) reasons.push('in_working_hours');
      else reasons.push('outside_working_hours');
      reasons.push(`active_load:${activeLoad}`);
      if (completedCount > 0) reasons.push(`completed:${completedCount}`);

      recommendations.push({
        memberId: member.id,
        name: member.name,
        role: member.role,
        chatId: member.chatId,
        score: totalScore,
        activeLoad,
        inWorkingHours: inHours,
        reasons,
      });
    }

    return recommendations.toSorted((a, b) => b.score - a.score || a.activeLoad - b.activeLoad);
  }

  /**
   * Identify overloaded roster members and suggest safe task reassignments.
   */
  rebalanceOverloaded(
    roster: TeamRosterMember[],
    maxActivePerMember = 3,
    now = Date.now()
  ): RebalanceSuggestion[] {
    const active = this.listTasks({ status: 'active', limit: 200 });
    const suggestions: RebalanceSuggestion[] = [];

    for (const member of roster) {
      if (!member.active) continue;
      const memberTasks = active.filter((t) => t.assigneeId === member.id || t.assigneeId === member.chatId);
      if (memberTasks.length <= maxActivePerMember) continue;

      const excess = memberTasks.slice(maxActivePerMember);
      for (const task of excess) {
        const candidates = this.recommendAssignee(
          roster.filter((r) => r.id !== member.id),
          task.requiredCapabilities,
          { now }
        );
        const best = candidates[0];
        if (!best || best.activeLoad >= maxActivePerMember) continue;
        suggestions.push({
          taskId: task.id,
          taskTitle: task.title,
          fromMemberId: member.id,
          toMemberId: best.memberId,
          toMemberName: best.name,
          reason: `Member ${member.name} has ${memberTasks.length} active tasks (> ${maxActivePerMember}); ${best.name} has load ${best.activeLoad}`,
        });
      }
    }

    return suggestions;
  }
}
