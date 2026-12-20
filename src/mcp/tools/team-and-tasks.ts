import { canonicalizeParticipantJid, normalizePhoneToChatId, toAsciiDigits } from '../../crm/phone';
import { join } from 'node:path';
import { ContextTierEngine, type ContextDomain, type ContextLevel } from '../../domain/context-tier-engine';
import { isRecord } from '../../domain/sqlite-values';
import { MemoryConsolidator } from '../../domain/memory-consolidator';
import { SmartRetrievalEngine } from '../../domain/smart-retrieval';
import { TaskSwitchEngine, type TaskPriorityLevel } from '../../agent/task-switch-engine';
import { ConversationInitiator, type InitiationPurpose } from '../../agent/conversation-initiator';
import { publicCastVoteResult, publicConsensusProposal, TeamConsensusEngine } from '../../agent/team-coordinator/executive/team-consensus-engine';
import {
  type McpToolContext,
  type McpToolDefinition,
  optionalBoolean,
  optionalNumber,
  optionalString,
  requiredString,
  resolveBrandId,
} from '../tool-registry';
import { DATA_FILES, type DataFileId } from '../../persistence/sqlite/data-files';

function isContextDomain(value: unknown): value is ContextDomain {
  return value === 'memory' || value === 'dossier' || value === 'fold' || value === 'experience';
}

/**
 * A phone number in international form (+20…, 0020… or 20…) becomes its WhatsApp chat id; a JID is
 * canonicalized when the transport can. A local number (leading 0) is refused rather than guessed.
 */
async function recipientJid(ctx: McpToolContext, raw: string): Promise<string> {
  const value = raw.trim();
  let jid = value;
  if (!value.includes('@')) {
    // Shared phone parser (#414): Arabic-Indic digits and (0) trunk notation
    // parse like everywhere else, but a bare local trunk number is still
    // refused for agent-initiated sends rather than guessed.
    const ascii = toAsciiDigits(value);
    if (/^0(?!0)/.test(ascii.replace(/[\s().\-/]/g, ''))) {
      throw new Error('chatId must be a WhatsApp JID or a phone number with its country code, for example +201001234567');
    }
    const normalized = normalizePhoneToChatId(value);
    if (!normalized) {
      throw new Error('chatId must be a WhatsApp JID or a phone number with its country code, for example +201001234567');
    }
    jid = normalized.chatId;
  }
  return ctx.whatsappClient.canonicalizeJid ? ctx.whatsappClient.canonicalizeJid(jid) : canonicalizeParticipantJid(jid);
}

function resolveDbPath(ctx: McpToolContext, id: DataFileId): string | undefined {
  return ctx.dataDir ? join(ctx.dataDir, DATA_FILES[id].file) : undefined;
}

function toPriority(raw: string | undefined): TaskPriorityLevel {
  if (raw === 'urgent' || raw === 'high' || raw === 'low') return raw;
  return 'normal';
}

function toPurpose(raw: string): InitiationPurpose {
  if (
    raw === 'sales_outreach' ||
    raw === 'team_delegation' ||
    raw === 'follow_up' ||
    raw === 'conflict_check' ||
    raw === 'vip_checkin'
  ) {
    return raw;
  }
  return 'custom';
}

function toConsensusOptions(raw: unknown): Array<{ key: string; label: string }> {
  if (!Array.isArray(raw)) return [];
  const out: Array<{ key: string; label: string }> = [];
  for (const item of raw) {
    if (isRecord(item) && typeof item.key === 'string' && typeof item.label === 'string') {
      out.push({ key: item.key, label: item.label });
    }
  }
  return out;
}

export const teamAndTaskMcpTools: McpToolDefinition[] = [
  {
    name: 'whatsapp_memory_smart_search',
    description: 'Bilingual query expansion + Reciprocal Rank Fusion (RRF) + MMR diversity search across tiered memories, folds, and experiences.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query (Arabic or English)' },
        chatId: { type: 'string', description: 'Optional contact JID' },
        brandId: { type: 'string', description: 'Brand ID (default: default)' },
        domains: { type: 'array', items: { type: 'string' }, description: 'Subset of memory, dossier, fold, experience' },
        level: { type: 'number', description: '0=L0 abstract, 1=L1 overview, 2=L2 full detail' },
        limit: { type: 'number', description: 'Max results (1-25, default: 6)' },
        diversityMMR: { type: 'boolean', description: 'Apply MMR diversity re-ranking (default: true)' },
      },
      required: ['query'],
    },
    handler: async (args, ctx) => {
      const query = requiredString(args.query, 'query').trim();
      const brandId = resolveBrandId(args.brandId);
      const chatId = optionalString(args.chatId, 'chatId')?.trim();
      const rawLevel = optionalNumber(args.level, 'level');
      const level: ContextLevel = rawLevel === 2 ? 2 : rawLevel === 1 ? 1 : 0;
      const limit = optionalNumber(args.limit, 'limit') ?? 6;
      const diversityMMR = optionalBoolean(args.diversityMMR, 'diversityMMR') ?? true;
      const domains = Array.isArray(args.domains) ? args.domains.filter(isContextDomain) : undefined;

      const tierEngine = new ContextTierEngine({
        memoryStore: ctx.memoryStore,
        experienceLedger: ctx.memoryStore.getExperienceLedger(),
      });
      const smart = new SmartRetrievalEngine(tierEngine);
      return smart.search({ brandId, chatId, query, domains, level, limit, diversityMMR });
    },
  },
  {
    name: 'whatsapp_memory_consolidate',
    description: 'Consolidate ExperienceLedger: deduplicate near-identical cases, flag stale entries, and detect semantic contradictions.',
    annotations: { idempotentHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        brandId: { type: 'string', description: 'Brand ID (default: default)' },
        dedupThreshold: { type: 'number', description: 'Jaccard similarity threshold for merging (default: 0.85)' },
        maxAgeDays: { type: 'number', description: 'Stale age threshold in days (default: 60)' },
      },
    },
    handler: async (args, ctx) => {
      const brandId = resolveBrandId(args.brandId);
      const dedupThreshold = optionalNumber(args.dedupThreshold, 'dedupThreshold');
      const maxAgeDays = optionalNumber(args.maxAgeDays, 'maxAgeDays');
      const consolidator = new MemoryConsolidator(ctx.memoryStore.getExperienceLedger());
      return consolidator.consolidate({ brandId, dedupThreshold, maxAgeDays });
    },
  },
  {
    name: 'whatsapp_task_switch',
    description: 'Claim tasks, pause with context checkpoint and switch to another task, resume, or view ready queue.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['claim', 'switch', 'resume', 'complete', 'queue'], description: 'Task action' },
        brandId: { type: 'string' },
        taskId: { type: 'string' },
        fromTaskId: { type: 'string' },
        toTaskId: { type: 'string' },
        title: { type: 'string' },
        description: { type: 'string' },
        chatId: { type: 'string' },
        assigneeId: { type: 'string' },
        assigneeName: { type: 'string' },
        priority: { type: 'string', enum: ['urgent', 'high', 'normal', 'low'] },
        summary: { type: 'string' },
        nextStep: { type: 'string' },
        contextUris: { type: 'array', items: { type: 'string' } },
      },
      required: ['action'],
    },
    handler: async (args, ctx) => {
      const action = requiredString(args.action, 'action');
      const brandId = resolveBrandId(args.brandId);
      const engine = new TaskSwitchEngine({ dbPath: resolveDbPath(ctx, 'taskClaims') });
      try {
        if (action === 'claim') {
          const title = requiredString(args.title, 'title');
          return engine.createAndClaimTask({
            brandId,
            title,
            description: optionalString(args.description, 'description'),
            chatId: optionalString(args.chatId, 'chatId'),
            assigneeId: optionalString(args.assigneeId, 'assigneeId'),
            assigneeName: optionalString(args.assigneeName, 'assigneeName'),
            priority: toPriority(optionalString(args.priority, 'priority')),
          });
        }
        if (action === 'switch') {
          const toTaskId = requiredString(args.toTaskId, 'toTaskId');
          return engine.pauseAndSwitch({
            fromTaskId: optionalString(args.fromTaskId, 'fromTaskId'),
            toTaskId,
            checkpoint: {
              summary: optionalString(args.summary, 'summary') ?? 'Checkpointed via MCP',
              nextStep: optionalString(args.nextStep, 'nextStep'),
              contextUris: Array.isArray(args.contextUris) ? args.contextUris.filter((u): u is string => typeof u === 'string') : [],
            },
          });
        }
        if (action === 'resume') {
          return engine.resumeTask(requiredString(args.taskId, 'taskId'));
        }
        if (action === 'complete') {
          return engine.completeTask(requiredString(args.taskId, 'taskId'));
        }
        if (action === 'queue') {
          return { queue: engine.getReadyQueue(brandId) };
        }
        throw new Error(`Unsupported action: ${action}`);
      } finally {
        engine.close();
      }
    },
  },
  {
    name: 'whatsapp_chat_initiate',
    description: 'Proactively open a WhatsApp conversation with a contact or team member with anti-spam cooldown and goal tracking.',
    inputSchema: {
      type: 'object',
      properties: {
        chatId: { type: 'string', description: 'Recipient WhatsApp JID or phone' },
        recipientName: { type: 'string' },
        purpose: { type: 'string', enum: ['sales_outreach', 'team_delegation', 'follow_up', 'conflict_check', 'vip_checkin', 'custom'] },
        goal: { type: 'string', description: 'Expected outcome of initiating this chat' },
        initialMessage: { type: 'string', description: 'Opening message text' },
        linkedTaskId: { type: 'string' },
        brandId: { type: 'string' },
      },
      required: ['chatId', 'purpose', 'goal', 'initialMessage'],
    },
    handler: async (args, ctx) => {
      const initiator = new ConversationInitiator({
        dbPath: resolveDbPath(ctx, 'initiatedConversations'),
        // #246: through the send ledger, keyed by the initiation, never the raw socket.
        sendDirectMessage: async (chatId, text, initiationId) => {
          const { intent } = await ctx.getDelivery().sendText({
            sourceKind: 'mcp', sourceId: `initiate:${initiationId}`, sourceRevision: 1,
            actionKind: 'text', chatId, text, policyRevision: 1,
          });
          if (['accepted', 'delivered', 'read'].includes(intent.state)) return 'sent';
          if (intent.state === 'uncertain') return 'pending';
          // Nothing reached WhatsApp. An outreach that misses its moment is not queued for later.
          const ledger = ctx.memoryStore.getSendLedger();
          if (intent.state === 'queued') ledger.failQueued(intent.id, 'initiation_not_sent');
          const reason = ledger.getEvents(intent.id).at(-1)?.reason ?? intent.state;
          throw new Error(`Opening message was not sent (${reason})`);
        },
      });
      try {
        return await initiator.initiate({
          brandId: resolveBrandId(args.brandId),
          chatId: await recipientJid(ctx, requiredString(args.chatId, 'chatId')),
          recipientName: optionalString(args.recipientName, 'recipientName'),
          purpose: toPurpose(requiredString(args.purpose, 'purpose')),
          goal: requiredString(args.goal, 'goal'),
          initialMessage: requiredString(args.initialMessage, 'initialMessage'),
          linkedTaskId: optionalString(args.linkedTaskId, 'linkedTaskId'),
        });
      } finally {
        initiator.close();
      }
    },
  },
  {
    name: 'whatsapp_team_consensus',
    description: 'Manage team consensus proposals (with optional deadline escalation and named dissent), cast weighted votes, read proposal status, sweep deadlines, recommend assignees, or detect circular deadlocks. Vote reasons and brief text are never returned.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['propose', 'vote', 'status', 'sweep_deadlines', 'detect_deadlocks', 'recommend_assignee'] },
        topic: { type: 'string' },
        options: { type: 'array', items: { type: 'object' } },
        eligibleVoters: { type: 'array', items: { type: 'string' } },
        quorumRatio: { type: 'number' },
        deadlineAt: { type: 'number' },
        proposalId: { type: 'string' },
        voterChatId: { type: 'string' },
        optionKey: { type: 'string' },
        reason: { type: 'string' },
        requiredCapabilities: { type: 'array', items: { type: 'string' } },
      },
      required: ['action'],
    },
    handler: async (args, ctx) => {
      const action = requiredString(args.action, 'action');
      const consensus = new TeamConsensusEngine({ dbPath: resolveDbPath(ctx, 'teamConsensus') });
      const taskEngine = new TaskSwitchEngine({ dbPath: resolveDbPath(ctx, 'taskClaims') });
      try {
        if (action === 'propose') {
          return publicConsensusProposal(consensus.proposeDecision({
            topic: requiredString(args.topic, 'topic'),
            options: toConsensusOptions(args.options),
            eligibleVoters: Array.isArray(args.eligibleVoters) ? args.eligibleVoters.filter((v): v is string => typeof v === 'string') : [],
            quorumRatio: optionalNumber(args.quorumRatio, 'quorumRatio'),
            deadlineAt: optionalNumber(args.deadlineAt, 'deadlineAt'),
          }));
        }
        if (action === 'vote') {
          const result = consensus.castVote({
            proposalId: requiredString(args.proposalId, 'proposalId'),
            voterChatId: requiredString(args.voterChatId, 'voterChatId'),
            optionKey: requiredString(args.optionKey, 'optionKey'),
            reason: optionalString(args.reason, 'reason'),
          });
          // #296: a recorded CEO notice stays pending for the autopilot flush; this outcome
          // carries tallies and flags only, never vote reasons or brief text.
          return publicCastVoteResult(result);
        }
        if (action === 'status') {
          const proposal = consensus.getProposal(requiredString(args.proposalId, 'proposalId'));
          return proposal ? publicConsensusProposal(proposal) : { found: false };
        }
        if (action === 'sweep_deadlines') {
          return consensus.sweepDeadlines();
        }
        if (action === 'detect_deadlocks') {
          const threads = ctx.ceoSettings ? ctx.ceoSettings.listFollowUpThreads(500, 'active') : [];
          const roster = ctx.ceoSettings ? ctx.ceoSettings.listRoster() : [];
          return { deadlocks: consensus.detectDeadlocks(threads, roster, taskEngine.listTasks({ status: 'active', limit: 200 })) };
        }
        if (action === 'recommend_assignee') {
          const roster = ctx.ceoSettings ? ctx.ceoSettings.listRoster(true) : [];
          const caps = Array.isArray(args.requiredCapabilities)
            ? args.requiredCapabilities.filter((c): c is string => typeof c === 'string')
            : [];
          return { recommendations: taskEngine.recommendAssignee(roster, caps) };
        }
        throw new Error(`Unsupported action: ${action}`);
      } finally {
        consensus.close();
        taskEngine.close();
      }
    },
  },
];
