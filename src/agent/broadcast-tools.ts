import { isRecord } from '../mcp/records';
import type { BroadcastOrchestrator } from './broadcast-orchestrator';
import type { BroadcastStore } from '../domain/broadcast-store';
import type { ToolRegistry } from './tools';
import type { BroadcastRichKind, TemplateVariableBinding } from '../domain/broadcast-types';
import {
  isTemplateVariableBinding,
  isTemplateVariableValues,
  isTemplateVariableValuesByChatId,
} from '../domain/template-variables';

const TEMPLATE_VARIABLE_BINDING_SCHEMA = {
  type: 'OBJECT',
  properties: {
    source: { type: 'STRING', enum: ['contact', 'explicit'] },
    field: { type: 'STRING', enum: ['name', 'first_name', 'phone', 'stage', 'chat_id'] },
    name: { type: 'STRING' },
  },
  required: ['source'],
};

export function registerBroadcastTools(
  registry: ToolRegistry,
  brandId: string,
  deps: { store: BroadcastStore; orchestrator: BroadcastOrchestrator }
): void {
  registry.register(brandId, {
    name: 'broadcast_find_audience',
    kind: 'read',
    // #439: returns other contacts' chatId/name/stage/messageCount; never in a customer turn.
    customerLane: 'excluded',
    scope: 'broadcast:read',
    description: 'Find contacts who have an established previous connection with the business.',
    parameters: {
      type: 'OBJECT',
      properties: {
        query: { type: 'STRING' },
        limit: { type: 'INTEGER' },
      },
    },
    validate: (value): value is { query?: string; limit?: number } =>
      value !== null && typeof value === 'object' && !Array.isArray(value),
    execute: async (input) => {
      const { contacts } = await deps.orchestrator.previewAudience(
        { limit: input.limit ?? 50 },
        input.query
      );
      return {
        count: contacts.length,
        contacts: contacts.map((c) => ({
          chatId: c.chatId,
          name: c.name,
          stage: c.stage,
          messageCount: c.messageCount,
        })),
      };
    },
  });

  registry.register(brandId, {
    name: 'broadcast_create_campaign',
    kind: 'write',
    scope: 'broadcast:write',
    description: 'Create a personalized rich WhatsApp broadcast campaign for previously connected users.',
    parameters: {
      type: 'OBJECT',
      properties: {
        name: { type: 'STRING' },
        goal: { type: 'STRING' },
        audiencePrompt: { type: 'STRING' },
        kind: { type: 'STRING', enum: ['text', 'image', 'video', 'document', 'voice_note', 'template'] },
        mediaUrl: { type: 'STRING' },
        templateName: { type: 'STRING' },
        templateBody: { type: 'STRING' },
        templateVariables: { type: 'ARRAY', items: TEMPLATE_VARIABLE_BINDING_SCHEMA },
        templateVariableValues: { type: 'OBJECT', additionalProperties: { type: 'STRING' } },
        templateVariableValuesByChatId: {
          type: 'OBJECT',
          additionalProperties: { type: 'OBJECT', additionalProperties: { type: 'STRING' } },
        },
        templateHeaderVariable: TEMPLATE_VARIABLE_BINDING_SCHEMA,
        templateHeaderMediaType: { type: 'STRING', enum: ['image', 'video', 'document'] },
        templateHeaderMediaUrl: { type: 'STRING' },
        approvalMode: { type: 'STRING', enum: ['preview_approve', 'autonomous'] },
        followUpEnabled: { type: 'BOOLEAN' },
      },
      required: ['name', 'goal'],
    },
    validate: (value): value is {
      name: string;
      goal: string;
      audiencePrompt?: string;
      kind?: BroadcastRichKind;
      mediaUrl?: string;
      templateName?: string;
      templateBody?: string;
      templateVariables?: TemplateVariableBinding[];
      templateVariableValues?: Record<string, string>;
      templateVariableValuesByChatId?: Record<string, Record<string, string>>;
      templateHeaderVariable?: TemplateVariableBinding;
      templateHeaderMediaType?: 'image' | 'video' | 'document';
      templateHeaderMediaUrl?: string;
      approvalMode?: 'preview_approve' | 'autonomous';
      followUpEnabled?: boolean;
    } => isRecord(value) && typeof value.name === 'string' && typeof value.goal === 'string' &&
      (value.audiencePrompt === undefined || typeof value.audiencePrompt === 'string') &&
      (value.kind === undefined || value.kind === 'text' || value.kind === 'image' || value.kind === 'video' ||
        value.kind === 'document' || value.kind === 'voice_note' || value.kind === 'template') &&
      (value.mediaUrl === undefined || typeof value.mediaUrl === 'string') &&
      (value.templateName === undefined || typeof value.templateName === 'string') &&
      (value.templateBody === undefined || typeof value.templateBody === 'string') &&
      (value.templateVariables === undefined || (Array.isArray(value.templateVariables) &&
        value.templateVariables.every((binding) => isTemplateVariableBinding(binding)))) &&
      (value.templateVariableValues === undefined || isTemplateVariableValues(value.templateVariableValues)) &&
      (value.templateVariableValuesByChatId === undefined || isTemplateVariableValuesByChatId(value.templateVariableValuesByChatId)) &&
      (value.templateHeaderVariable === undefined || isTemplateVariableBinding(value.templateHeaderVariable)) &&
      (value.templateHeaderMediaType === undefined || value.templateHeaderMediaType === 'image' || value.templateHeaderMediaType === 'video' || value.templateHeaderMediaType === 'document') &&
      (value.templateHeaderMediaUrl === undefined || typeof value.templateHeaderMediaUrl === 'string') &&
      (value.approvalMode === undefined || value.approvalMode === 'preview_approve' || value.approvalMode === 'autonomous') &&
      (value.followUpEnabled === undefined || typeof value.followUpEnabled === 'boolean'),
    execute: async (input) => {
      const created = await deps.orchestrator.createCampaign({
        name: input.name,
        goal: input.goal,
        audiencePrompt: input.audiencePrompt,
        approvalMode: input.approvalMode ?? 'preview_approve',
        ...(input.templateVariableValuesByChatId ? { templateVariableValuesByChatId: input.templateVariableValuesByChatId } : {}),
        richContent: {
          kind: input.kind ?? 'text',
          messageGoal: input.goal,
          ...(input.mediaUrl ? { mediaUrl: input.mediaUrl } : {}),
          ...(input.templateName ? { templateName: input.templateName, templateLanguage: 'en_US' } : {}),
          ...(input.templateBody ? { templateBody: input.templateBody } : {}),
          ...(input.templateVariables ? { templateVariables: input.templateVariables } : {}),
          ...(input.templateVariableValues ? { templateVariableValues: input.templateVariableValues } : {}),
          ...(input.templateHeaderVariable ? { templateHeaderVariable: input.templateHeaderVariable } : {}),
          ...(input.templateHeaderMediaType ? { templateHeaderMediaType: input.templateHeaderMediaType } : {}),
          ...(input.templateHeaderMediaUrl ? { templateHeaderMediaUrl: input.templateHeaderMediaUrl } : {}),
        },
        followUp: { enabled: input.followUpEnabled ?? false },
        createdBy: 'agent',
      });
      return {
        campaignId: created.campaign.id,
        status: created.campaign.status,
        recipientCount: created.recipients.length,
      };
    },
  });

  registry.register(brandId, {
    name: 'broadcast_list_templates',
    kind: 'read',
    // #439: brand-global campaign operations; no customer-turn use.
    customerLane: 'excluded',
    scope: 'broadcast:read',
    description: 'List synced Meta message templates with lifecycle status and sendability.',
    parameters: { type: 'OBJECT', properties: {} },
    validate: (value): value is Record<string, never> =>
      value !== null && typeof value === 'object' && !Array.isArray(value),
    execute: async () => deps.orchestrator.listMetaTemplates(),
  });

  registry.register(brandId, {
    name: 'broadcast_sync_templates',
    kind: 'write',
    scope: 'broadcast:write',
    description: 'Sync Meta message templates and their approval lifecycle from Meta.',
    parameters: { type: 'OBJECT', properties: {} },
    validate: (value): value is Record<string, never> =>
      value !== null && typeof value === 'object' && !Array.isArray(value),
    execute: async () => {
      const result = await deps.orchestrator.syncMetaTemplates();
      return { ...result, ...deps.orchestrator.listMetaTemplates() };
    },
  });

  registry.register(brandId, {
    name: 'broadcast_approve_and_send',
    kind: 'write',
    scope: 'broadcast:write',
    description: 'Approve a draft broadcast campaign and start dispatching messages.',
    parameters: {
      type: 'OBJECT',
      properties: {
        campaignId: { type: 'STRING' },
      },
      required: ['campaignId'],
    },
    validate: (value): value is { campaignId: string } =>
      isRecord(value) && typeof value.campaignId === 'string',
    execute: async (input) => {
      const updated = deps.orchestrator.approveCampaign(input.campaignId);
      if (!updated) throw new Error('Broadcast campaign not found');
      return { campaignId: updated.id, status: updated.status, stats: updated.stats };
    },
  });
}
