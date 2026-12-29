import {
  canonicalizeChatId,
  type McpToolDefinition,
  optionalBoolean,
  requiredString,
} from '../tool-registry';

/**
 * #924: MCP read surface for owner-defined custom contact fields.
 * Read-only by design — the AI may read values but never invents or
 * writes one; definitions and edits stay with the owner in the cockpit.
 * Empty values are reported as null and must stay empty.
 */
export const crmCustomFieldTools: McpToolDefinition[] = [
  {
    name: 'whatsapp_list_custom_fields',
    description: 'List owner-defined custom contact field definitions (key, label, type, options, required, archived). Read-only.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        includeArchived: { type: 'boolean', description: 'Include archived fields (default true)' },
      },
    },
    handler: async (args, ctx) => {
      const includeArchived = optionalBoolean(args.includeArchived, 'includeArchived') ?? true;
      return { fields: ctx.memoryStore.getCrmStore().listCustomFields(includeArchived) };
    },
  },
  {
    name: 'whatsapp_get_contact_custom_fields',
    description: 'Read a contact\'s custom field values with their definitions. Values are owner-entered; null means empty and must never be invented or filled in. Read-only.',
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
      return { chatId, values: ctx.memoryStore.getCrmStore().getContactCustomFields(chatId) };
    },
  },
];
