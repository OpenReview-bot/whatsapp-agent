import type { Database } from 'bun:sqlite';
import { runMigrations } from '../persistence/sqlite/migrations';
import { isRecord } from '../domain/sqlite-values';
import type { AiUsageLedger, UnpricedUsagePolicy } from './usage-ledger';

export type BudgetScopeType = 'workspace' | 'account' | 'channel' | 'agent';

/**
 * #215: the agents that spend model calls and can carry their own budget. Each one records its
 * usage under this id, so a per-agent policy counts only that agent's spend.
 */
export const BUDGET_AGENT_IDS = ['moderator', 'capabilities', 'reflection', 'flywheel_judge', 'team', 'broadcast'] as const;
export type BudgetAgentId = typeof BUDGET_AGENT_IDS[number];
export function isBudgetAgentId(value: unknown): value is BudgetAgentId {
  return typeof value === 'string' && (BUDGET_AGENT_IDS as readonly string[]).includes(value);
}
export type BudgetWindowKind = 'daily' | 'monthly';
export type BudgetThresholdType = 'warn' | 'hard_stop' | 'unpriced_model';
export type BudgetIncidentStatus = 'open' | 'acknowledged' | 'resolved';

export interface BudgetPolicy {
  id: string;
  workspaceId: string;
  scopeType: BudgetScopeType;
  scopeId: string;
  windowKind: BudgetWindowKind;
  limitMicroUsd: number;
  reservedMicroUsd: number;
  warnPercent: number;
  hardStopEnabled: boolean;
  unpricedPolicy: UnpricedUsagePolicy;
  isActive: boolean;
  updatedAt: number;
}

export interface BudgetIncident {
  id: string;
  workspaceId: string;
  policyId: string;
  thresholdType: BudgetThresholdType;
  limitMicroUsd: number;
  observedMicroUsd: number;
  status: BudgetIncidentStatus;
  decisionItemId?: string;
  resolutionNote?: string;
  createdAt: number;
  resolvedAt?: number;
}

export interface BudgetReservationOutcome {
  allowed: boolean;
  reason?: 'budget_exhausted' | 'unpriced_model';
  incident?: BudgetIncident;
  reservationId?: string;
}

const MAX_INCIDENTS = 1_000;
/** How often admission re-reads policy rows another process may have changed. */
const POLICY_REFRESH_MS = 5_000;

/**
 * #215: the start of the budget window containing `now`, in UTC. A daily policy counts spend since
 * midnight UTC and a monthly one since the first of the month, so a daily limit resets each day
 * instead of behaving as a lifetime cap.
 */
export function budgetWindowStart(windowKind: BudgetWindowKind, now: number): number {
  const at = new Date(now);
  return windowKind === 'daily'
    ? Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate())
    : Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1);
}

/** When the window containing `now` ends and spend counting starts over. */
export function nextWindowStart(windowKind: BudgetWindowKind, now: number): number {
  const at = new Date(now);
  return windowKind === 'daily'
    ? Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate() + 1)
    : Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1);
}

export interface BudgetPolicyState {
  policy: BudgetPolicy;
  windowStart: number;
  resetsAt: number;
  spentMicroUsd: number;
  reservedMicroUsd: number;
  /** Null when the policy has no limit (0). */
  remainingMicroUsd: number | null;
  /** `exhausted` blocks new calls; `over_limit_warn_only` is over the limit with hard stop off. */
  status: 'ok' | 'warning' | 'exhausted' | 'over_limit_warn_only';
  openIncidents: BudgetIncident[];
}

const isScopeType = (value: unknown): value is BudgetScopeType => value === 'workspace' || value === 'account' || value === 'channel' || value === 'agent';
const isWindowKind = (value: unknown): value is BudgetWindowKind => value === 'daily' || value === 'monthly';
const isThreshold = (value: unknown): value is BudgetThresholdType => value === 'warn' || value === 'hard_stop' || value === 'unpriced_model';
const isStatus = (value: unknown): value is BudgetIncidentStatus => value === 'open' || value === 'acknowledged' || value === 'resolved';

function policyFromRow(row: unknown): BudgetPolicy | undefined {
  if (!isRecord(row)) return undefined;
  const { id, workspace_id: workspaceId, scope_type: scopeType, scope_id: scopeId, window_kind: windowKind,
    limit_micro_usd: limit, warn_percent: warn, hard_stop: hardStop, unpriced_policy: unpriced, is_active: active, updated_at: updatedAt } = row;
  if (typeof id !== 'string' || typeof workspaceId !== 'string' || !isScopeType(scopeType) ||
      typeof scopeId !== 'string' || !isWindowKind(windowKind) || typeof limit !== 'number' ||
      typeof warn !== 'number' || typeof hardStop !== 'number' || (unpriced !== 'warn' && unpriced !== 'block') ||
      typeof active !== 'number' || typeof updatedAt !== 'number') return undefined;
  return {
    id, workspaceId, scopeType, scopeId, windowKind,
    limitMicroUsd: limit, reservedMicroUsd: 0, warnPercent: warn, hardStopEnabled: hardStop === 1,
    unpricedPolicy: unpriced, isActive: active === 1, updatedAt,
  };
}

function incidentFromRow(row: unknown): BudgetIncident | undefined {
  if (!isRecord(row)) return undefined;
  const { id, workspace_id: workspaceId, policy_id: policyId, threshold_type: threshold, limit_micro_usd: limit,
    observed_micro_usd: observed, status, decision_item_id: decisionItemId, resolution_note: note, created_at: createdAt, resolved_at: resolvedAt } = row;
  if (typeof id !== 'string' || typeof workspaceId !== 'string' || typeof policyId !== 'string' || !isThreshold(threshold) || typeof limit !== 'number' || typeof observed !== 'number' || !isStatus(status) || typeof createdAt !== 'number') return undefined;
  return {
    id, workspaceId, policyId, thresholdType: threshold, limitMicroUsd: limit, observedMicroUsd: observed,
    status, createdAt,
    ...(typeof decisionItemId === 'string' ? { decisionItemId } : {}),
    ...(typeof note === 'string' ? { resolutionNote: note } : {}),
    ...(typeof resolvedAt === 'number' ? { resolvedAt } : {}),
  };
}

/**
 * Policy + reservation + incident store mirroring wa_agent.budget_policies /
 * wa_agent.budget_incidents. Fails closed on unpriced models when configured
 * with `unpricedPolicy: 'block'` and creates auditable incidents on warn/hard_stop.
 */
export class BudgetPolicyStore {
  private readonly policies = new Map<string, BudgetPolicy>();
  private readonly incidents: BudgetIncident[] = [];
  private readonly activeReservations = new Map<string, { policyId: string; amountMicroUsd: number }>();
  private readonly db?: Database;
  private policiesReadAt?: number;

  /**
   * #215: with a database, policies and incidents persist and reload on restart. Reservations stay
   * in memory on purpose: they belong to turns in flight, which a restart has already ended.
   */
  constructor(options: { db?: Database } = {}) {
    this.db = options.db;
    const db = this.db;
    if (!db) return;
    runMigrations(db, 'ai.budget_policies', [
      { version: 1, name: 'baseline', up: () => {
        db.run(`
          CREATE TABLE IF NOT EXISTS budget_policies (
            id TEXT PRIMARY KEY,
            workspace_id TEXT NOT NULL,
            scope_type TEXT NOT NULL,
            scope_id TEXT NOT NULL,
            window_kind TEXT NOT NULL,
            limit_micro_usd INTEGER NOT NULL,
            warn_percent INTEGER NOT NULL,
            hard_stop INTEGER NOT NULL,
            unpriced_policy TEXT NOT NULL,
            is_active INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            UNIQUE (workspace_id, scope_type, scope_id, window_kind)
          )
        `);
        db.run(`
          CREATE TABLE IF NOT EXISTS budget_incidents (
            id TEXT PRIMARY KEY,
            workspace_id TEXT NOT NULL,
            policy_id TEXT NOT NULL,
            threshold_type TEXT NOT NULL,
            limit_micro_usd INTEGER NOT NULL,
            observed_micro_usd INTEGER NOT NULL,
            status TEXT NOT NULL,
            decision_item_id TEXT,
            resolution_note TEXT,
            created_at INTEGER NOT NULL,
            resolved_at INTEGER
          )
        `);
        db.run('CREATE INDEX IF NOT EXISTS idx_budget_incidents_created ON budget_incidents(workspace_id, created_at)');
      } },
      // #890: open incidents are looked up by policy and threshold, and by id, beyond the cached window.
      { version: 2, name: 'open_incident_lookup', up: () => {
        db.run('CREATE INDEX IF NOT EXISTS idx_budget_incidents_open ON budget_incidents(status, policy_id, threshold_type)');
      } },
    ]);
    this.loadPolicies();
    const recent = db.query('SELECT * FROM budget_incidents ORDER BY created_at DESC, rowid DESC LIMIT ?').all(MAX_INCIDENTS);
    for (const row of recent.toReversed()) {
      const incident = incidentFromRow(row);
      if (incident) this.incidents.push(incident);
    }
  }

  /** Reads every policy row into the cache, keeping the reservations this process holds. */
  private loadPolicies(): void {
    for (const row of this.db?.query('SELECT * FROM budget_policies').all() ?? []) {
      const policy = policyFromRow(row);
      if (!policy) continue;
      const key = this.policyKey(policy.workspaceId, policy.scopeType, policy.scopeId, policy.windowKind);
      const cached = this.policies.get(key);
      this.policies.set(key, cached ? { ...policy, reservedMicroUsd: cached.reservedMicroUsd } : policy);
    }
  }

  /**
   * Another process may change a policy row: the Salla host writes a tenant's plan ceiling into that
   * tenant's database (docs/salla/04 §5). Admission re-reads the rows at most every few seconds, so a
   * new ceiling applies to a running process without a restart.
   */
  private refreshPolicies(now: number): void {
    const readAt = this.policiesReadAt;
    if (!this.db || (readAt !== undefined && now >= readAt && now - readAt < POLICY_REFRESH_MS)) return;
    this.policiesReadAt = now;
    this.loadPolicies();
  }

  private persistPolicy(policy: BudgetPolicy): void {
    this.db?.query(`
      INSERT INTO budget_policies (id, workspace_id, scope_type, scope_id, window_kind, limit_micro_usd, warn_percent, hard_stop, unpriced_policy, is_active, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET limit_micro_usd=excluded.limit_micro_usd, warn_percent=excluded.warn_percent,
        hard_stop=excluded.hard_stop, unpriced_policy=excluded.unpriced_policy, is_active=excluded.is_active, updated_at=excluded.updated_at
    `).run(policy.id, policy.workspaceId, policy.scopeType, policy.scopeId, policy.windowKind, policy.limitMicroUsd, policy.warnPercent,
      policy.hardStopEnabled ? 1 : 0, policy.unpricedPolicy, policy.isActive ? 1 : 0, policy.updatedAt);
  }

  private persistIncident(incident: BudgetIncident): void {
    this.db?.query(`
      INSERT INTO budget_incidents (id, workspace_id, policy_id, threshold_type, limit_micro_usd, observed_micro_usd, status, decision_item_id, resolution_note, created_at, resolved_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET observed_micro_usd=excluded.observed_micro_usd, status=excluded.status,
        resolution_note=excluded.resolution_note, resolved_at=excluded.resolved_at
    `).run(incident.id, incident.workspaceId, incident.policyId, incident.thresholdType, incident.limitMicroUsd, incident.observedMicroUsd,
      incident.status, incident.decisionItemId ?? null, incident.resolutionNote ?? null, incident.createdAt, incident.resolvedAt ?? null);
  }

  /** #890: reads one incident row the cache no longer holds; undefined without a database. */
  private storedIncident(sql: string, ...params: string[]): BudgetIncident | undefined {
    const row = this.db?.query(sql).get(...params);
    return row ? incidentFromRow(row) : undefined;
  }

  private policyKey(workspaceId: string, scopeType: BudgetScopeType, scopeId: string, windowKind: BudgetWindowKind): string {
    return `${workspaceId}:${scopeType}:${scopeId}:${windowKind}`;
  }

  upsertPolicy(
    input: {
      workspaceId?: string;
      scopeType: BudgetScopeType;
      scopeId: string;
      windowKind: BudgetWindowKind;
      limitMicroUsd: number;
      warnPercent?: number;
      hardStopEnabled?: boolean;
      unpricedPolicy?: UnpricedUsagePolicy;
      isActive?: boolean;
    },
    now = Date.now(),
  ): BudgetPolicy {
    const workspaceId = input.workspaceId ?? 'default';
    const key = this.policyKey(workspaceId, input.scopeType, input.scopeId, input.windowKind);
    const existing = this.policies.get(key);
    const warnPercent = Math.min(100, Math.max(1, Math.round(input.warnPercent ?? 80)));
    const policy: BudgetPolicy = {
      id: existing?.id ?? `bpol_${crypto.randomUUID()}`,
      workspaceId,
      scopeType: input.scopeType,
      scopeId: input.scopeId,
      windowKind: input.windowKind,
      limitMicroUsd: Math.max(0, Math.round(input.limitMicroUsd)),
      reservedMicroUsd: existing?.reservedMicroUsd ?? 0,
      warnPercent,
      hardStopEnabled: input.hardStopEnabled ?? true,
      unpricedPolicy: input.unpricedPolicy ?? 'block',
      isActive: input.isActive ?? true,
      updatedAt: now,
    };
    this.persistPolicy(policy);
    this.policies.set(key, policy);
    return { ...policy };
  }

  listPolicies(workspaceId = 'default'): BudgetPolicy[] {
    const out: BudgetPolicy[] = [];
    for (const p of this.policies.values()) {
      if (p.workspaceId === workspaceId) out.push({ ...p });
    }
    return out;
  }

  private openIncident(
    policy: BudgetPolicy,
    thresholdType: BudgetThresholdType,
    observedMicroUsd: number,
    now: number,
  ): BudgetIncident {
    const cached = this.incidents.find(
      (i) => i.policyId === policy.id && i.thresholdType === thresholdType && i.status === 'open',
    );
    // #890: an open incident older than the cached window still lives in the table.
    const existing = cached ?? this.storedIncident(
      "SELECT * FROM budget_incidents WHERE status = 'open' AND policy_id = ? AND threshold_type = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
      policy.id, thresholdType,
    );
    if (existing) {
      // Persist first: a failed write leaves the cached incident as it was.
      const proposed = { ...existing, observedMicroUsd: Math.max(existing.observedMicroUsd, observedMicroUsd) };
      this.persistIncident(proposed);
      existing.observedMicroUsd = proposed.observedMicroUsd;
      return { ...existing };
    }
    const incident: BudgetIncident = {
      id: `binc_${crypto.randomUUID()}`,
      workspaceId: policy.workspaceId,
      policyId: policy.id,
      thresholdType,
      limitMicroUsd: policy.limitMicroUsd,
      observedMicroUsd,
      status: 'open',
      createdAt: now,
    };
    this.persistIncident(incident);
    if (this.incidents.length >= MAX_INCIDENTS) {
      this.incidents.shift();
    }
    this.incidents.push(incident);
    return { ...incident };
  }

  reserve(
    input: {
      workspaceId?: string;
      scopeType: BudgetScopeType;
      scopeId: string;
      windowKind: BudgetWindowKind;
      observedSpendMicroUsd: number;
      estimatedCostMicroUsd: number;
      isModelPriced: boolean;
    },
    now = Date.now(),
  ): BudgetReservationOutcome {
    const workspaceId = input.workspaceId ?? 'default';
    const policy = this.policies.get(
      this.policyKey(workspaceId, input.scopeType, input.scopeId, input.windowKind),
    );
    if (!policy || !policy.isActive) {
      return { allowed: true };
    }

    if (!input.isModelPriced) {
      const incident = this.openIncident(policy, 'unpriced_model', input.observedSpendMicroUsd, now);
      if (policy.unpricedPolicy === 'block') {
        return { allowed: false, reason: 'unpriced_model', incident };
      }
    }

    const projected =
      Math.max(0, Math.round(input.observedSpendMicroUsd)) +
      policy.reservedMicroUsd +
      Math.max(0, Math.round(input.estimatedCostMicroUsd));

    if (policy.limitMicroUsd > 0 && projected > policy.limitMicroUsd) {
      const incident = this.openIncident(policy, 'hard_stop', projected, now);
      if (policy.hardStopEnabled) {
        return { allowed: false, reason: 'budget_exhausted', incident };
      }
    }

    const warnLimit = Math.floor((policy.limitMicroUsd * policy.warnPercent) / 100);
    let warnIncident: BudgetIncident | undefined;
    if (policy.limitMicroUsd > 0 && projected >= warnLimit) {
      warnIncident = this.openIncident(policy, 'warn', projected, now);
    }

    const reserveAmount = Math.max(0, Math.round(input.estimatedCostMicroUsd));
    const reservationId = `bres_${crypto.randomUUID()}`;
    policy.reservedMicroUsd += reserveAmount;
    policy.updatedAt = now;
    this.activeReservations.set(reservationId, { policyId: policy.id, amountMicroUsd: reserveAmount });

    return { allowed: true, reservationId, incident: warnIncident };
  }

  /**
   * #215: admission against every policy that applies to one turn: the workspace policy, the
   * account policy for its account and the agent policy for the spending agent, each in both daily
   * and monthly windows, each checked against
   * spend inside its own window. All succeed or none hold a reservation: when a later policy denies,
   * the reservations already taken are released. No applicable policy means allowed.
   */
  admit(
    input: {
      workspaceId?: string;
      accountId: string;
      /** The agent spending; its own `agent` policy applies too. */
      agentId?: string;
      /** Recorded spend since the window start; an `agent` scope asks for that agent's spend only. */
      spendSince: (windowStart: number, scope: { scopeType: BudgetScopeType; scopeId: string }) => number;
      estimatedCostMicroUsd: number;
      isModelPriced: boolean;
    },
    now = Date.now(),
  ): { allowed: boolean; reason?: BudgetReservationOutcome['reason']; incident?: BudgetIncident; reservationIds: string[] } {
    this.refreshPolicies(now);
    const workspaceId = input.workspaceId ?? 'default';
    const scopes: Array<{ scopeType: BudgetScopeType; scopeId: string }> = [
      { scopeType: 'workspace', scopeId: workspaceId },
      { scopeType: 'account', scopeId: input.accountId },
      ...(input.agentId ? [{ scopeType: 'agent' as const, scopeId: input.agentId }] : []),
    ];
    const reservationIds: string[] = [];
    let warnIncident: BudgetIncident | undefined;
    for (const scope of scopes) {
      for (const windowKind of ['daily', 'monthly'] as const) {
        if (!this.policies.has(this.policyKey(workspaceId, scope.scopeType, scope.scopeId, windowKind))) continue;
        const outcome = this.reserve({
          workspaceId, ...scope, windowKind,
          observedSpendMicroUsd: input.spendSince(budgetWindowStart(windowKind, now), scope),
          estimatedCostMicroUsd: input.estimatedCostMicroUsd,
          isModelPriced: input.isModelPriced,
        }, now);
        if (!outcome.allowed) {
          for (const id of reservationIds) this.releaseReservation(id, now);
          return { allowed: false, ...(outcome.reason ? { reason: outcome.reason } : {}), ...(outcome.incident ? { incident: outcome.incident } : {}), reservationIds: [] };
        }
        if (outcome.reservationId) reservationIds.push(outcome.reservationId);
        warnIncident ??= outcome.incident;
      }
    }
    return { allowed: true, ...(warnIncident ? { incident: warnIncident } : {}), reservationIds };
  }

  /**
   * #215 slice 3: where each active policy stands right now, read from the ledger. Spend comes from
   * `spendSince` for the policy's own window, so the view matches the ledger by construction.
   */
  state(
    workspaceId: string,
    spendSince: (windowStart: number, scope: { scopeType: BudgetScopeType; scopeId: string }) => number,
    now = Date.now(),
  ): BudgetPolicyState[] {
    const open = this.listIncidents(workspaceId, 'open');
    return this.listPolicies(workspaceId).filter((policy) => policy.isActive).map((policy) => {
      const windowStart = budgetWindowStart(policy.windowKind, now);
      const spentMicroUsd = Math.max(0, Math.round(spendSince(windowStart, { scopeType: policy.scopeType, scopeId: policy.scopeId })));
      const warnAtMicroUsd = Math.floor((policy.limitMicroUsd * policy.warnPercent) / 100);
      return {
        policy,
        windowStart,
        resetsAt: nextWindowStart(policy.windowKind, now),
        spentMicroUsd,
        reservedMicroUsd: policy.reservedMicroUsd,
        remainingMicroUsd: policy.limitMicroUsd > 0 ? Math.max(0, policy.limitMicroUsd - spentMicroUsd - policy.reservedMicroUsd) : null,
        status: policy.limitMicroUsd > 0 && spentMicroUsd + policy.reservedMicroUsd >= policy.limitMicroUsd
          ? (policy.hardStopEnabled ? 'exhausted' : 'over_limit_warn_only')
          : policy.limitMicroUsd > 0 && spentMicroUsd >= warnAtMicroUsd ? 'warning' : 'ok',
        openIncidents: open.filter((incident) => incident.policyId === policy.id),
      };
    });
  }

  releaseReservation(reservationId: string, now = Date.now()): boolean {
    const entry = this.activeReservations.get(reservationId);
    if (!entry) return false;
    this.activeReservations.delete(reservationId);
    for (const policy of this.policies.values()) {
      if (policy.id === entry.policyId) {
        policy.reservedMicroUsd = Math.max(0, policy.reservedMicroUsd - entry.amountMicroUsd);
        policy.updatedAt = now;
        break;
      }
    }
    return true;
  }

  listIncidents(workspaceId = 'default', status?: BudgetIncidentStatus): BudgetIncident[] {
    // #890: open incidents come from the table, so one older than the cached window still shows.
    if (status === 'open' && this.db) {
      return this.db.query("SELECT * FROM budget_incidents WHERE status = 'open' AND workspace_id = ? ORDER BY created_at, rowid")
        .all(workspaceId).flatMap((row) => incidentFromRow(row) ?? []);
    }
    const out: BudgetIncident[] = [];
    for (const i of this.incidents) {
      if (i.workspaceId === workspaceId && (!status || i.status === status)) {
        out.push({ ...i });
      }
    }
    return out;
  }

  resolveIncident(incidentId: string, note?: string, now = Date.now()): BudgetIncident | undefined {
    const incident = this.incidents.find((i) => i.id === incidentId)
      ?? this.storedIncident('SELECT * FROM budget_incidents WHERE id = ?', incidentId);
    if (!incident) return undefined;
    const proposed: BudgetIncident = { ...incident, status: 'resolved', resolutionNote: note, resolvedAt: now };
    this.persistIncident(proposed);
    Object.assign(incident, proposed);
    return { ...incident };
  }
}

/**
 * #215: budget state with spend read from a usage ledger: workspace and account scopes count the
 * workspace's billed spend, an agent scope counts only that agent's.
 */
export function budgetStateFromLedger(
  budgets: BudgetPolicyStore,
  ledger: Pick<AiUsageLedger, 'getAccountSpendMicroUsd'>,
  workspaceId: string,
  now = Date.now(),
): BudgetPolicyState[] {
  return budgets.state(workspaceId, (since, scope) => ledger.getAccountSpendMicroUsd(
    scope.scopeType === 'account' ? scope.scopeId : workspaceId,
    { billedOnly: true, since, ...(scope.scopeType === 'agent' ? { agentId: scope.scopeId } : {}) },
  ), now);
}
