/**
 * @experimental Not reachable from any production entry (see
 * docs/architecture/team-follow-up-verifier-wiring-inventory.md). Kept for the #260
 * unification decision (docs/adr/0001-unify-team-follow-up-systems.md); do not wire into
 * production without updating that inventory and tests/team-coordinator/module-inventory.test.ts.
 */
export interface CoordinatorMetricsSnapshot {
  intakeCount: number;
  p95IntakeLatencyMs: number;
  totalEstimatedCostUsd: number;
  dailyCostCeilingUsd: number;
  costKnown: boolean;
  budgetExhausted: boolean;
  policyDenyCounts: Record<string, number>;
}

export class CoordinatorMetricsRegistry {
  private readonly dailyCostCeilingUsd: number;
  private readonly latencies: number[] = [];
  private readonly denyCounts = new Map<string, number>();
  private totalEstimatedCostUsd = 0;
  private costKnown = true;

  constructor(options: { dailyCostCeilingUsd: number }) {
    this.dailyCostCeilingUsd = options.dailyCostCeilingUsd;
  }

  recordIntakeLatencyMs(ms: number): void {
    if (this.latencies.length >= 1000) this.latencies.shift();
    this.latencies.push(Math.max(0, ms));
  }

  recordPolicyDeny(code: string): void {
    this.denyCounts.set(code, (this.denyCounts.get(code) ?? 0) + 1);
  }

  recordModelUsage(usage: { estimatedCostUsd?: number; tokensIn: number; tokensOut: number }): void {
    if (usage.estimatedCostUsd === undefined) {
      this.costKnown = false;
      return;
    }
    this.totalEstimatedCostUsd += Math.max(0, usage.estimatedCostUsd);
  }

  isBudgetExhausted(): boolean {
    return this.totalEstimatedCostUsd >= this.dailyCostCeilingUsd;
  }

  snapshot(): CoordinatorMetricsSnapshot {
    const sorted = this.latencies.toSorted((a, b) => a - b);
    const p95Index = sorted.length === 0 ? 0 : Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95));
    return {
      intakeCount: this.latencies.length,
      p95IntakeLatencyMs: sorted[p95Index] ?? 0,
      totalEstimatedCostUsd: Number(this.totalEstimatedCostUsd.toFixed(6)),
      dailyCostCeilingUsd: this.dailyCostCeilingUsd,
      costKnown: this.costKnown,
      budgetExhausted: this.isBudgetExhausted(),
      policyDenyCounts: Object.fromEntries(this.denyCounts.entries()),
    };
  }
}

export interface ReleaseReadinessInput {
  mode: 'shadow' | 'copilot' | 'autopilot' | 'paused';
  transport: 'baileys' | 'meta-cloud';
  baileysComplianceApproved: boolean;
  dbHealthy: boolean;
  backupDrillPassed: boolean;
  customerRegressionPassed: boolean;
}

export interface ReleaseReadinessResult {
  ready: boolean;
  reasons: string[];
}

export function evaluateReleaseReadiness(input: ReleaseReadinessInput): ReleaseReadinessResult {
  const reasons: string[] = [];
  if (!input.dbHealthy) reasons.push('database_unavailable');
  if (!input.backupDrillPassed) reasons.push('backup_drill_incomplete');
  if (!input.customerRegressionPassed) reasons.push('customer_regression_failed');
  if ((input.mode === 'copilot' || input.mode === 'autopilot') && input.transport === 'baileys' && !input.baileysComplianceApproved) {
    reasons.push('baileys_compliance_unapproved');
  }
  return { ready: reasons.length === 0, reasons };
}
