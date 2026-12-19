export type SafeguardActorType = 'agent' | 'owner' | 'system';
export type SafeguardAuditStatus = 'running' | 'succeeded' | 'failed' | 'unknown';

export interface SafeguardAuditEntry {
  id: string;
  workspaceId: string;
  toolName: string;
  actorType: SafeguardActorType;
  actorId: string;
  policyVersion: string;
  model: string;
  status: SafeguardAuditStatus;
  violation: boolean | null;
  findings: readonly string[];
  errorCode?: string;
  durationMs?: number;
  createdAt: number;
}

export interface RecordSafeguardAuditInput {
  workspaceId?: string;
  toolName: string;
  actorType: SafeguardActorType;
  actorId: string;
  policyVersion: string;
  model: string;
  status: SafeguardAuditStatus;
  violation: boolean | null;
  findings?: readonly string[];
  errorCode?: string;
  durationMs?: number;
}

const MAX_AUDITS = 2_000;
const MAX_FINDINGS = 16;
const MAX_FINDING_LEN = 120;

function sanitizeFindings(findings: readonly string[] | undefined): string[] {
  if (!findings) return [];
  const out: string[] = [];
  for (const item of findings) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    out.push(trimmed.slice(0, MAX_FINDING_LEN));
    if (out.length >= MAX_FINDINGS) break;
  }
  return out;
}

/**
 * Bounded, contentless audit ledger for safeguard-model evaluations on
 * mutating external tool calls (FL-073 / FL-077). Intentionally accepts no
 * prompt, argument, or output payload fields.
 */
export class ToolSafeguardAuditLedger {
  private readonly entries: SafeguardAuditEntry[] = [];

  record(input: RecordSafeguardAuditInput, now = Date.now()): SafeguardAuditEntry {
    const entry: SafeguardAuditEntry = {
      id: `sga_${crypto.randomUUID().slice(0, 8)}`,
      workspaceId: input.workspaceId ?? 'default',
      toolName: input.toolName.slice(0, 128),
      actorType: input.actorType,
      actorId: input.actorId.slice(0, 128),
      policyVersion: input.policyVersion.slice(0, 64),
      model: input.model.slice(0, 128),
      status: input.status,
      violation: input.violation,
      findings: sanitizeFindings(input.findings),
      errorCode: input.errorCode?.slice(0, 64),
      durationMs:
        typeof input.durationMs === 'number' && Number.isFinite(input.durationMs)
          ? Math.max(0, Math.round(input.durationMs))
          : undefined,
      createdAt: now,
    };

    if (this.entries.length >= MAX_AUDITS) {
      this.entries.shift();
    }
    this.entries.push(entry);
    return { ...entry, findings: [...entry.findings] };
  }

  list(options?: {
    workspaceId?: string;
    violationsOnly?: boolean;
    limit?: number;
  }): SafeguardAuditEntry[] {
    const workspaceId = options?.workspaceId ?? 'default';
    const limit = Math.min(200, Math.max(1, Math.floor(options?.limit ?? 50)));
    const out: SafeguardAuditEntry[] = [];
    for (let i = this.entries.length - 1; i >= 0; i -= 1) {
      const entry = this.entries[i];
      if (!entry || entry.workspaceId !== workspaceId) continue;
      if (options?.violationsOnly && entry.violation !== true) continue;
      out.push({ ...entry, findings: [...entry.findings] });
      if (out.length >= limit) break;
    }
    return out;
  }
}
