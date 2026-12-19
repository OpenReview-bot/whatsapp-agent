import type { UnpricedUsagePolicy } from './usage-ledger';

export type BudgetScopeType = 'workspace' | 'account' | 'channel';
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

/**
 * Policy + reservation + incident store mirroring wa_agent.budget_policies /
 * wa_agent.budget_incidents. Fails closed on unpriced models when configured
 * with `unpricedPolicy: 'block'` and creates auditable incidents on warn/hard_stop.
 */
export class BudgetPolicyStore {
  private readonly policies = new Map<string, BudgetPolicy>();
  private readonly incidents: BudgetIncident[] = [];
  private readonly activeReservations = new Map<string, { policyId: string; amountMicroUsd: number }>();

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
      id: existing?.id ?? `bpol_${crypto.randomUUID().slice(0, 8)}`,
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
    const existing = this.incidents.find(
      (i) => i.policyId === policy.id && i.thresholdType === thresholdType && i.status === 'open',
    );
    if (existing) {
      existing.observedMicroUsd = Math.max(existing.observedMicroUsd, observedMicroUsd);
      return { ...existing };
    }
    const incident: BudgetIncident = {
      id: `binc_${crypto.randomUUID().slice(0, 8)}`,
      workspaceId: policy.workspaceId,
      policyId: policy.id,
      thresholdType,
      limitMicroUsd: policy.limitMicroUsd,
      observedMicroUsd,
      status: 'open',
      createdAt: now,
    };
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
    const reservationId = `bres_${crypto.randomUUID().slice(0, 8)}`;
    policy.reservedMicroUsd += reserveAmount;
    policy.updatedAt = now;
    this.activeReservations.set(reservationId, { policyId: policy.id, amountMicroUsd: reserveAmount });

    return { allowed: true, reservationId, incident: warnIncident };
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
    const out: BudgetIncident[] = [];
    for (const i of this.incidents) {
      if (i.workspaceId === workspaceId && (!status || i.status === status)) {
        out.push({ ...i });
      }
    }
    return out;
  }

  resolveIncident(incidentId: string, note?: string, now = Date.now()): BudgetIncident | undefined {
    const incident = this.incidents.find((i) => i.id === incidentId);
    if (!incident) return undefined;
    incident.status = 'resolved';
    incident.resolutionNote = note;
    incident.resolvedAt = now;
    return { ...incident };
  }
}
