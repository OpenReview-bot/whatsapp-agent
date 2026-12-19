import { isRecord } from '../mcp/records';
import { isAudienceFilter } from '../domain/broadcast-store';
import { STATUS_POST_KINDS, type StatusPostInput } from '../domain/status-store';
import type { StatusService } from './status-service';
import type { ToolRegistry } from './tools';

/**
 * #499: harness (internal agent) surface for WhatsApp Status posts, at
 * parity with the dashboard and MCP tools. Reads that expose other
 * contacts' segment data stay out of customer turns (#439); writes go
 * through StatusService and therefore through the send ledger.
 */
export function registerStatusTools(
  registry: ToolRegistry,
  brandId: string,
  deps: { service: StatusService }
): void {
  registry.register(brandId, {
    name: 'status_find_audience',
    kind: 'read',
    // #439: returns other contacts' segment data; never in a customer turn.
    customerLane: 'excluded',
    scope: 'status:read',
    description: 'Preview how many previous contacts a WhatsApp Status segment would reach (opt-outs always excluded).',
    parameters: {
      type: 'OBJECT',
      properties: {
        query: { type: 'STRING' },
        stages: { type: 'ARRAY', items: { type: 'STRING' } },
        limit: { type: 'INTEGER' },
      },
    },
    validate: (value): value is { query?: string; stages?: string[]; limit?: number } =>
      isRecord(value)
      && (value.query === undefined || typeof value.query === 'string')
      && (value.stages === undefined || (Array.isArray(value.stages) && value.stages.every((s) => typeof s === 'string')))
      && (value.limit === undefined || (typeof value.limit === 'number' && Number.isFinite(value.limit))),
    execute: async (input) => {
      const result = deps.service.previewAudience({
        ...(input.query ? { query: input.query } : {}),
        ...(input.stages?.length ? { stages: input.stages } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
      });
      return {
        count: result.count,
        contacts: result.contacts.map((c) => ({
          chatId: c.chatId, name: c.name, stage: c.stage, messageCount: c.messageCount,
        })),
      };
    },
  });

  registry.register(brandId, {
    name: 'status_create_post',
    kind: 'write',
    scope: 'status:write',
    description: 'Create a WhatsApp Status post (text, image, or video) for a contact segment, now or scheduled. Baileys only.',
    parameters: {
      type: 'OBJECT',
      properties: {
        kind: { type: 'STRING', enum: [...STATUS_POST_KINDS] },
        text: { type: 'STRING' },
        mediaUrl: { type: 'STRING' },
        backgroundColor: { type: 'STRING' },
        font: { type: 'INTEGER' },
        query: { type: 'STRING' },
        stages: { type: 'ARRAY', items: { type: 'STRING' } },
        scheduledAt: { type: 'INTEGER' },
      },
      required: ['kind', 'text'],
    },
    validate: (value): value is {
      kind: string; text: string; mediaUrl?: string; backgroundColor?: string; font?: number;
      query?: string; stages?: string[]; scheduledAt?: number;
    } => isRecord(value)
      && typeof value.kind === 'string' && STATUS_POST_KINDS.some((kind) => kind === value.kind)
      && typeof value.text === 'string'
      && (value.mediaUrl === undefined || typeof value.mediaUrl === 'string')
      && (value.backgroundColor === undefined || typeof value.backgroundColor === 'string')
      && (value.font === undefined || (typeof value.font === 'number' && Number.isInteger(value.font)))
      && (value.query === undefined || typeof value.query === 'string')
      && (value.stages === undefined || (Array.isArray(value.stages) && value.stages.every((s) => typeof s === 'string')))
      && (value.scheduledAt === undefined || (typeof value.scheduledAt === 'number' && Number.isSafeInteger(value.scheduledAt))),
    execute: async (input) => {
      const audienceFilter = {
        ...(input.query ? { query: input.query } : {}),
        ...(input.stages?.length ? { stages: input.stages } : {}),
      };
      if (!isAudienceFilter(audienceFilter)) throw new Error('Invalid status audience filter');
      const kind = STATUS_POST_KINDS.find((candidate) => candidate === input.kind);
      if (!kind) throw new Error('Invalid status post kind');
      const postInput: StatusPostInput = {
        kind,
        text: input.text,
        ...(input.mediaUrl !== undefined ? { mediaUrl: input.mediaUrl } : {}),
        ...(input.backgroundColor !== undefined ? { backgroundColor: input.backgroundColor } : {}),
        ...(input.font !== undefined ? { font: input.font } : {}),
        audienceFilter,
        scheduledAt: input.scheduledAt ?? Date.now(),
        createdBy: 'agent',
      };
      const post = await deps.service.createPost(postInput);
      return { post: { ...post, stats: deps.service.stats(post.id) } };
    },
  });

  registry.register(brandId, {
    name: 'status_list_posts',
    kind: 'read',
    customerLane: 'excluded',
    scope: 'status:read',
    description: 'List WhatsApp Status posts with lifecycle state and delivery/view stats.',
    parameters: {
      type: 'OBJECT',
      properties: { limit: { type: 'INTEGER' } },
    },
    validate: (value): value is { limit?: number } =>
      isRecord(value) && (value.limit === undefined || (typeof value.limit === 'number' && Number.isFinite(value.limit))),
    execute: async (input) => ({
      posts: deps.service.listPosts(input.limit ?? 50)
        .map((post) => Object.assign({}, post, { stats: deps.service.stats(post.id) })),
    }),
  });

  registry.register(brandId, {
    name: 'status_cancel_post',
    kind: 'write',
    scope: 'status:write',
    description: 'Cancel a scheduled WhatsApp Status post before it posts.',
    parameters: {
      type: 'OBJECT',
      properties: { id: { type: 'STRING' } },
      required: ['id'],
    },
    validate: (value): value is { id: string } =>
      isRecord(value) && typeof value.id === 'string' && value.id.trim().length > 0,
    execute: async (input) => ({ post: deps.service.cancelPost(input.id) }),
  });
}
