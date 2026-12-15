import type { CreateBroadcastInput } from '../../agent/broadcast-orchestrator';
import { isAudienceFilter, isRichContent } from '../../domain/broadcast-store';
import { describeMetaTemplate } from '../../domain/meta-template-lifecycle';
import { isTemplateVariableValuesByChatId } from '../../domain/template-variables';
import {
  type McpToolDefinition,
  optionalBoolean,
  optionalNumber,
  optionalRecord,
  optionalString,
  requireService,
  requiredString,
} from '../tool-registry';

export const broadcastTools: McpToolDefinition[] = [
  {
    name: 'whatsapp_list_broadcasts',
    description: 'List WhatsApp broadcast campaigns with status and delivery counts.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Maximum campaigns to return (default 50)' },
      },
    },
    handler: async (args, ctx) => {
      const limit = Math.max(1, Math.min(200, Math.floor(optionalNumber(args.limit, 'limit') ?? 50)));
      return { campaigns: ctx.memoryStore.getBroadcastStore().listCampaigns(limit) };
    },
  },
  {
    name: 'whatsapp_get_broadcast',
    description: 'Get details, delivery stats, and recipients for a specific broadcast campaign.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Broadcast campaign ID' },
      },
      required: ['id'],
    },
    handler: async (args, ctx) => {
      const id = requiredString(args.id, 'id');
      const store = ctx.memoryStore.getBroadcastStore();
      const campaign = store.getCampaign(id);
      if (!campaign) throw new Error(`Broadcast campaign ${id} not found`);
      return {
        campaign: { ...campaign, stats: store.getCampaignStats(id) },
        recipients: store.listRecipients(id),
      };
    },
  },
  {
    name: 'whatsapp_preview_broadcast_audience',
    description: 'Preview matching recipients for a broadcast audience filter or natural-language audience prompt.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        filter: { type: 'object', description: 'Structured BroadcastAudienceFilter object' },
        audiencePrompt: { type: 'string', description: 'Optional natural-language audience query' },
      },
    },
    handler: async (args, ctx) => {
      const orchestrator = requireService(ctx.broadcastOrchestrator, 'Broadcast orchestrator');
      const filter = optionalRecord(args.filter, 'filter');
      if (filter && !isAudienceFilter(filter)) throw new Error('Invalid audience filter');
      const audiencePrompt = optionalString(args.audiencePrompt, 'audiencePrompt');
      return orchestrator.previewAudience(filter ?? {}, audiencePrompt);
    },
  },
  {
    name: 'whatsapp_create_broadcast',
    description: 'Create and prepare a WhatsApp broadcast campaign with personalized or rich content.',
    readOnly: false,
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Campaign name' },
        goal: { type: 'string', description: 'Campaign goal' },
        richContent: { type: 'object', description: 'BroadcastRichContent object (must include messageGoal)' },
        audienceFilter: { type: 'object', description: 'Optional BroadcastAudienceFilter' },
        audiencePrompt: { type: 'string', description: 'Optional natural-language audience selector' },
        templateVariableValuesByChatId: { type: 'object', description: 'Optional explicit Meta template variable values per recipient chat ID, by binding name' },
        permissionConfirmed: { type: 'boolean', description: 'Whether opt-in/permission is confirmed' },
      },
      required: ['name', 'goal', 'richContent'],
    },
    handler: async (args, ctx) => {
      const orchestrator = requireService(ctx.broadcastOrchestrator, 'Broadcast orchestrator');
      const name = requiredString(args.name, 'name').trim();
      const goal = requiredString(args.goal, 'goal').trim();
      const richContent = optionalRecord(args.richContent, 'richContent');
      if (!name || !goal || !richContent || !isRichContent(richContent)) {
        throw new Error('Invalid broadcast payload: name, goal, and valid richContent are required');
      }
      const audienceFilter = optionalRecord(args.audienceFilter, 'audienceFilter');
      if (audienceFilter && !isAudienceFilter(audienceFilter)) {
        throw new Error('Invalid audienceFilter');
      }
      const templateVariableValuesByChatId = optionalRecord(args.templateVariableValuesByChatId, 'templateVariableValuesByChatId');
      if (templateVariableValuesByChatId && !isTemplateVariableValuesByChatId(templateVariableValuesByChatId)) {
        throw new Error('Invalid templateVariableValuesByChatId');
      }
      const input: CreateBroadcastInput = {
        name,
        goal,
        richContent,
        audienceFilter,
        audiencePrompt: optionalString(args.audiencePrompt, 'audiencePrompt'),
        permissionConfirmed: optionalBoolean(args.permissionConfirmed, 'permissionConfirmed'),
        templateVariableValuesByChatId,
      };
      return orchestrator.createCampaign(input);
    },
  },
  {
    name: 'whatsapp_control_broadcast',
    description: 'Approve, pause, or cancel a broadcast campaign.',
    readOnly: false,
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Broadcast campaign ID' },
        action: { type: 'string', enum: ['approve', 'pause', 'cancel'], description: 'Control action' },
      },
      required: ['id', 'action'],
    },
    handler: async (args, ctx) => {
      const orchestrator = requireService(ctx.broadcastOrchestrator, 'Broadcast orchestrator');
      const id = requiredString(args.id, 'id');
      const action = requiredString(args.action, 'action');
      let campaign = null;
      if (action === 'approve') campaign = orchestrator.approveCampaign(id);
      else if (action === 'pause') campaign = orchestrator.pauseCampaign(id);
      else if (action === 'cancel') campaign = orchestrator.cancelCampaign(id);
      else throw new Error('action must be approve, pause, or cancel');
      if (!campaign) throw new Error(`Broadcast campaign ${id} not found`);
      return { campaign };
    },
  },
  {
    name: 'whatsapp_list_meta_templates',
    description: 'List synced Meta message templates with normalized lifecycle status, sendability, and last-sync state.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {} },
    handler: async (_args, ctx) => {
      if (ctx.broadcastOrchestrator) return ctx.broadcastOrchestrator.listMetaTemplates();
      // Read-only standalone mode has no orchestrator; read the synced store directly.
      const templateStore = ctx.memoryStore.getMetaTemplateStore();
      const sync = templateStore.getSyncState();
      return {
        templates: templateStore.listTemplates().map((record) => describeMetaTemplate(record, sync, Date.now())),
        sync: sync ?? null,
      };
    },
  },
  {
    name: 'whatsapp_sync_meta_templates',
    description: 'Sync Meta message templates and their approval lifecycle from the WhatsApp Business Account.',
    readOnly: false,
    annotations: { readOnlyHint: false },
    inputSchema: { type: 'object', properties: {} },
    handler: async (_args, ctx) => {
      const orchestrator = requireService(ctx.broadcastOrchestrator, 'Broadcast orchestrator');
      const result = await orchestrator.syncMetaTemplates();
      return { ...result, ...orchestrator.listMetaTemplates() };
    },
  },
  {
    name: 'whatsapp_tick_broadcast_followups',
    description: 'Run a follow-up check tick for active broadcast campaigns.',
    readOnly: false,
    annotations: { readOnlyHint: false },
    inputSchema: { type: 'object', properties: {} },
    handler: async (_args, ctx) => {
      const orchestrator = requireService(ctx.broadcastOrchestrator, 'Broadcast orchestrator');
      const sent = await orchestrator.tickFollowUps();
      return { sent };
    },
  },
];
