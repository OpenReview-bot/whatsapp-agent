import { GroupAdminError, type GroupAdminService } from '../../agent/group-admin-service';
import {
  canonicalizeChatId,
  optionalBoolean,
  optionalString,
  requireService,
  requiredString,
  type McpToolDefinition,
} from '../tool-registry';

// #501 slice 1: group metadata + invite lifecycle. Metadata and invite reads
// are read-only; revoke and send mutate the group's invite state and stay
// behind the service's admin guard. The invite code is a bearer credential:
// it is returned only to these owner-controlled tool calls, never logged.
function groupAdmin(ctx: { groupAdmin?: GroupAdminService }): GroupAdminService {
  return requireService(ctx.groupAdmin, 'Group admin (Baileys group operations)');
}

function groupIdArg(args: Record<string, unknown>): string {
  const groupId = requiredString(args.groupId, 'groupId').trim();
  if (groupId.length === 0 || groupId.length > 64) {
    throw new Error('groupId must be a WhatsApp group id ending in @g.us');
  }
  return groupId;
}

export const groupTools: McpToolDefinition[] = [
  {
    name: 'whatsapp_group_metadata',
    description: 'Read a WhatsApp group\'s metadata: subject, description, settings (announce/restrict/member-add/join-approval), ephemeral duration, participant count and roster with roles, and this number\'s own role. Serves the stored snapshot and refreshes it when stale; pass refresh=true to force a live fetch. Drift against the stored snapshot is reported as changedFields.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        groupId: { type: 'string', description: 'Group id ending in @g.us' },
        refresh: { type: 'boolean', description: 'Force a live metadata fetch instead of the stored snapshot' },
      },
      required: ['groupId'],
    },
    handler: async (args, ctx) => {
      const service = groupAdmin(ctx);
      const refresh = optionalBoolean(args.refresh, 'refresh') ?? false;
      const { record, refreshed, changedFields } = await service.getMetadata(groupIdArg(args), { refresh });
      const { inviteCode: _inviteCode, ...group } = record;
      return { group, refreshed, changedFields };
    },
  },
  {
    name: 'whatsapp_group_invite_get',
    description: 'Get the current invite link for a WhatsApp group this number participates in. Returns the invite code, the https://chat.whatsapp.com link, and the invite generation. Treat the link as a credential: anyone holding it can ask to join.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        groupId: { type: 'string', description: 'Group id ending in @g.us' },
      },
      required: ['groupId'],
    },
    handler: async (args, ctx) => {
      const service = groupAdmin(ctx);
      return service.getInvite(groupIdArg(args), 'mcp');
    },
  },
  {
    name: 'whatsapp_group_invite_revoke',
    description: 'Revoke a WhatsApp group\'s invite link and rotate its code; the previous link stops admitting anyone immediately. Requires this number to be a group admin. Returns the new code, link, and generation.',
    annotations: { destructiveHint: true, idempotentHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        groupId: { type: 'string', description: 'Group id ending in @g.us' },
      },
      required: ['groupId'],
    },
    handler: async (args, ctx) => {
      const service = groupAdmin(ctx);
      return service.revokeInvite(groupIdArg(args), 'mcp');
    },
  },
  {
    name: 'whatsapp_group_invite_send',
    description: 'Send a WhatsApp group\'s invite link to one direct chat through the send ledger (pacing and dedupe apply; resending the same generation to the same chat is a no-op). Requires this number to be a group admin and refuses opted-out recipients. Optionally prepend a custom message (max 1000 characters) and pick the default copy locale.',
    annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        groupId: { type: 'string', description: 'Group id ending in @g.us' },
        chatId: { type: 'string', description: 'Direct chat id to receive the invite link' },
        message: { type: 'string', description: 'Optional custom text placed before the link' },
        locale: { type: 'string', enum: ['ar', 'en'], description: 'Locale for the default invite text' },
      },
      required: ['groupId', 'chatId'],
    },
    handler: async (args, ctx) => {
      const service = groupAdmin(ctx);
      const chatIdRaw = requiredString(args.chatId, 'chatId').trim();
      if (chatIdRaw.length === 0 || chatIdRaw.length > 128) {
        throw new Error('chatId must be 1-128 characters');
      }
      const chatId = await canonicalizeChatId(ctx, chatIdRaw);
      const message = optionalString(args.message, 'message');
      const localeRaw = optionalString(args.locale, 'locale');
      if (localeRaw !== undefined && localeRaw !== 'ar' && localeRaw !== 'en') {
        throw new Error('locale must be ar or en');
      }
      try {
        return await service.sendInvite(groupIdArg(args), chatId, {
          source: 'mcp',
          ...(message !== undefined ? { message } : {}),
          ...(localeRaw !== undefined ? { locale: localeRaw } : {}),
        });
      } catch (error) {
        if (error instanceof GroupAdminError) throw new Error(`${error.code}: ${error.message}`, { cause: error });
        throw error;
      }
    },
  },
];
