/**
 * #221 slice 2: read parity for imported integration manifest drafts. Importing stays an owner
 * dashboard action; these tools only read what was imported. Nothing here approves or activates.
 */
import {
  type McpToolDefinition,
  optionalBoolean,
  optionalNumber,
  optionalString,
  requiredString,
} from '../tool-registry';

export const integrationTools: McpToolDefinition[] = [
  {
    name: 'whatsapp_list_integration_drafts',
    description: 'List imported integration manifest drafts, newest first: id, integration id, name, revision, manifest digest, whether a blocking risk finding keeps it unapprovable, and risk counts. Pass integrationId for every revision of one integration. Read-only; nothing is approved or activated.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        integrationId: { type: 'string', description: 'Only this integration, every revision' },
        includeSuperseded: { type: 'boolean', description: 'Include superseded revisions (default false)' },
        offset: { type: 'number', description: 'Page offset (default 0, 20 per page)' },
      },
    },
    handler: async (args, ctx) => {
      const drafts = ctx.memoryStore.getIntegrationDraftStore();
      const integrationId = optionalString(args.integrationId, 'integrationId');
      if (integrationId !== undefined) return { integrationId, items: drafts.history(integrationId) };
      const offset = optionalNumber(args.offset, 'offset') ?? 0;
      if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('offset must be a non-negative integer');
      return drafts.list({ offset, includeSuperseded: optionalBoolean(args.includeSuperseded, 'includeSuperseded') ?? false });
    },
  },
  {
    name: 'whatsapp_get_integration_draft',
    description: 'Read one imported integration manifest draft by id: the parsed manifest, its digests, the static risk review, the latest sandbox verification of that exact manifest (null when none ran), and its approval state: approved, active, inactive or revoked (null when not approved). Read-only.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: { draftId: { type: 'string', description: 'The draft id from whatsapp_list_integration_drafts' } },
      required: ['draftId'],
    },
    handler: async (args, ctx) => {
      const drafts = ctx.memoryStore.getIntegrationDraftStore();
      const draftId = requiredString(args.draftId, 'draftId');
      const draft = drafts.get(draftId);
      if (!draft) throw new Error('Integration draft not found');
      return {
        draft,
        latestVerification: drafts.latestVerification(draftId) ?? null,
        revision: ctx.memoryStore.getIntegrationLifecycleStore().revision(draftId) ?? null,
      };
    },
  },
  {
    name: 'whatsapp_list_published_integration_tools',
    description: 'List the integration tools that may run now: each tool of every active, unrevoked integration revision, with its effect and the manifest digest it was approved under. Read-only; approving, activating and revoking stay owner dashboard actions.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {} },
    handler: async (_args, ctx) => ({ tools: ctx.memoryStore.getIntegrationLifecycleStore().publishedTools() }),
  },
];
