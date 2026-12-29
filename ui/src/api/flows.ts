import { validateFlowSendPayload, type FlowSendPayload } from '../../../src/domain/meta-flow';
import type { FlowListItem } from '../lib/flow-composer';
import { ApiError } from './http';

const BASE_URL = '/api';

export interface FlowsListResponse {
  enabled: boolean;
  available: boolean;
  unavailableReason?: string;
  flows: FlowListItem[];
}

export interface FlowSyncResponse {
  synced: number;
  complete: boolean;
  flows: FlowListItem[];
}

export interface FlowSendReceipt {
  success: boolean;
  state: string;
  intentId: string;
  needsReconciliation: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isFlowListItem(value: unknown): value is FlowListItem {
  return isRecord(value)
    && typeof value.flowId === 'string'
    && typeof value.name === 'string'
    && typeof value.status === 'string'
    && typeof value.structureValid === 'boolean'
    && typeof value.sendable === 'boolean';
}

async function readCheckedJson<T>(res: Response, fallback: string, guard: (value: unknown) => value is T): Promise<T> {
  const body: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const message = isRecord(body) && typeof body.error === 'string' ? body.error : fallback;
    throw new ApiError(message, res.status);
  }
  if (!guard(body)) {
    throw new ApiError('Unexpected response shape', res.status);
  }
  return body;
}

function isFlowsListResponse(value: unknown): value is FlowsListResponse {
  return isRecord(value)
    && typeof value.enabled === 'boolean'
    && typeof value.available === 'boolean'
    && (value.unavailableReason === undefined || typeof value.unavailableReason === 'string')
    && Array.isArray(value.flows)
    && value.flows.every(isFlowListItem);
}

function isFlowSyncResponse(value: unknown): value is FlowSyncResponse {
  return isRecord(value)
    && typeof value.synced === 'number'
    && typeof value.complete === 'boolean'
    && Array.isArray(value.flows)
    && value.flows.every(isFlowListItem);
}

function isFlowSendReceipt(value: unknown): value is FlowSendReceipt {
  return isRecord(value)
    && typeof value.success === 'boolean'
    && typeof value.state === 'string'
    && typeof value.intentId === 'string'
    && typeof value.needsReconciliation === 'boolean';
}

export const flowsApi = {
  async listFlows(): Promise<FlowsListResponse> {
    const res = await fetch(`${BASE_URL}/flows`, { cache: 'no-store' });
    return readCheckedJson(res, 'Failed to load WhatsApp Flows', isFlowsListResponse);
  },

  async syncFlows(): Promise<FlowSyncResponse> {
    const res = await fetch(`${BASE_URL}/flows/sync`, { method: 'POST' });
    return readCheckedJson(res, 'Failed to sync WhatsApp Flows', isFlowSyncResponse);
  },

  async sendFlow(chatId: string, payload: FlowSendPayload, mutationId: string): Promise<FlowSendReceipt> {
    const validated = validateFlowSendPayload(payload);
    if (!validated.ok || !mutationId.trim()) throw new ApiError('Invalid flow payload', 400);
    const res = await fetch(`${BASE_URL}/chats/${encodeURIComponent(chatId)}/flow`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': mutationId },
      redirect: 'error',
      body: JSON.stringify({ payload: validated.value }),
    });
    return readCheckedJson(res, 'Failed to send flow', isFlowSendReceipt);
  },
};
