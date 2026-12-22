import { parseStage } from '../../crm/crm-routes';
import {
  canonicalizeChatId,
  type McpToolDefinition,
  optionalBoolean,
  optionalNumber,
  optionalString,
  requiredString,
} from '../tool-registry';
import { recordDraftDecision } from '../../agent/team-coordinator/executive/owner-preferences';
import { contactRetrievalFor } from './contact-retrieval';
import { DossierReextractionService } from '../../domain/dossier-reextract';

export const chatsExtendedTools: McpToolDefinition[] = [
  {
    name: 'whatsapp_list_drafts',
    description: 'List all pending AI reply drafts waiting for approval or rejection.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {} },
    handler: async (_args, ctx) => ({
      drafts: ctx.memoryStore.getPendingDrafts(),
    }),
  },
  {
    name: 'whatsapp_get_draft_calibration',
    description: 'Draft-outcome calibration report (#297): per-intent accuracy by model-confidence bucket, auto-send coverage, estimated error at a threshold, and which intents have enough decided drafts to calibrate. Read-only shadow data; the gate itself is unchanged.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        intent: { type: 'string', description: 'Optional intent to limit the report to' },
        threshold: { type: 'number', description: 'Confidence threshold for the error estimate (0-1, default 0.75)' },
        since: { type: 'number', description: 'Only decisions at or after this epoch-ms time' },
        until: { type: 'number', description: 'Only decisions at or before this epoch-ms time' },
      },
    },
    handler: async (args, ctx) => {
      const threshold = optionalNumber(args.threshold, 'threshold') ?? 0.75;
      if (threshold < 0 || threshold > 1) throw new Error('threshold must be between 0 and 1');
      const intent = optionalString(args.intent, 'intent');
      if (intent !== undefined && intent.length > 64) throw new Error('intent is too long');
      return ctx.memoryStore.getDraftCalibration({
        intent,
        threshold,
        since: optionalNumber(args.since, 'since'),
        until: optionalNumber(args.until, 'until'),
      });
    },
  },
  {
    name: 'whatsapp_get_shadow_calibration',
    description: 'Shadow calibrator evaluation (#297): the would-be calibrated autopilot threshold per intent and pooled — lowest candidate whose Wilson error upper bound meets the target error rate with at least 50 decided drafts above it — with projected auto-send coverage and error deltas against the current threshold on recorded data. Shadow only: the report carries applied:false and never changes gate behavior; activation awaits the #297 decision brief.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        intent: { type: 'string', description: 'Optional intent to limit the report to' },
        targetErrorRate: { type: 'number', description: 'Target edited-or-rejected rate for auto-sent replies (above 0, at most 0.5, default 0.05)' },
        currentThreshold: { type: 'number', description: 'Live gate threshold the candidate is compared against (0-1, default 0.75)' },
        since: { type: 'number', description: 'Only decisions at or after this epoch-ms time' },
        until: { type: 'number', description: 'Only decisions at or before this epoch-ms time' },
      },
    },
    handler: async (args, ctx) => {
      const targetErrorRate = optionalNumber(args.targetErrorRate, 'targetErrorRate') ?? 0.05;
      if (targetErrorRate <= 0 || targetErrorRate > 0.5) throw new Error('targetErrorRate must be above 0 and at most 0.5');
      const currentThreshold = optionalNumber(args.currentThreshold, 'currentThreshold') ?? 0.75;
      if (currentThreshold < 0 || currentThreshold > 1) throw new Error('currentThreshold must be between 0 and 1');
      const intent = optionalString(args.intent, 'intent');
      if (intent !== undefined && intent.length > 64) throw new Error('intent is too long');
      return ctx.memoryStore.getDraftShadowCalibration({
        intent,
        targetErrorRate,
        currentThreshold,
        since: optionalNumber(args.since, 'since'),
        until: optionalNumber(args.until, 'until'),
      });
    },
  },
  {
    name: 'whatsapp_reject_draft',
    description: 'Reject a pending AI draft and record moderation feedback for continuous learning.',
    readOnly: false,
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        draftId: { type: 'string', description: 'Draft ID to reject' },
      },
      required: ['draftId'],
    },
    handler: async (args, ctx) => {
      const draftId = requiredString(args.draftId, 'draftId');
      const draft = ctx.memoryStore.getDraft(draftId);
      if (!draft) throw new Error(`Draft ${draftId} not found`);
      ctx.memoryStore.updateDraftStatus(draftId, 'rejected');
      ctx.sse?.broadcast('draft_updated', { draftId, status: 'rejected' });
      recordDraftDecision({
        draft, outcome: 'rejected', reflectionWorker: ctx.reflectionWorker, preferences: ctx.ceoSettings?.preferences,
        note: 'Operator rejected draft via MCP',
      });
      return { success: true, draftId };
    },
  },
  {
    name: 'whatsapp_retry_send_intent',
    description: 'Retry a failed or uncertain outbound WhatsApp send intent.',
    readOnly: false,
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        intentId: { type: 'string', description: 'Send intent ID to retry' },
      },
      required: ['intentId'],
    },
    handler: async (args, ctx) => {
      const intentId = requiredString(args.intentId, 'intentId');
      return ctx.getDelivery().retryUncertain(intentId, crypto.randomUUID());
    },
  },
  {
    name: 'whatsapp_delete_chat',
    description: 'Delete a chat and its stored records.',
    readOnly: false,
    annotations: { readOnlyHint: false, destructiveHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        chatId: { type: 'string', description: 'WhatsApp chat JID' },
      },
      required: ['chatId'],
    },
    handler: async (args, ctx) => {
      const chatId = await canonicalizeChatId(ctx, requiredString(args.chatId, 'chatId'));
      const success = ctx.memoryStore.deleteChat(chatId);
      ctx.sse?.broadcast('chat_deleted', { chatId });
      return { success, chatId };
    },
  },
  {
    name: 'whatsapp_clear_chat_messages',
    description: 'Clear all messages inside a specific WhatsApp chat.',
    readOnly: false,
    annotations: { readOnlyHint: false, destructiveHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        chatId: { type: 'string', description: 'WhatsApp chat JID' },
      },
      required: ['chatId'],
    },
    handler: async (args, ctx) => {
      const chatId = await canonicalizeChatId(ctx, requiredString(args.chatId, 'chatId'));
      const success = ctx.memoryStore.clearChatMessages(chatId);
      ctx.sse?.broadcast('messages_cleared', { chatId });
      return { success, chatId };
    },
  },
  {
    name: 'whatsapp_get_contact_dossier',
    description: 'Retrieve the structured contact dossier (name, stage, facts, commitments) plus #582 contact activity: verified aliases, group chats the contact sent in, and their last interaction across all chats.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        chatId: { type: 'string', description: 'WhatsApp chat JID' },
      },
      required: ['chatId'],
    },
    handler: async (args, ctx) => {
      const chatId = await canonicalizeChatId(ctx, requiredString(args.chatId, 'chatId'));
      const dossier = ctx.memoryStore.getDossier(chatId) ?? {
        chatId,
        name: chatId.split('@')[0],
        stage: 'lead',
        facts: [],
        commitments: [],
        updatedAt: Date.now(),
      };
      const activity = await contactRetrievalFor(ctx).getContactActivity(chatId);
      return {
        dossier,
        aliases: activity?.contact.aliases ?? [chatId],
        groupActivity: activity?.groupActivity ?? [],
        lastInteraction: activity?.lastInteraction ?? null,
      };
    },
  },
  {
    name: 'whatsapp_update_contact_dossier',
    description: 'Update a contact dossier (name, stage, addFact, addCommitment, or replace facts/commitments). Dossier responses include factRecords/commitmentRecords with per-fact provenance and stale/retracted state (#625); pass reextract=true to re-run extraction over current stored truth and resolve stale records.',
    readOnly: false,
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        chatId: { type: 'string', description: 'WhatsApp chat JID' },
        name: { type: 'string', description: 'Updated contact name' },
        stage: { type: 'string', description: 'Updated stage (lead, qualified, customer, vip, etc.)' },
        addFact: { type: 'string', description: 'Append a single fact to the dossier' },
        addCommitment: { type: 'string', description: 'Append a single commitment to the dossier' },
        reextract: { type: 'boolean', description: 'Re-run dossier extraction over current stored messages and resolve stale facts (#625)' },
      },
      required: ['chatId'],
    },
    handler: async (args, ctx) => {
      const chatId = await canonicalizeChatId(ctx, requiredString(args.chatId, 'chatId'));
      const name = optionalString(args.name, 'name');
      const rawStage = optionalString(args.stage, 'stage');
      const stage = rawStage !== undefined ? parseStage(rawStage) : undefined;
      if (rawStage !== undefined && !stage) {
        throw new Error(`Invalid CRM stage: ${rawStage}`);
      }
      const addFact = optionalString(args.addFact, 'addFact')?.trim();
      const addCommitment = optionalString(args.addCommitment, 'addCommitment')?.trim();

      const existing = ctx.memoryStore.getDossier(chatId) ?? {
        chatId,
        name: name || chatId.split('@')[0] || chatId,
        stage: stage ?? 'lead',
        facts: [],
        commitments: [],
        updatedAt: Date.now(),
      };
      if (name !== undefined || stage !== undefined) {
        ctx.memoryStore.saveDossier({
          ...existing,
          name: name ?? (existing.name || chatId.split('@')[0] || chatId),
          ...(stage !== undefined ? { stage } : {}),
          chatId,
          updatedAt: Date.now(),
        });
      }
      if (addFact) ctx.memoryStore.addFactToDossier(chatId, addFact);
      if (addCommitment) ctx.memoryStore.addCommitmentToDossier(chatId, addCommitment);
      if (optionalBoolean(args.reextract, 'reextract')) {
        const service = ctx.dossierReextraction ?? new DossierReextractionService({
          memoryStore: ctx.memoryStore,
          extract: (input) => ctx.moderatorAgent.extractDossierFacts(input),
          broadcast: (event, data) => ctx.sse?.broadcast(event, data),
        });
        service.requestReextraction(chatId);
        await service.flush(chatId);
      }
      const dossier = ctx.memoryStore.getDossier(chatId);
      ctx.sse?.broadcast('dossier_updated', { chatId, dossier });
      return { success: true, dossier };
    },
  },
  {
    name: 'whatsapp_get_predictive_scores',
    description: 'List predictive lead-buy and churn-risk scores across contacts.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Max scores to return (default 200)' },
      },
    },
    handler: async (args, ctx) => {
      const limit = Math.max(1, Math.min(500, optionalNumber(args.limit, 'limit') ?? 200));
      const scores = ctx.memoryStore.getPredictiveScoreStore().list('default', limit);
      const hotLeads = scores.filter((s) => s.classification === 'hot_lead').length;
      const churnRisks = scores.filter((s) => s.classification === 'churn_risk').length;
      return { scores, summary: { hotLeads, churnRisks, total: scores.length } };
    },
  },
  {
    name: 'whatsapp_recompute_predictive_scores',
    description: 'Recompute predictive lead and churn scores for all contacts and optionally queue drafts.',
    readOnly: false,
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        queueDrafts: { type: 'boolean', description: 'Whether to queue proactive drafts for hot leads/churn risks' },
      },
    },
    handler: async (args, ctx) => {
      const queueDrafts = optionalBoolean(args.queueDrafts, 'queueDrafts') ?? false;
      const scores = ctx.memoryStore.recomputePredictiveScores({ brandId: 'default', queueDrafts });
      const hotLeads = scores.filter((s) => s.classification === 'hot_lead').length;
      const churnRisks = scores.filter((s) => s.classification === 'churn_risk').length;
      return { scores, summary: { hotLeads, churnRisks, total: scores.length } };
    },
  },
];
