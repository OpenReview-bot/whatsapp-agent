import { isValidAction, isValidTrigger, parseStage } from '../../crm/crm-routes';
import { interpolateTemplate } from '../../crm/automation-engine';
import {
  canonicalizeChatId,
  type McpToolDefinition,
  optionalBoolean,
  optionalRecord,
  optionalString,
  requiredString,
  requireService,
} from '../tool-registry';
import { crmWebhookTools } from './crm-webhook-tools';

export const crmExtendedTools: McpToolDefinition[] = [
  {
    name: 'whatsapp_list_crm_contacts',
    description: 'List CRM contacts with stage, tags, dossier facts/commitments, and predictive scores.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        stage: { type: 'string', description: 'Optional stage filter (lead, qualified, negotiation, won, lost, etc.)' },
        tag: { type: 'string', description: 'Optional tag name/ID filter' },
        search: { type: 'string', description: 'Optional name/chatId search filter' },
      },
    },
    handler: async (args, ctx) => {
      const stage = optionalString(args.stage, 'stage');
      const tag = optionalString(args.tag, 'tag');
      const search = optionalString(args.search, 'search')?.toLowerCase();
      const crm = ctx.memoryStore.getCrmStore();
      const chats = ctx.memoryStore.listChats();
      const dossiers = ctx.memoryStore.listDossiers();
      const dossierMap = new Map(dossiers.map((d) => [d.chatId, d]));
      const tagMap = crm.listAllContactTagNames();
      const taggedIds = tag ? new Set(crm.listChatIdsByTag(tag)) : null;

      const contacts = chats
        .map((chat) => {
          const d = dossierMap.get(chat.id);
          return {
            chatId: chat.id,
            name: d?.name || chat.name || chat.id.split('@')[0] || chat.id,
            stage: d?.stage || 'lead',
            tags: tagMap.get(chat.id) ?? [],
            factsCount: d?.facts.length ?? 0,
            commitmentsCount: d?.commitments.length ?? 0,
            agentMode: chat.agentMode,
            unreadCount: chat.unreadCount,
            lastTimestamp: chat.lastTimestamp,
          };
        })
        .filter((c) => (!stage || c.stage === stage))
        .filter((c) => (!taggedIds || taggedIds.has(c.chatId)))
        .filter((c) => (!search || c.name.toLowerCase().includes(search) || c.chatId.toLowerCase().includes(search)));

      return { contacts, total: contacts.length };
    },
  },
  {
    name: 'whatsapp_update_contact_stage',
    description: 'Update a CRM contact pipeline stage (lead, qualified, proposal, negotiation, won, lost, customer, vip, archived).',
    readOnly: false,
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        chatId: { type: 'string', description: 'WhatsApp chat JID' },
        stage: { type: 'string', description: 'Target CRM stage' },
      },
      required: ['chatId', 'stage'],
    },
    handler: async (args, ctx) => {
      const chatId = await canonicalizeChatId(ctx, requiredString(args.chatId, 'chatId'));
      const rawStage = requiredString(args.stage, 'stage');
      const stage = parseStage(rawStage);
      if (!stage) {
        throw new Error(`Invalid CRM stage: ${rawStage}`);
      }
      const existing = ctx.memoryStore.getDossier(chatId) ?? {
        chatId,
        name: chatId.split('@')[0] || chatId,
        stage: 'lead',
        facts: [],
        commitments: [],
        updatedAt: Date.now(),
      };
      const updated = { ...existing, name: existing.name || chatId.split('@')[0] || chatId, stage, chatId, updatedAt: Date.now() };
      ctx.memoryStore.saveDossier(updated);
      ctx.sse?.broadcast('dossier_updated', { chatId, dossier: updated });
      return { success: true, dossier: updated };
    },
  },
  {
    name: 'whatsapp_create_tag',
    description: 'Create a CRM tag (or return existing tag with same name).',
    readOnly: false,
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Tag name' },
        color: { type: 'string', description: 'Optional hex color (e.g. #2563eb)' },
      },
      required: ['name'],
    },
    handler: async (args, ctx) => {
      const name = requiredString(args.name, 'name').trim();
      const color = optionalString(args.color, 'color');
      if (!name) throw new Error('Tag name cannot be empty');
      const tag = ctx.memoryStore.getCrmStore().findOrCreateTag(name, color);
      return { tag };
    },
  },
  {
    name: 'whatsapp_delete_tag',
    description: 'Delete a CRM tag by ID.',
    readOnly: false,
    annotations: { readOnlyHint: false, destructiveHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        tagId: { type: 'string', description: 'Tag ID to delete' },
      },
      required: ['tagId'],
    },
    handler: async (args, ctx) => {
      const tagId = requiredString(args.tagId, 'tagId');
      const deleted = ctx.memoryStore.getCrmStore().deleteTag(tagId);
      return { success: deleted, tagId };
    },
  },
  {
    name: 'whatsapp_rename_tag',
    description: 'Rename a CRM tag in place (contact associations keep the tag). The linked WhatsApp label follows the new name (CRM wins on rename). Renaming onto another tag name fails instead of merging.',
    readOnly: false,
    annotations: { readOnlyHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        tagId: { type: 'string', description: 'Tag ID to rename' },
        name: { type: 'string', description: 'New tag name' },
      },
      required: ['tagId', 'name'],
    },
    handler: async (args, ctx) => {
      const tagId = requiredString(args.tagId, 'tagId');
      const name = requiredString(args.name, 'name');
      const result = ctx.memoryStore.getCrmStore().renameTag(tagId, name);
      return { tag: result.tag, previousName: result.previousName };
    },
  },
  {
    name: 'whatsapp_label_sync_status',
    description: 'Report WhatsApp label ↔ CRM tag sync state: transport support, labels with their linked tags and member counts, last reconcile summary, and recent conflicts the policy refused to guess at.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {} },
    handler: async (_args, ctx) => {
      const labelSync = requireService(ctx.labelSync, 'WhatsApp label sync');
      return labelSync.status();
    },
  },
  {
    name: 'whatsapp_reconcile_labels',
    description: 'Run the two-way WhatsApp label ↔ CRM tag reconciliation (pull phone labels into tags, push CRM tags onto labels; CRM wins renames, associations union). Pass dryRun to preview both directions without writing.',
    readOnly: false,
    annotations: { readOnlyHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        dryRun: { type: 'boolean', description: 'Preview only: report what would change and write nothing' },
        direction: { type: 'string', description: 'two-way (default), pull, or push' },
      },
    },
    handler: async (args, ctx) => {
      const labelSync = requireService(ctx.labelSync, 'WhatsApp label sync');
      const direction = optionalString(args.direction, 'direction');
      if (direction !== undefined && direction !== 'two-way' && direction !== 'pull' && direction !== 'push') {
        throw new Error('direction must be two-way, pull, or push');
      }
      return labelSync.reconcile({
        dryRun: optionalBoolean(args.dryRun, 'dryRun') === true,
        ...(direction ? { direction } : {}),
      });
    },
  },
  {
    name: 'whatsapp_update_quick_reply',
    description: 'Update an existing CRM quick-reply template.',
    readOnly: false,
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Quick reply ID' },
        shortcut: { type: 'string', description: 'Updated shortcut' },
        title: { type: 'string', description: 'Updated title' },
        body: { type: 'string', description: 'Updated template body (contentText)' },
        category: { type: 'string', description: 'Updated category' },
      },
      required: ['id'],
    },
    handler: async (args, ctx) => {
      const id = requiredString(args.id, 'id');
      const updated = ctx.memoryStore.getCrmStore().updateQuickReply(id, {
        shortcut: optionalString(args.shortcut, 'shortcut'),
        title: optionalString(args.title, 'title'),
        contentText: optionalString(args.body, 'body'),
        category: optionalString(args.category, 'category'),
      });
      if (!updated) throw new Error(`Quick reply ${id} not found`);
      return { quickReply: updated };
    },
  },
  {
    name: 'whatsapp_delete_quick_reply',
    description: 'Delete a CRM quick-reply template by ID.',
    readOnly: false,
    annotations: { readOnlyHint: false, destructiveHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Quick reply ID' },
      },
      required: ['id'],
    },
    handler: async (args, ctx) => {
      const id = requiredString(args.id, 'id');
      return { success: ctx.memoryStore.getCrmStore().deleteQuickReply(id), id };
    },
  },
  {
    name: 'whatsapp_render_quick_reply',
    description: 'Render a CRM quick-reply template with contact/custom variables without sending it.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Quick reply ID' },
        chatId: { type: 'string', description: 'Optional chat JID for contact variable substitution' },
        variables: { type: 'object', description: 'Optional custom variable overrides' },
      },
      required: ['id'],
    },
    handler: async (args, ctx) => {
      const id = requiredString(args.id, 'id');
      const qr = ctx.memoryStore.getCrmStore().getQuickReply(id);
      if (!qr) throw new Error(`Quick reply ${id} not found`);
      const chatId = optionalString(args.chatId, 'chatId');
      const dossier = chatId ? ctx.memoryStore.getDossier(chatId) ?? undefined : undefined;
      const rendered = interpolateTemplate(qr.contentText, dossier);
      return { rendered, quickReply: qr };
    },
  },
  {
    name: 'whatsapp_create_automation',
    description: 'Create a CRM keyword/event automation rule.',
    readOnly: false,
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Rule name' },
        triggerType: { type: 'string', enum: ['keyword', 'first_contact', 'stage_change', 'tag_added'], description: 'Trigger type' },
        triggerConfig: { type: 'object', description: 'Trigger config (e.g. { keywords: ["price"], matchMode: "contains" })' },
        actions: { type: 'array', description: 'Array of action objects (send_quick_reply, add_tag, set_stage, set_chat_mode, notify_webhook)' },
        enabled: { type: 'boolean', description: 'Enable immediately (default: true)' },
        cooldownSeconds: { type: 'number', description: 'Cooldown seconds per chat (default: 60)' },
      },
      required: ['name', 'triggerType', 'actions'],
    },
    handler: async (args, ctx) => {
      const name = requiredString(args.name, 'name').trim();
      const triggerType = requiredString(args.triggerType, 'triggerType');
      const triggerConfig = optionalRecord(args.triggerConfig, 'triggerConfig') ?? {};
      const triggerCandidate = { type: triggerType, ...triggerConfig };
      if (!isValidTrigger(triggerCandidate)) {
        throw new Error(`Invalid trigger configuration for type: ${triggerType}`);
      }
      if (!Array.isArray(args.actions) || args.actions.length === 0 || !args.actions.every(isValidAction)) {
        throw new Error('actions must be a non-empty array of valid automation actions');
      }
      const enabled = optionalBoolean(args.enabled, 'enabled') ?? true;
      const rule = ctx.memoryStore.getCrmStore().createAutomation({
        name,
        trigger: triggerCandidate,
        actions: args.actions,
        enabled,
      });
      return { automation: rule };
    },
  },
  {
    name: 'whatsapp_delete_automation',
    description: 'Delete a CRM automation rule by ID.',
    readOnly: false,
    annotations: { readOnlyHint: false, destructiveHint: true },
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'Automation rule ID' } },
      required: ['id'],
    },
    handler: async (args, ctx) => {
      const id = requiredString(args.id, 'id');
      return { success: ctx.memoryStore.getCrmStore().deleteAutomation(id), id };
    },
  },
  ...crmWebhookTools,
];
