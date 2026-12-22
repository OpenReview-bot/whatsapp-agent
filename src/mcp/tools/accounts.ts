/**
 * #217: read parity for the account registry. Creating, suspending and deleting accounts stay owner
 * dashboard actions; this tool only lists what is registered and which account this process runs as.
 */
import { type McpToolDefinition, optionalBoolean, optionalString } from '../tool-registry';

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
        defaultAccountId: registry.defaultAccountId() ?? null,
      };
    },
  },
  {
    name: 'whatsapp_resolve_account',
    description: 'Resolve an account by its opaque id or alias, or the default account when no selector is given. Returns the account, or outcome account_selection_required with a reason (no_default, unknown_selector, alias_retired, no_accounts) and the candidate accounts to pick from; it never guesses. Read-only.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: { selector: { type: 'string', description: 'An account id (acct_...) or alias; omit for the default account' } },
    },
    handler: async (args, ctx) => {
      const registry = ctx.accountRegistry;
      if (!registry) return { enabled: false };
      return { enabled: true, ...registry.resolveSelector(optionalString(args.selector, 'selector')) };
    },
  },
];
