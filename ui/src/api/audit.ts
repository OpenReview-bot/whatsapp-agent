import { BASE_URL } from './http';

export const AUDIT_RESOURCE_TYPES = [
  'persona',
  'policy',
  'automation',
  'quick_reply',
  'template',
  'settings',
] as const;

export type AuditResourceType = (typeof AUDIT_RESOURCE_TYPES)[number];
export type AuditAction = 'create' | 'update' | 'delete' | 'sync';

export interface AuditFieldDiff {
  readonly field: string;
  readonly from: unknown;
  readonly to: unknown;
}

export interface AuditEntry {
  readonly id: string;
  readonly createdAt: number;
  readonly actor: string;
  readonly resourceType: AuditResourceType;
  readonly resourceId: string;
  readonly action: AuditAction;
  readonly diffs: readonly AuditFieldDiff[];
  readonly summary?: string;
}

export interface AuditCursor {
  readonly createdAt: number;
  readonly id: string;
}

export interface AuditListResponse {
  readonly entries: AuditEntry[];
  readonly nextCursor: AuditCursor | null;
}

export interface AuditQueryParams {
  readonly resourceType?: AuditResourceType;
  readonly action?: AuditAction;
  readonly limit?: number;
  readonly before?: number;
  readonly beforeId?: string;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isResourceType(value: unknown): value is AuditResourceType {
  return typeof value === 'string' && AUDIT_RESOURCE_TYPES.some((item) => item === value);
}

function isAction(value: unknown): value is AuditAction {
  return value === 'create' || value === 'update' || value === 'delete' || value === 'sync';
}

function parseEntry(value: unknown): AuditEntry | null {
  if (!isObject(value)) return null;
  if (typeof value.id !== 'string' || typeof value.createdAt !== 'number' || !Number.isFinite(value.createdAt)) return null;
  if (typeof value.actor !== 'string' || typeof value.resourceId !== 'string') return null;
  if (!isResourceType(value.resourceType) || !isAction(value.action)) return null;
  if (!Array.isArray(value.diffs)) return null;
  const diffs: AuditFieldDiff[] = [];
  for (const item of value.diffs) {
    if (isObject(item) && typeof item.field === 'string') {
      diffs.push({ field: item.field, from: item.from ?? null, to: item.to ?? null });
    }
  }
  return {
    id: value.id,
    createdAt: value.createdAt,
    actor: value.actor,
    resourceType: value.resourceType,
    resourceId: value.resourceId,
    action: value.action,
    diffs,
    ...(typeof value.summary === 'string' ? { summary: value.summary } : {}),
  };
}

function parseListResponse(raw: unknown): AuditListResponse {
  if (!isObject(raw) || !Array.isArray(raw.entries)) {
    throw new Error('Invalid audit response');
  }
  const entries = raw.entries.map(parseEntry).filter((item): item is AuditEntry => item !== null);
  const nextCursor = isObject(raw.nextCursor)
    && typeof raw.nextCursor.createdAt === 'number'
    && Number.isFinite(raw.nextCursor.createdAt)
    && typeof raw.nextCursor.id === 'string'
    ? { createdAt: raw.nextCursor.createdAt, id: raw.nextCursor.id }
    : null;
  return { entries, nextCursor };
}

function buildQuery(params: AuditQueryParams): string {
  const search = new URLSearchParams();
  if (params.resourceType) search.set('resourceType', params.resourceType);
  if (params.action) search.set('action', params.action);
  if (params.limit !== undefined) search.set('limit', String(params.limit));
  if (params.before !== undefined) search.set('before', String(params.before));
  if (params.beforeId) search.set('beforeId', params.beforeId);
  const qs = search.toString();
  return qs ? `?${qs}` : '';
}

export const auditApi = {
  async getSettingsAudit(params: AuditQueryParams = {}): Promise<AuditListResponse> {
    const res = await fetch(`${BASE_URL}/audit${buildQuery(params)}`);
    if (!res.ok) throw new Error(`Failed to fetch audit log (${res.status})`);
    const raw: unknown = await res.json();
    return parseListResponse(raw);
  },

  async getResourceAudit(
    resourceType: AuditResourceType,
    resourceId: string,
    params: Omit<AuditQueryParams, 'resourceType'> = {},
  ): Promise<AuditListResponse> {
    const path = `${BASE_URL}/audit/resource/${encodeURIComponent(resourceType)}/${encodeURIComponent(resourceId)}`;
    const res = await fetch(`${path}${buildQuery(params)}`);
    if (!res.ok) throw new Error(`Failed to fetch resource audit (${res.status})`);
    const raw: unknown = await res.json();
    return parseListResponse(raw);
  },
};
