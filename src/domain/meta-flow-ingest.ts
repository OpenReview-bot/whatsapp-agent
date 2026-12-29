import { createHash, randomUUID } from 'node:crypto';
import type { MemoryStore } from './memory-store';
import type { SalesPipelineStore } from '../sales/pipeline-store';
import { INITIAL_STAGE } from '../sales/stage-machine';
import { scrubCredentials } from './learning-memory';
import { hashChatId, logEvent } from '../observability/safe-log';
import type { FlowFieldValue, MetaFlowSubmission, MetaFlowTargetRecord } from './meta-flow';
import type { MetaFlowStore } from './meta-flow-store';

/**
 * #900: deterministic, bounded `nfm_reply` ingestion into dossier, booking, or
 * lead records. Zero LLM parsing; zero raw form values or tokens in logs.
 */

export interface IngestMetaFlowInput {
  enabled: boolean;
  flowStore: MetaFlowStore;
  memoryStore: MemoryStore;
  salesPipeline?: SalesPipelineStore;
  brandId: string;
  chatId: string;
  nativeMessageId: string;
  flowId?: string;
  receivedAt: number;
  submission: MetaFlowSubmission;
}

export interface IngestMetaFlowOutcome {
  status: 'landed' | 'rejected' | 'disabled' | 'duplicate';
  targetRecord?: MetaFlowTargetRecord;
  targetId?: string;
  flowId?: string;
  fieldCount: number;
  droppedFields: number;
  reason?: string;
}

function formatFieldValue(value: FlowFieldValue): string {
  const raw = Array.isArray(value) ? value.join(', ') : String(value);
  return scrubCredentials(raw).slice(0, 300);
}

function buildDossierFacts(
  flowId: string,
  targetRecord: MetaFlowTargetRecord,
  fields: Record<string, FlowFieldValue>,
  fieldMap: Record<string, string> | undefined,
): string[] {
  const facts: string[] = [];
  for (const [key, value] of Object.entries(fields)) {
    const label = fieldMap?.[key] ?? key;
    const cleaned = formatFieldValue(value);
    if (!cleaned) continue;
    facts.push(`[flow:${flowId}:${targetRecord}] ${label}: ${cleaned}`.slice(0, 400));
  }
  return facts;
}

function mergeDossier(
  memoryStore: MemoryStore,
  chatId: string,
  fields: Record<string, FlowFieldValue>,
  newFacts: string[],
  now: number,
): void {
  const existing = memoryStore.getDossier(chatId);
  const rawName = fields.full_name ?? fields.name;
  const parsedName = typeof rawName === 'string' && rawName.trim()
    ? scrubCredentials(rawName.trim()).slice(0, 120) : undefined;
  const baseFacts = existing?.facts ?? [];
  const merged = [...baseFacts];
  for (const fact of newFacts) {
    if (!merged.includes(fact)) merged.push(fact);
  }
  memoryStore.saveDossier(existing
    ? {
      ...existing,
      name: existing.name || parsedName || chatId.split('@')[0] || chatId,
      facts: merged.slice(-50),
      updatedAt: now,
    }
    : {
      chatId,
      name: parsedName ?? chatId.split('@')[0] ?? chatId,
      stage: 'lead',
      facts: merged.slice(-50),
      commitments: [],
      updatedAt: now,
    });
}

function hashFlowToken(token: string | undefined): string | undefined {
  if (!token) return undefined;
  return createHash('sha256').update(token).digest('hex');
}

export function ingestMetaFlowSubmission(input: IngestMetaFlowInput): IngestMetaFlowOutcome {
  const fieldKeys = Object.keys(input.submission.fields);
  const fieldCount = fieldKeys.length;
  const droppedFields = input.submission.droppedFields;
  const flowTokenHash = hashFlowToken(input.submission.flowToken);

  if (input.flowStore.hasSubmission(input.nativeMessageId)) {
    logEvent('info', 'meta_flow_submission_duplicate', {
      chat: hashChatId(input.chatId),
      flowId: input.flowId ?? 'unknown',
      fieldCount,
    });
    return { status: 'duplicate', flowId: input.flowId, fieldCount, droppedFields };
  }

  if (!input.enabled) {
    input.flowStore.recordSubmission({
      id: randomUUID(),
      chatId: input.chatId,
      nativeMessageId: input.nativeMessageId,
      flowId: input.flowId,
      flowTokenHash,
      fieldKeys,
      fieldCount,
      droppedFields,
      status: 'disabled',
      reason: 'flows_disabled',
      receivedAt: input.receivedAt,
    });
    logEvent('info', 'meta_flow_submission_skipped', {
      chat: hashChatId(input.chatId),
      reason: 'flows_disabled',
      fieldCount,
    });
    return { status: 'disabled', flowId: input.flowId, fieldCount, droppedFields, reason: 'flows_disabled' };
  }

  const flow = input.flowId ? input.flowStore.getFlow(input.flowId) : undefined;
  if (!flow || !flow.targetRecord) {
    const reason = flow ? 'unmapped_target_record' : 'unknown_flow';
    input.flowStore.recordSubmission({
      id: randomUUID(),
      chatId: input.chatId,
      nativeMessageId: input.nativeMessageId,
      flowId: input.flowId,
      flowTokenHash,
      fieldKeys,
      fieldCount,
      droppedFields,
      status: 'rejected',
      reason,
      receivedAt: input.receivedAt,
    });
    logEvent('warn', 'meta_flow_submission_rejected', {
      chat: hashChatId(input.chatId),
      flowId: input.flowId ?? 'unknown',
      reason,
      fieldCount,
    });
    return { status: 'rejected', flowId: input.flowId, fieldCount, droppedFields, reason };
  }

  const targetRecord = flow.targetRecord;
  const facts = buildDossierFacts(flow.flowId, targetRecord, input.submission.fields, flow.fieldMap);
  mergeDossier(input.memoryStore, input.chatId, input.submission.fields, facts, input.receivedAt);

  let targetId: string = input.chatId;
  if (targetRecord === 'lead') {
    input.memoryStore.getCrmStore().addTagToContact(input.chatId, 'flow-lead');
    if (input.salesPipeline) {
      const existingDeal = input.salesPipeline.getDeal(input.brandId, input.chatId);
      const deal = input.salesPipeline.upsertDeal({
        brandId: input.brandId,
        chatId: input.chatId,
        stage: existingDeal?.stage ?? INITIAL_STAGE,
        intentScore: existingDeal?.intentScore ?? 50,
        detectedSignals: existingDeal?.detectedSignals ?? [],
        recommendedSkus: existingDeal?.recommendedSkus ?? [],
        discountAppliedPct: existingDeal?.discountAppliedPct ?? 0,
        nextBestAction: existingDeal?.nextBestAction ?? `Review flow submission ${flow.flowId}`,
      }, { actor: 'meta-flow', reason: `flow:${flow.flowId}` });
      targetId = deal.chatId;
    }
  } else if (targetRecord === 'booking') {
    input.memoryStore.getCrmStore().addTagToContact(input.chatId, 'flow-booking');
  }

  const inserted = input.flowStore.recordSubmission({
    id: randomUUID(),
    chatId: input.chatId,
    nativeMessageId: input.nativeMessageId,
    flowId: flow.flowId,
    flowTokenHash,
    targetRecord,
    targetId,
    fieldKeys,
    fieldCount,
    droppedFields,
    status: 'landed',
    receivedAt: input.receivedAt,
  });

  if (!inserted) {
    return { status: 'duplicate', flowId: flow.flowId, fieldCount, droppedFields };
  }

  logEvent('info', 'meta_flow_submission_ingested', {
    chat: hashChatId(input.chatId),
    flowId: flow.flowId,
    targetRecord,
    fieldCount,
    droppedFields,
    status: 'landed',
  });
  return { status: 'landed', flowId: flow.flowId, targetRecord, targetId, fieldCount, droppedFields };
}
