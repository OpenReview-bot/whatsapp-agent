/**
 * MCP admin tools, moved out of server.ts (#270) with no behavior change: memory management, chat
 * style, time and freshness, CRM, automations, key transparency, budget and usage, read-only SQL and
 * the funnel.
 */
import { budgetStateFromLedger } from '../ai/budget-policy-store';
import { UserMemoryManager } from '../domain/user-memory';
import { buildTemporalEnvelope, clockTruth } from '../ai/temporal-guard';
import { isRecord, isStringRecord } from './records';
import { auditKeyTransparency } from '../security/key-transparency';
import { getReplyWindowStatus } from '../crm/compliance-guard';
import {
  type WhatsAppMcpServerDeps,
  optionalString,
  requiredString,
  type McpToolArgs,
  type McpToolResult,
} from './server-tool-args';

/** What runMcpAdminTool reads from createWhatsAppMcpServer. */
export interface RunMcpAdminToolContext {
  deps: WhatsAppMcpServerDeps;
}

/** Runs the memory, style, time, CRM, automation, budget, SQL and funnel tools; undefined for any other name. */
export async function runMcpAdminTool(name: string, args: McpToolArgs, context: RunMcpAdminToolContext): Promise<McpToolResult | undefined> {
  const { deps } = context;
    switch (name) {
      case 'whatsapp_manage_memory': {
        const chatId = requiredString(args?.chatId, 'chatId');
        const action = args?.action;
        if (action !== 'save' && action !== 'list' && action !== 'delete' && action !== 'clear') throw new Error('Invalid action');
        const content = optionalString(args?.content, 'content') || undefined;
        const index = args?.index ? Number(args.index) : undefined;

        const manager = new UserMemoryManager(deps.memoryStore.getSqliteStore());
        let commandText = '';
        if (action === 'save') {
          commandText = `Remember that ${content}`;
        } else if (action === 'list') {
          commandText = 'What do you remember about me?';
        } else if (action === 'delete') {
          commandText = `Forget memory #${index || 1}`;
        } else if (action === 'clear') {
          commandText = 'Clear all memories';
        }

        const brandId = 'default';
        const res = await manager.handleCommand(brandId, chatId, commandText);

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(res, null, 2)
            }
          ]
        };
      }

      case 'whatsapp_set_chat_style': {
        const chatId = requiredString(args?.chatId, 'chatId');
        const style = args?.style;
        if (style !== 'professional' && style !== 'casual' && style !== 'playful' && style !== 'assertive' && style !== 'empathetic') {
          throw new Error('Invalid style');
        }
        deps.memoryStore.setChatStyle(chatId, style);

        return {
          content: [
            {
              type: 'text',
              text: `Chat ${chatId} conversation style updated to ${style}`
            }
          ]
        };
      }

      case 'whatsapp_get_current_time': {
        const timezone = optionalString(args?.timezone, 'timezone') || 'system';
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(clockTruth({ timezone }), null, 2)
            }
          ]
        };
      }

      case 'whatsapp_check_temporal_freshness': {
        const prompt = requiredString(args?.prompt, 'prompt');
        const timezone = optionalString(args?.timezone, 'timezone') || 'system';
        const mode = args?.mode === 'strict' ? 'strict' : 'balanced';
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(buildTemporalEnvelope(prompt, { timezone, mode }), null, 2)
            }
          ]
        };
      }

      case 'whatsapp_get_crm_overview': {
        const crm = deps.memoryStore.getCrmStore();
        const overview = { ...crm.getOverview(deps.memoryStore.listDossiers()), conversations: deps.memoryStore.getConversationMetrics() };
        return { content: [{ type: 'text', text: JSON.stringify(overview, null, 2) }] };
      }

      case 'whatsapp_list_quick_replies': {
        const quickReplies = deps.memoryStore.getCrmStore().listQuickReplies();
        return { content: [{ type: 'text', text: JSON.stringify({ quickReplies }, null, 2) }] };
      }

      case 'whatsapp_create_quick_reply': {
        const title = requiredString(args?.title, 'title');
        const contentText = requiredString(args?.contentText, 'contentText');
        const shortcut = optionalString(args?.shortcut, 'shortcut');
        const category = optionalString(args?.category, 'category');
        const quickReply = deps.memoryStore.getCrmStore().createQuickReply({ title, contentText, shortcut, category });
        return { content: [{ type: 'text', text: JSON.stringify({ quickReply }, null, 2) }] };
      }

      case 'whatsapp_list_tags': {
        const tags = deps.memoryStore.getCrmStore().listTags();
        return { content: [{ type: 'text', text: JSON.stringify({ tags }, null, 2) }] };
      }

      case 'whatsapp_manage_contact_tags': {
        const chatId = requiredString(args?.chatId, 'chatId');
        const rawTags = args?.tags;
        if (!Array.isArray(rawTags) || !rawTags.every((t) => typeof t === 'string')) {
          throw new Error('tags must be an array of strings');
        }
        const crm = deps.memoryStore.getCrmStore();
        const mode = args?.mode === 'replace' ? 'replace' : 'add';
        const tags = mode === 'replace'
          ? crm.setContactTags(chatId, rawTags)
          : rawTags.map((t) => crm.addTagToContact(chatId, t));
        return { content: [{ type: 'text', text: JSON.stringify({ chatId, tags }, null, 2) }] };
      }

      case 'whatsapp_list_automations': {
        const automations = deps.memoryStore.getCrmStore().listAutomations();
        return { content: [{ type: 'text', text: JSON.stringify({ automations }, null, 2) }] };
      }

      case 'whatsapp_toggle_automation': {
        const id = requiredString(args?.id, 'id');
        if (typeof args?.enabled !== 'boolean') throw new Error('enabled must be a boolean');
        const updated = deps.memoryStore.getCrmStore().updateAutomation(id, { enabled: args.enabled });
        if (!updated) throw new Error(`Automation '${id}' not found`);
        return { content: [{ type: 'text', text: JSON.stringify({ automation: updated }, null, 2) }] };
      }

      case 'whatsapp_audit_key_transparency': {
        const allowFallback = args?.allowFallback !== false;
        const report = await auditKeyTransparency({ allowFallback });
        return { content: [{ type: 'text', text: JSON.stringify(report, null, 2) }] };
      }

      case 'whatsapp_check_reply_window': {
        const chatId = requiredString(args?.chatId, 'chatId');
        const messages = deps.memoryStore.getMessages(chatId, 25);
        const lastInbound = messages.toReversed().find((m) => !m.isFromMe);
        const lastInboundAtMs = lastInbound?.timestamp ?? 0;
        const window = getReplyWindowStatus(lastInboundAtMs);
        return { content: [{ type: 'text', text: JSON.stringify({ chatId, lastInboundAtMs, window }, null, 2) }] };
      }

      case 'whatsapp_get_budget_state': {
        const ledger = deps.usageLedger ?? deps.memoryStore.getUsageLedger();
        const workspaceId = deps.budgetWorkspaceId ?? 'default';
        const state = budgetStateFromLedger(deps.memoryStore.getBudgetPolicyStore(), ledger, workspaceId);
        return { content: [{ type: 'text', text: JSON.stringify({ workspaceId, durable: ledger.isDurable(), state }, null, 2) }] };
      }

      case 'whatsapp_get_usage_summary': {
        const accountId = optionalString(args?.accountId, 'accountId');
        // #215: the durable ledger in the store when no live one is passed, so a standalone runner reads real usage.
        const ledger = deps.usageLedger ?? deps.memoryStore.getUsageLedger();
        const summary = ledger.summary(accountId);
        return { content: [{ type: 'text', text: JSON.stringify({ summary }, null, 2) }] };
      }

      case 'whatsapp_query_sql_readonly': {
        const sql = requiredString(args?.sql, 'sql');
        const maxRows = typeof args?.maxRows === 'number' ? args.maxRows : 50;
        const result = deps.memoryStore.queryReadOnly(sql, maxRows);
        if (!result.valid) {
          return { isError: true, content: [{ type: 'text', text: result.error ?? 'Invalid read-only SQL query' }] };
        }
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
      }

      case 'whatsapp_funnel_scatter_gather': {
        if (!deps.funnelEngine) {
          throw new Error('Funnel engine is not initialized');
        }
        const method = requiredString(args?.method, 'method');
        const { payload, queryParams } = args ?? {};
        if (payload !== undefined && !isRecord(payload)) throw new Error('payload must be an object');
        if (queryParams !== undefined && !isStringRecord(queryParams)) throw new Error('queryParams must be an object with string values');
        const receipt = await deps.funnelEngine.dispatch({
          method,
          payload,
          queryParams,
          timeoutMs: args?.timeoutMs ? Number(args.timeoutMs) : undefined
        });
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(receipt, null, 2)
            }
          ]
        };
      }
      default:
        return undefined;
    }
}
