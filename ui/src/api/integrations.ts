import { ApiError } from './client';

/**
 * #224: browser client for the integration authoring surfaces (#221 drafts, #222 sandbox runs,
 * #223 revisions). Every answer is shape-checked before the page uses it; server refusals keep
 * their code so the page can name what is missing.
 */
const BASE = '/api/integrations';

export type ToolEffect = 'read' | 'write' | 'destructive';
export type RiskSeverity = 'blocking' | 'warning' | 'info';
export type RevisionState = 'approved' | 'active' | 'inactive' | 'revoked';

export interface IntegrationSpecInput {
  manifestVersion: 1;
  id: string;
  name: string;
  description?: string;
  capabilities: string[];
  secrets: string[];
  endpoints: Array<{ ref: string; purpose?: string }>;
  tools: Array<{ name: string; effect: ToolEffect; endpoint?: string; secret?: string; description?: string }>;
}

export interface DraftSummary {
  id: string;
  integrationId: string;
  name: string;
  revision: number;
  state: 'current' | 'superseded';
  manifestDigest: string;
  blocked: boolean;
  riskCounts: { blocking: number; warning: number; info: number };
  createdAt: number;
}

export interface RiskFinding { code: string; severity: RiskSeverity; path: string; message: string }

export interface DraftDetail {
  id: string;
  integrationId: string;
  revision: number;
  state: 'current' | 'superseded';
  manifest: {
    id: string;
    name: string;
    description?: string;
    capabilities: string[];
    secrets: string[];
    endpoints: Array<{ ref: string; purpose?: string }>;
    tools: Array<{ name: string; effect: ToolEffect; endpoint?: string; secret?: string; description?: string }>;
  };
  manifestDigest: string;
  risk: RiskFinding[];
  blocked: boolean;
  createdAt: number;
}

export interface SandboxCheck { kind: string; subject: string; passed: boolean; code: string; status?: number }
export interface Verification { id: string; verdict: 'passed' | 'failed'; checks: SandboxCheck[]; manifestDigest: string; finishedAt: number }
export interface Revision {
  draftId: string;
  integrationId: string;
  revision: number;
  state: RevisionState;
  manifestDigest: string;
  approvedAt: number;
  activatedAt: number | null;
  revokedAt: number | null;
  revokeReason: string | null;
}
export interface AuditEntry { id: string; action: string; actor: string; draftId: string; detail: string | null; at: number }
export interface ImportError { code: string; path: string; message: string }

const obj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown, max = 10_000): v is string => typeof v === 'string' && v.length <= max;
const num = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const digest = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const nullableNum = (v: unknown): v is number | null => v === null || num(v);
const oneOf = <T extends string>(choices: readonly T[], v: unknown): v is T => choices.some(choice => choice === v);
const EFFECTS = ['read', 'write', 'destructive'] as const;
const SEVERITIES = ['blocking', 'warning', 'info'] as const;
const STATES = ['approved', 'active', 'inactive', 'revoked'] as const;

const isSummary = (v: unknown): v is DraftSummary => obj(v) && str(v.id, 64) && str(v.integrationId, 64) && str(v.name, 200)
  && num(v.revision) && oneOf(['current', 'superseded'], v.state) && digest(v.manifestDigest) && typeof v.blocked === 'boolean'
  && obj(v.riskCounts) && num(v.riskCounts.blocking) && num(v.riskCounts.warning) && num(v.riskCounts.info) && num(v.createdAt);
const isFinding = (v: unknown): v is RiskFinding => obj(v) && str(v.code, 64) && oneOf(SEVERITIES, v.severity) && str(v.path, 200) && str(v.message, 500);
const isTool = (v: unknown) => obj(v) && str(v.name, 64) && oneOf(EFFECTS, v.effect)
  && (v.endpoint === undefined || str(v.endpoint, 2000)) && (v.secret === undefined || str(v.secret, 200));
const isManifest = (v: unknown): v is DraftDetail['manifest'] => obj(v) && str(v.id, 64) && str(v.name, 200)
  && (v.description === undefined || str(v.description, 2000))
  && Array.isArray(v.capabilities) && v.capabilities.every(c => str(c, 200)) && Array.isArray(v.secrets) && v.secrets.every(c => str(c, 200))
  && Array.isArray(v.endpoints) && v.endpoints.every(e => obj(e) && str(e.ref, 2000)) && Array.isArray(v.tools) && v.tools.every(isTool);
const isDetail = (v: unknown): v is DraftDetail => obj(v) && str(v.id, 64) && str(v.integrationId, 64) && num(v.revision)
  && oneOf(['current', 'superseded'], v.state) && isManifest(v.manifest) && digest(v.manifestDigest)
  && Array.isArray(v.risk) && v.risk.every(isFinding) && typeof v.blocked === 'boolean' && num(v.createdAt);
const isCheck = (v: unknown): v is SandboxCheck => obj(v) && str(v.kind, 32) && str(v.subject, 2000) && typeof v.passed === 'boolean'
  && str(v.code, 64) && (v.status === undefined || num(v.status));
const isVerification = (v: unknown): v is Verification => obj(v) && str(v.id, 64) && oneOf(['passed', 'failed'], v.verdict)
  && Array.isArray(v.checks) && v.checks.every(isCheck) && digest(v.manifestDigest) && num(v.finishedAt);
const isRevision = (v: unknown): v is Revision => obj(v) && str(v.draftId, 64) && str(v.integrationId, 64) && num(v.revision)
  && oneOf(STATES, v.state) && digest(v.manifestDigest) && num(v.approvedAt) && nullableNum(v.activatedAt)
  && nullableNum(v.revokedAt) && (v.revokeReason === null || str(v.revokeReason, 500));
const isAudit = (v: unknown): v is AuditEntry => obj(v) && str(v.id, 64) && str(v.action, 32) && str(v.actor, 32)
  && str(v.draftId, 64) && (v.detail === null || str(v.detail, 500)) && num(v.at);

type Send = (url: string, init: RequestInit) => Promise<Response>;

/** An import the server refused, with each located error (never an echoed value). */
export class SpecRejected extends Error {
  readonly errors: ImportError[];
  constructor(errors: ImportError[]) { super('Integration spec rejected'); this.errors = errors; }
}

const invalid = () => new ApiError('Invalid integration response', 200);
const draftPath = (id: string) => {
  if (!/^[0-9a-f-]{36}$/.test(id)) throw new TypeError('invalid_draft');
  return `/manifest-drafts/${id}`;
};

const revisionOf = (value: unknown): Revision => {
  if (!obj(value) || !isRevision(value.revision)) throw invalid();
  return value.revision;
};

export function createIntegrationsClient(send: Send = (url, init) => fetch(url, init)) {
  async function request(path: string, method: 'GET' | 'POST', body?: string, signal?: AbortSignal): Promise<unknown> {
    signal?.throwIfAborted();
    const response = await send(BASE + path, {
      method, cache: 'no-store', credentials: 'same-origin', redirect: 'error', signal,
      ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body }),
    });
    signal?.throwIfAborted();
    const json = /^application\/json(?:\s*;|\s*$)/i.test(response.headers.get('content-type') ?? '');
    const value: unknown = json ? await response.json().catch(() => undefined) : undefined;
    signal?.throwIfAborted();
    if (!response.ok) {
      if (response.status === 422 && obj(value) && value.error === 'INVALID_SPEC' && Array.isArray(value.errors)) {
        throw new SpecRejected(value.errors.filter((e): e is ImportError => obj(e) && str(e.code, 64) && str(e.path, 200) && str(e.message, 500)).slice(0, 50));
      }
      throw new ApiError('Integration request failed', response.status, obj(value) && typeof value.error === 'string' ? value.error : undefined);
    }
    if (!json) throw new ApiError('Invalid integration response', response.status);
    return value;
  }
  return {
    async importSpec(spec: IntegrationSpecInput | string, signal?: AbortSignal): Promise<{ draft: DraftDetail; created: boolean }> {
      const value = await request('/manifest-drafts', 'POST', typeof spec === 'string' ? spec : JSON.stringify(spec), signal);
      if (!obj(value) || !isDetail(value.draft) || typeof value.created !== 'boolean') throw invalid();
      return { draft: value.draft, created: value.created };
    },
    async listDrafts(offset = 0, signal?: AbortSignal): Promise<{ items: DraftSummary[]; total: number; nextOffset: number | null }> {
      const value = await request(`/manifest-drafts?offset=${offset}`, 'GET', undefined, signal);
      if (!obj(value) || !Array.isArray(value.items) || value.items.length > 50 || !value.items.every(isSummary)
        || !num(value.total) || !nullableNum(value.nextOffset)) throw invalid();
      return { items: value.items, total: value.total, nextOffset: value.nextOffset };
    },
    async getDraft(id: string, signal?: AbortSignal): Promise<{ draft: DraftDetail; latestVerification: Verification | null; revision: Revision | null }> {
      const value = await request(draftPath(id), 'GET', undefined, signal);
      if (!obj(value) || !isDetail(value.draft) || value.draft.id !== id
        || !(value.latestVerification === null || isVerification(value.latestVerification))
        || !(value.revision === null || value.revision === undefined || isRevision(value.revision))) throw invalid();
      return { draft: value.draft, latestVerification: value.latestVerification, revision: value.revision ?? null };
    },
    async verify(id: string, signal?: AbortSignal): Promise<Verification> {
      const value = await request(`${draftPath(id)}/verify`, 'POST', undefined, signal);
      if (!obj(value) || !isVerification(value.verification)) throw invalid();
      return value.verification;
    },
    approve: async (id: string, signal?: AbortSignal) => revisionOf(await request(`${draftPath(id)}/approve`, 'POST', undefined, signal)),
    activate: async (id: string, signal?: AbortSignal) => revisionOf(await request(`${draftPath(id)}/activate`, 'POST', undefined, signal)),
    async revoke(id: string, reason: string, signal?: AbortSignal): Promise<Revision> {
      const trimmed = reason.trim();
      if (!trimmed || trimmed.length > 500) throw new TypeError('invalid_reason');
      return revisionOf(await request(`${draftPath(id)}/revoke`, 'POST', JSON.stringify({ reason: trimmed }), signal));
    },
    async rollback(integrationId: string, signal?: AbortSignal): Promise<Revision> {
      if (!/^[a-z][a-z0-9-]{1,62}[a-z0-9]$/.test(integrationId)) throw new TypeError('invalid_integration');
      return revisionOf(await request(`/${integrationId}/rollback`, 'POST', undefined, signal));
    },
    async lifecycle(integrationId: string, signal?: AbortSignal): Promise<{ active: Revision | null; audit: AuditEntry[] }> {
      if (!/^[a-z][a-z0-9-]{1,62}[a-z0-9]$/.test(integrationId)) throw new TypeError('invalid_integration');
      const value = await request(`/${integrationId}/lifecycle`, 'GET', undefined, signal);
      if (!obj(value) || !(value.active === null || isRevision(value.active)) || !Array.isArray(value.audit) || value.audit.length > 200
        || !value.audit.every(isAudit)) throw invalid();
      return { active: value.active, audit: value.audit };
    },
  };
}

export const integrationsApi = createIntegrationsClient();
