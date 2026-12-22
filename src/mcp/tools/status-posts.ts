import { isAudienceFilter } from '../../domain/broadcast-store';
import { STATUS_POST_KINDS, type StatusPostInput } from '../../domain/status-store';
import {
  type McpToolDefinition,
  optionalNumber,
  optionalRecord,
  optionalString,
  requireService,
  requiredString,
} from '../tool-registry';

/**
 * #499: MCP surface for WhatsApp Status posts — full parity with the
 * dashboard/API (list, inspect with stats and viewers, create/schedule,
 * cancel, reschedule, delete, repost an uncertain post, preview the
 * segment). Every send still rides the send ledger through the service;
 * tools never touch the transport directly.
 */
export const statusPostTools: McpToolDefinition[] = [
  {
    name: 'whatsapp_status_list',
    description: 'List WhatsApp Status posts with lifecycle state and delivery/view stats.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Maximum posts to return (default 50)' },
      },
    },
    handler: async (args, ctx) => {
      const service = requireService(ctx.statusService, 'Status service');
      const limit = Math.max(1, Math.min(200, Math.floor(optionalNumber(args.limit, 'limit') ?? 50)));
      return { posts: service.listPosts(limit).map((post) => Object.assign({}, post, { stats: service.stats(post.id) })) };
    },
  },
  {
    name: 'whatsapp_status_get',
    description: 'Get one WhatsApp Status post with delivery/view stats and per-viewer receipts.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Status post ID' },
      },
      required: ['id'],
    },
    handler: async (args, ctx) => {
      const service = requireService(ctx.statusService, 'Status service');
      const id = requiredString(args.id, 'id');
      const post = service.getPost(id);
      if (!post) throw new Error(`Status post ${id} not found`);
      return { post: { ...post, stats: service.stats(id) }, views: service.listViews(id) };
    },
  },
  {
    name: 'whatsapp_status_preview_audience',
    description: 'Preview the segment a Status post would reach (opted-out contacts are always excluded).',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        filter: { type: 'object', description: 'Structured BroadcastAudienceFilter object' },
      },
    },
    handler: async (args, ctx) => {
      const service = requireService(ctx.statusService, 'Status service');
      const filter = optionalRecord(args.filter, 'filter');
      if (filter && !isAudienceFilter(filter)) throw new Error('Invalid audience filter');
      return service.previewAudience(filter && isAudienceFilter(filter) ? filter : {});
    },
  },
  {
    name: 'whatsapp_status_create',
    description: 'Create a WhatsApp Status post (text, image, or video) for a contact segment, now or scheduled. Baileys only; Meta Cloud has no Status endpoint.',
    readOnly: false,
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: [...STATUS_POST_KINDS], description: 'Post kind' },
        text: { type: 'string', description: 'Text body, or caption for image/video' },
        mediaUrl: { type: 'string', description: 'Public https media URL (image/video posts)' },
        backgroundColor: { type: 'string', description: 'Text status background as #RRGGBB' },
        font: { type: 'number', description: 'Text status font index 0-5' },
        audienceFilter: { type: 'object', description: 'BroadcastAudienceFilter segment (opt-outs always excluded)' },
        scheduledAt: { type: 'number', description: 'Unix ms to post at; omit or past time posts immediately' },
      },
      required: ['kind', 'text'],
    },
    handler: async (args, ctx) => {
      const service = requireService(ctx.statusService, 'Status service');
      const kindValue = requiredString(args.kind, 'kind');
      const kind = STATUS_POST_KINDS.find((candidate) => candidate === kindValue);
      if (!kind) {
        throw new Error(`kind must be one of ${STATUS_POST_KINDS.join(', ')}`);
      }
      const audienceFilter = optionalRecord(args.audienceFilter, 'audienceFilter');
      if (audienceFilter && !isAudienceFilter(audienceFilter)) throw new Error('Invalid audienceFilter');
      const font = optionalNumber(args.font, 'font');
      if (font !== undefined && !Number.isInteger(font)) throw new Error('font must be an integer');
      const input: StatusPostInput = {
        kind,
        text: requiredString(args.text, 'text'),
        ...(optionalString(args.mediaUrl, 'mediaUrl') !== undefined
          ? { mediaUrl: optionalString(args.mediaUrl, 'mediaUrl') }
          : {}),
        ...(optionalString(args.backgroundColor, 'backgroundColor') !== undefined
          ? { backgroundColor: optionalString(args.backgroundColor, 'backgroundColor') }
          : {}),
        ...(font !== undefined ? { font } : {}),
        audienceFilter: audienceFilter && isAudienceFilter(audienceFilter) ? audienceFilter : {},
        scheduledAt: Math.trunc(optionalNumber(args.scheduledAt, 'scheduledAt') ?? Date.now()),
        createdBy: 'agent',
      };
      const post = await service.createPost(input);
      return { post: { ...post, stats: service.stats(post.id) } };
    },
  },
  {
    name: 'whatsapp_status_cancel',
    description: 'Cancel a scheduled WhatsApp Status post before it posts.',
    readOnly: false,
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'Status post ID' } },
      required: ['id'],
    },
    handler: async (args, ctx) => {
      const service = requireService(ctx.statusService, 'Status service');
      return { post: service.cancelPost(requiredString(args.id, 'id')) };
    },
  },
  {
    name: 'whatsapp_status_reschedule',
    description: 'Move a scheduled WhatsApp Status post to a new time.',
    readOnly: false,
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Status post ID' },
        scheduledAt: { type: 'number', description: 'New Unix ms posting time' },
      },
      required: ['id', 'scheduledAt'],
    },
    handler: async (args, ctx) => {
      const service = requireService(ctx.statusService, 'Status service');
      const scheduledAt = optionalNumber(args.scheduledAt, 'scheduledAt');
      if (scheduledAt === undefined || !Number.isSafeInteger(Math.trunc(scheduledAt))) {
        throw new Error('scheduledAt must be a Unix ms timestamp');
      }
      return { post: await service.reschedulePost(requiredString(args.id, 'id'), Math.trunc(scheduledAt)) };
    },
  },
  {
    name: 'whatsapp_status_delete',
    description: 'Delete a live WhatsApp Status post (a still-scheduled post is cancelled instead).',
    readOnly: false,
    annotations: { readOnlyHint: false, destructiveHint: true },
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'Status post ID' } },
      required: ['id'],
    },
    handler: async (args, ctx) => {
      const service = requireService(ctx.statusService, 'Status service');
      return { post: await service.deletePost(requiredString(args.id, 'id')) };
    },
  },
  {
    name: 'whatsapp_status_repost',
    description: 'Repost a Status post whose dispatch outcome is uncertain, as a fresh revision.',
    readOnly: false,
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Status post ID' },
        scheduledAt: { type: 'number', description: 'Unix ms to repost at (default now)' },
      },
      required: ['id'],
    },
    handler: async (args, ctx) => {
      const service = requireService(ctx.statusService, 'Status service');
      const scheduledAt = optionalNumber(args.scheduledAt, 'scheduledAt');
      return {
        post: await service.repostUncertain(
          requiredString(args.id, 'id'),
          scheduledAt === undefined ? undefined : Math.trunc(scheduledAt),
        ),
      };
    },
  },
];
