import { brandCompilePreviewEnabled, compileBrandArtifacts } from '../../domain/brand-compile';
import { chunkByTemplate, isChunkTemplate } from '../../domain/chunk-templates';
import {
  type McpToolDefinition,
  optionalNumber,
  optionalRecord,
  optionalString,
  requireService,
  requiredString,
  resolveBrandId,
} from '../tool-registry';

export const brandBrainTools: McpToolDefinition[] = [
  {
    name: 'whatsapp_list_brand_sources',
    description: 'List BrandBrain knowledge sources configured for a brand.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: { brandId: { type: 'string' } },
    },
    handler: async (args, ctx) => {
      const caps = requireService(ctx.capabilities, 'Capabilities engine');
      const brandId = resolveBrandId(args.brandId);
      return { sources: caps.knowledge.listSources(brandId) };
    },
  },
  {
    name: 'whatsapp_preview_brand_chunks',
    description: 'Show how a knowledge source would be cut by a chunk template, without ingesting anything (#978).',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        content: { type: 'string', description: 'Knowledge text content' },
        type: { type: 'string', enum: ['text', 'faq', 'csv'], description: 'Source type (default: text)' },
        chunkTemplate: {
          type: 'string',
          enum: ['prose', 'price_table', 'return_policy', 'qa_pairs', 'product_sheet'],
          description: 'Template to preview (default: prose)',
        },
      },
      required: ['content'],
    },
    handler: async (args) => {
      const content = requiredString(args.content, 'content').trim();
      const rawType = optionalString(args.type, 'type') ?? 'text';
      const type = (['text', 'faq', 'csv'] as const).find((value) => value === rawType);
      if (!type) throw new Error(`Invalid source type: ${rawType}`);
      const rawTemplate = optionalString(args.chunkTemplate, 'chunkTemplate') ?? 'prose';
      if (!isChunkTemplate(rawTemplate)) throw new Error(`Invalid chunk template: ${rawTemplate}`);
      const chunks = chunkByTemplate({ content, type, template: rawTemplate });
      return { template: rawTemplate, type, count: chunks.length, chunks };
    },
  },
  {
    name: 'whatsapp_add_brand_source',
    description: 'Ingest a knowledge source (text, faq, csv) into BrandBrain.',
    readOnly: false,
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        brandId: { type: 'string' },
        title: { type: 'string', description: 'Source locator/title' },
        content: { type: 'string', description: 'Knowledge text content' },
        type: { type: 'string', enum: ['text', 'faq', 'csv'], description: 'Source type (default: text)' },
        authority: { type: 'string', enum: ['official', 'working', 'external'], description: 'Source authority level (default: official)' },
        locale: { type: 'string', description: 'Optional locale code' },
        chunkTemplate: {
          type: 'string',
          enum: ['prose', 'price_table', 'return_policy', 'qa_pairs', 'product_sheet'],
          description: 'How to cut the source (#978). Omit for the default prose cut. Honoured only when WA_BRAND_CHUNK_TEMPLATES is on.',
        },
      },
      required: ['title', 'content'],
    },
    handler: async (args, ctx) => {
      const caps = requireService(ctx.capabilities, 'Capabilities engine');
      const brandId = resolveBrandId(args.brandId);
      const locator = requiredString(args.title, 'title').trim();
      const content = requiredString(args.content, 'content').trim();
      const rawType = optionalString(args.type, 'type') ?? 'text';
      const type = (['text', 'faq', 'csv'] as const).find((v) => v === rawType);
      if (!type) throw new Error(`Invalid source type: ${rawType}`);
      const rawAuthority = optionalString(args.authority, 'authority') ?? 'official';
      const authority = (['official', 'working', 'external'] as const).find((v) => v === rawAuthority);
      if (!authority) throw new Error(`Invalid source authority: ${rawAuthority}`);
      const locale = optionalString(args.locale, 'locale');
      const rawTemplate = optionalString(args.chunkTemplate, 'chunkTemplate');
      if (rawTemplate !== undefined && !isChunkTemplate(rawTemplate)) {
        throw new Error(`Invalid chunk template: ${rawTemplate}`);
      }
      return caps.knowledge.ingest({
        brandId,
        type,
        locator,
        content,
        authority,
        locale,
        ...(rawTemplate === undefined ? {} : { chunkTemplate: rawTemplate }),
      });
    },
  },
  {
    name: 'whatsapp_delete_brand_source',
    description: 'Retire/delete a BrandBrain knowledge source by ID.',
    readOnly: false,
    annotations: { readOnlyHint: false, destructiveHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        brandId: { type: 'string' },
        sourceId: { type: 'string', description: 'Source ID (64-char hex) to retire' },
      },
      required: ['sourceId'],
    },
    handler: async (args, ctx) => {
      const caps = requireService(ctx.capabilities, 'Capabilities engine');
      const brandId = resolveBrandId(args.brandId);
      const sourceId = requiredString(args.sourceId, 'sourceId');
      return { retired: caps.knowledge.retireSource(brandId, sourceId), sourceId };
    },
  },
  {
    name: 'whatsapp_retrieve_brand_knowledge',
    description: 'Query BrandBrain knowledge base for grounded evidence answering a question.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        brandId: { type: 'string' },
        question: { type: 'string', description: 'Question or topic to retrieve' },
        limit: { type: 'number', description: 'Max evidence items (default 5)' },
      },
      required: ['question'],
    },
    handler: async (args, ctx) => {
      const caps = requireService(ctx.capabilities, 'Capabilities engine');
      const brandId = resolveBrandId(args.brandId);
      const question = requiredString(args.question, 'question').trim();
      const limit = Math.max(1, Math.min(25, optionalNumber(args.limit, 'limit') ?? 5));
      return caps.knowledge.retrieve({ brandId, question, limit });
    },
  },
  {
    name: 'whatsapp_list_brand_conflicts',
    description: 'List detected knowledge conflicts in BrandBrain.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: { brandId: { type: 'string' } },
    },
    handler: async (args, ctx) => {
      const caps = requireService(ctx.capabilities, 'Capabilities engine');
      const brandId = resolveBrandId(args.brandId);
      return { conflicts: caps.knowledge.listConflicts(brandId) };
    },
  },
  {
    name: 'whatsapp_list_agent_tools',
    description: 'List registered BrandBrain / Harness tools available to the internal autonomous agent.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: { brandId: { type: 'string' } },
    },
    handler: async (args, ctx) => {
      const caps = requireService(ctx.capabilities, 'Capabilities engine');
      const brandId = resolveBrandId(args.brandId);
      return { tools: caps.registry.list(brandId) };
    },
  },
  {
    name: 'whatsapp_connect_google_sheets',
    description: 'Connect a Google Sheet inventory source to BrandBrain for a brand.',
    readOnly: false,
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        brandId: { type: 'string' },
        sheetId: { type: 'string', description: 'Google Sheets ID' },
        gid: { type: 'string', description: 'Optional worksheet gid' },
      },
      required: ['sheetId'],
    },
    handler: async (args, ctx) => {
      const caps = requireService(ctx.capabilities, 'Capabilities engine');
      const brandId = resolveBrandId(args.brandId);
      const sheetId = requiredString(args.sheetId, 'sheetId').trim();
      const gid = optionalString(args.gid, 'gid')?.trim();
      caps.connectors.setSheet(brandId, sheetId, gid);
      caps.registerSheet(brandId, sheetId, gid);
      return { connected: true, brandId, sheetId, gid };
    },
  },
  {
    name: 'whatsapp_run_agent_plan',
    description: 'Run the bounded autonomous agent planner for a customer contact goal.',
    readOnly: false,
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        brandId: { type: 'string' },
        contactId: { type: 'string', description: 'Contact ID or chat JID' },
        goal: { type: 'string', description: 'Goal for the bounded planner' },
        context: { type: 'object', description: 'Optional additional context' },
      },
      required: ['contactId', 'goal'],
    },
    handler: async (args, ctx) => {
      const caps = requireService(ctx.capabilities, 'Capabilities engine');
      const planner = requireService(caps.planner, 'Bounded planner');
      const brandId = resolveBrandId(args.brandId);
      const contactId = requiredString(args.contactId, 'contactId').trim();
      const goal = requiredString(args.goal, 'goal').trim();
      const context = optionalRecord(args.context, 'context');
      const rawScopes = Array.isArray(args.allowedScopes)
        ? args.allowedScopes
        : Array.isArray(context?.allowedScopes)
          ? context.allowedScopes
          : [];
      const allowedScopes = rawScopes.filter((s): s is string => typeof s === 'string' && s.trim().length > 0);
      return planner.run({
        brandId,
        contactId,
        goal,
        allowedScopes,
        // #439: owner MCP surface; owner reads keep their granted scopes.
        lane: 'owner',
        ...(typeof context?.workflowId === 'string' ? { workflowId: context.workflowId } : {}),
        ...(typeof context?.allowWrites === 'boolean' ? { allowWrites: context.allowWrites } : {}),
        ...(typeof context?.maxSteps === 'number' ? { maxSteps: context.maxSteps } : {}),
      });
    },
  },
  {
    name: 'whatsapp_get_brand_quality',
    description: 'Get BrandBrain quality evaluation summary and metrics.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: { brandId: { type: 'string' } },
    },
    handler: async (args, ctx) => {
      const caps = requireService(ctx.capabilities, 'Capabilities engine');
      const brandId = resolveBrandId(args.brandId);
      return caps.quality.scorecard(brandId);
    },
  },
  {
    name: 'whatsapp_preview_brand_artifacts',
    description: 'Preview the artifacts a compile step would produce from one BrandBrain source: an outline, FAQ pairs and case playbooks. Nothing is stored, nothing is enabled, and no model is called.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        brandId: { type: 'string' },
        sourceId: { type: 'string', description: 'Source id from whatsapp_list_brand_sources' },
        versionId: { type: 'string', description: 'Version id from whatsapp_list_brand_sources' },
      },
      required: ['sourceId', 'versionId'],
    },
    handler: async (args, ctx) => {
      const caps = requireService(ctx.capabilities, 'Capabilities engine');
      const brandId = resolveBrandId(args.brandId);
      const sourceId = requiredString(args.sourceId, 'sourceId').trim();
      const versionId = requiredString(args.versionId, 'versionId').trim();
      if (!brandCompilePreviewEnabled()) return { enabled: false, note: 'WA_BRAND_COMPILE_PREVIEW is off, so no preview was built.' };
      const read = caps.knowledge.readSourceChunks({ brandId, sourceId, versionId });
      if (!read.available) return { enabled: true, available: false, note: 'That source or version is not in BrandBrain for this brand.' };
      return { enabled: true, available: true, sourceId, versionId, ...compileBrandArtifacts(read.chunks) };
    },
  },
];
