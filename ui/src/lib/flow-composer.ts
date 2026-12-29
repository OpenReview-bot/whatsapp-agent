import {
  validateFlowSendPayload,
  type FlowSendPayload,
} from '../../../src/domain/meta-flow';

export interface FlowListItem {
  flowId: string;
  name: string;
  status: string;
  structureValid: boolean;
  sendable: boolean;
  missingSince?: number;
  targetRecord?: 'dossier' | 'booking' | 'lead';
  blockReason?: string | null;
}

const DIRECT_CHAT_ID = /^\d{5,20}@s\.whatsapp\.net$/;

export function canComposeFlow(
  chatId: string | undefined,
  isGroup: boolean,
  flowCapabilityEnabled: boolean | undefined,
): boolean {
  return flowCapabilityEnabled === true && !isGroup && DIRECT_CHAT_ID.test(chatId ?? '');
}

export function selectableFlows<T extends FlowListItem>(flows: readonly T[]): T[] {
  return flows.filter(
    (flow) => flow.status === 'published' && flow.structureValid && flow.sendable && flow.missingSince === undefined,
  );
}

export function draftFlowSendPayload(
  flowId: string,
  body: string,
  cta: string,
): { ok: true; value: FlowSendPayload } | { ok: false } {
  const result = validateFlowSendPayload({ flowId, body, cta });
  return result.ok ? { ok: true, value: result.value } : { ok: false };
}

export function flowReceiptStatus(state: string): 'sent' | 'rejected' | 'pending' {
  if (state === 'accepted' || state === 'delivered' || state === 'read') return 'sent';
  return state === 'failed' || state === 'superseded' ? 'rejected' : 'pending';
}
