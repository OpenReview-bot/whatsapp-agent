/**
 * #217: read parity for the account registry. Creating, suspending and deleting accounts stay owner
 * dashboard actions; this tool only lists what is registered and which account this process runs as.
 */
import { type McpToolDefinition, optionalBoolean } from '../tool-registry';

export const accountTools: McpToolDefinition[] = [
  {
    name: 'whatsapp_list_accounts',
    description: 'List the registered WhatsApp account instances, newest first: opaque id, label, transport, brand, the JID or phone number id it serves, its own data and session directory, and its status (active, suspended, pending_delete, deleted), plus which account this process runs as. Returns enabled false when no account registry is configured. Read-only.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: { includeDeleted: { type: 'boolean', description: 'Include deleted tombstones (default false)' } },
    },
    handler: async (args, ctx) => {
      const registry = ctx.accountRegistry;
      if (!registry) return { enabled: false, items: [], currentAccountId: null };
      return {
        enabled: true,
        items: registry.list(optionalBoolean(args.includeDeleted, 'includeDeleted') ?? false),
        currentAccountId: ctx.accountId ?? null,
      };
    },
  },
];
