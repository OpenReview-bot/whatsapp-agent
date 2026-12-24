/**
 * MCP operations tools, moved out of server.ts (#270) with no behavior change: runtime status, the
 * inbound archive and job requeues, chat mode, conversation status and assignment, and draft approval.
 */
import type { SendIntentService } from '../domain/send-intent-service';
import { recordDraftDecision } from '../agent/team-coordinator/executive/owner-preferences';
import { executeApprovedPlannerAction, PLANNER_DRAFT_SERVER } from '../agent/bounded-planner';
import { executeApprovedHarnessTool } from '../agent/approved-tool-execution';
import { parseConversationStatus } from '../domain/conversation-lifecycle';
import { isTrifectaDraft, pendingApprovals } from './trifecta-guard';
import { describeErrorDetail, logEvent } from '../observability/safe-log';
import {
  type WhatsAppMcpServerDeps,
  optionalString,
  requiredString,
  type McpToolArgs,
  type McpToolResult,
} from './server-tool-args';

/** What runMcpOpsTool reads from createWhatsAppMcpServer. */
export interface RunMcpOpsToolContext {
  deps: WhatsAppMcpServerDeps;
  /** The send-intent service, built on first use. */
  getDelivery: () => SendIntentService;
}

/** Runs the status, inbound archive, conversation and draft approval tools; undefined for any other name. */
export async function runMcpOpsTool(name: string, args: McpToolArgs, context: RunMcpOpsToolContext): Promise<McpToolResult | undefined> {
  const { deps, getDelivery } = context;
    switch (name) {
      case 'whatsapp_get_status': {
        const state = deps.whatsappClient.getState();
        const pendingDrafts = deps.memoryStore.getPendingDrafts();
        // #580: history coverage rollup — how many chats still have
        // unproven backfill, so "no results" is never read as "no history".
        const coverage = deps.memoryStore.getHistoryCoverageRollup();
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  connectionState: state.state,
                  connectedUser: state.connectedUser,
                  pendingDraftsCount: pendingDrafts.length,
                  pendingMcpApprovals: pendingApprovals(deps.memoryStore),
                  persona: deps.moderatorAgent.getPersona().name,
                  historyCoverage: {
                    totalChats: coverage.totalChats,
                    complete: coverage.complete,
                    partial: coverage.partial,
                    unknown: coverage.unknown,
                    gapCount: coverage.gapCount,
                    totalMessages: coverage.totalMessages,
                    ...(coverage.oldestCoverageAt !== undefined
                      ? { oldestCoverageAt: coverage.oldestCoverageAt }
                      : {}),
                  },
                  historyBackfill: deps.historyBackfill?.capability() ?? {
                    supported: false,
                    reason: 'History backfill is not composed in this runtime',
                  },
                },
                null,
                2
              )
            }
          ]
        };
      }

      case 'whatsapp_inbound_archive_status': {
        const archive = deps.memoryStore.getWebhookArchive();
        const ledger = deps.memoryStore.getInboundJobLedger();
        const limit = Math.max(1, Math.min(50, Math.floor(Number(args?.limit ?? 10)) || 10));
        const problems = [...archive.list(limit, 'dead'), ...archive.list(limit, 'error')]
          .slice(0, limit)
          .map(row => ({
            id: row.id, provider: row.provider, status: row.status,
            reasonCode: row.reasonCode, attempts: row.attempts,
            droppedCount: row.droppedCount, receivedAt: row.receivedAt
          }));
        const failedJobs = ledger.listByState('failed', limit).map(job => ({
          id: job.id, chatId: job.chatId, messageId: job.messageId,
          attemptCount: job.attemptCount, lastError: job.lastError
        }));
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({ summary: archive.summary(Date.now()), problems, failedJobs }, null, 2)
          }]
        };
      }

      case 'whatsapp_inbound_archive_requeue': {
        const id = typeof args?.id === 'string' ? args.id.trim() : '';
        if (!id) throw new Error('Archive row id is required');
        const requeued = deps.memoryStore.getWebhookArchive().requeue(id, Date.now());
        if (!requeued) throw new Error(`Archive row ${id} not found or not requeueable`);
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({ success: true, id, status: requeued.status, note: 'Queued for the replay sweep' })
          }]
        };
      }

      case 'whatsapp_inbound_job_requeue': {
        const id = typeof args?.id === 'string' ? args.id.trim() : '';
        if (!id) throw new Error('Inbound job id is required');
        const job = deps.memoryStore.getInboundJobLedger().requeue(id, Date.now());
        if (!job) throw new Error(`Inbound job ${id} not found or not failed`);
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({ success: true, id, state: job.state, note: 'Queued for the inbound recovery sweep' })
          }]
        };
      }

      case 'whatsapp_set_chat_mode': {
        const chatId = requiredString(args?.chatId, 'chatId');
        const mode = args?.mode;
        if (mode !== 'autopilot' && mode !== 'copilot' && mode !== 'human') throw new Error('Invalid mode');
        if (mode === 'autopilot' && !deps.moderatorAgent.isPersonaConfigured()) {
          throw new Error('Save the assistant persona in Settings before enabling autopilot');
        }
        deps.memoryStore.setChatMode(chatId, mode);
        return {
          content: [
            {
              type: 'text',
              text: `Chat ${chatId} mode updated to ${mode}`
            }
          ]
        };
      }

      case 'whatsapp_set_conversation_status': {
        const chatId = requiredString(args?.chatId, 'chatId');
        const status = parseConversationStatus(args?.status);
        if (!status) throw new Error('status must be one of open, pending, resolved');
        const result = deps.memoryStore.setConversationStatus(chatId, status);
        if (!result.ok) {
          throw new Error(result.reason === 'not_found' ? `Chat ${chatId} not found` : `Cannot move a ${result.from} conversation to ${result.to}`);
        }
        return { content: [{ type: 'text', text: JSON.stringify(result.chat, null, 2) }] };
      }

      case 'whatsapp_assign_conversation': {
        const chatId = requiredString(args?.chatId, 'chatId');
        const assignee = args?.assignee === undefined || args?.assignee === null ? null : requiredString(args.assignee, 'assignee');
        const result = deps.memoryStore.assignConversation(chatId, assignee);
        if (!result.ok) {
          throw new Error(result.reason === 'not_found' ? `Chat ${chatId} not found` : 'assignee must be owner or a roster member id');
        }
        return { content: [{ type: 'text', text: JSON.stringify(result.chat, null, 2) }] };
      }

      case 'whatsapp_get_conversation_metrics': {
        return { content: [{ type: 'text', text: JSON.stringify(deps.memoryStore.getConversationMetrics(), null, 2) }] };
      }

      case 'whatsapp_get_conversation_lifecycle': {
        const chatId = requiredString(args?.chatId, 'chatId');
        const chat = deps.memoryStore.getChat(chatId);
        if (!chat) throw new Error(`Chat ${chatId} not found`);
        const limit = Number(args?.limit ?? 50);
        const events = deps.memoryStore.listLifecycleEvents(chatId, Number.isFinite(limit) ? limit : 50);
        return { content: [{ type: 'text', text: JSON.stringify({ chat, events }, null, 2) }] };
      }

      case 'whatsapp_approve_draft': {
        const draftId = requiredString(args?.draftId, 'draftId');
        let editedText = optionalString(args?.editedText, 'editedText') || undefined;
        const draft = deps.memoryStore.getDraft(draftId);
        // #581: trifecta approvals are granted by the owner in the dashboard,
        // never through the MCP session that requested them.
        if (isTrifectaDraft(draft)) {
          return {
            isError: true,
            content: [{ type: 'text', text: `Draft ${draftId} is an MCP lethal-trifecta approval (#581). The owner approves or rejects it in the dashboard; it cannot be approved through this MCP session.` }]
          };
        }
        if (draft?.toolCall && draft.status === 'pending') {
          // #447: held customer-lane planner writes execute via the planner, not external MCP.
          if (draft.toolCall.serverName === PLANNER_DRAFT_SERVER) {
            if (!deps.capabilities?.planner) {
              throw new Error('Planner is not configured to execute the held action');
            }
            const executed = await executeApprovedPlannerAction(deps.capabilities.planner, draft);
            if (!editedText && !draft.proposedReply.trim()) editedText = executed.followUpText;
          // #439: harness tool drafts execute through the tool registry in the owner lane.
          } else if (draft.toolCall.serverName === 'harness') {
            if (!deps.capabilities?.registry) {
              throw new Error('Harness tool registry is not configured to execute tool draft');
            }
            const harnessResult = await executeApprovedHarnessTool(deps.capabilities.registry, draft.toolCall, draftId);
            if (!harnessResult.ok) {
              throw new Error(harnessResult.error || `Harness tool '${draft.toolCall.namespacedName}' failed`);
            }
          } else {
            if (!deps.mcpClientManager) {
              throw new Error('External MCP client manager is not configured to execute tool draft');
            }
            const toolResult = await deps.mcpClientManager.callTool(draft.toolCall.namespacedName, draft.toolCall.args, { approvalSatisfied: true });
            if (!toolResult.ok) {
              throw new Error(toolResult.error || `External MCP tool '${draft.toolCall.namespacedName}' failed`);
            }
          }
          if (!editedText && !draft.proposedReply.trim()) {
            editedText = draft.toolCall.proposedFollowUp?.trim() || `Done — executed ${draft.toolCall.toolName}.`;
          }
        }
        const approved = await getDelivery().approveDraft(draftId, editedText);
        if (approved.teamGoverned) {
          throw new Error(`Draft ${draftId} is for a chat that follows a project task; approve its messages on the team proposals list`);
        }
        // #495: approval fails closed when the answered message was
        // edited or deleted after the draft was written.
        if (approved.fenced) {
          throw new Error(`Draft ${draftId} expired: the message it answers was ${approved.fenced === 'answered_message_deleted' ? 'deleted' : 'edited'} after the draft was written`);
        }
        if (!approved.result) throw new Error(`Draft ${draftId} not found or already processed`);
        // #308: an edit to an executive draft teaches the executive assistant; customer drafts are
        // learned from the dashboard as before.
        if (approved.created && draft) {
          try {
            recordDraftDecision({ draft, outcome: 'approved', revisedReply: editedText ?? draft.proposedReply, preferences: deps.ceoSettings?.preferences });
          } catch (err: unknown) {
            logEvent('warn', 'draft_learning_failed', { error: describeErrorDetail(err) });
          }
        }
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              draftId,
              approved: approved.created,
              intentId: approved.result.intent.id,
              state: approved.result.intent.state,
              messageId: approved.result.intent.nativeMessageId ?? null
            })
          }]
        };
      }
      default:
        return undefined;
    }
}
