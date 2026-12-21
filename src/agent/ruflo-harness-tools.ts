import { CUSTOMER_LANE_REFUSAL, type ToolRegistry } from './tools';
import { ContextTierEngine, type ContextDomain, type ContextLevel } from '../domain/context-tier-engine';
import { SmartRetrievalEngine } from '../domain/smart-retrieval';
import { MemoryConsolidator } from '../domain/memory-consolidator';
import type { MemoryStore } from '../domain/memory-store';
import type { TaskPriorityLevel, TaskSwitchEngine } from './task-switch-engine';
import type { ConversationInitiator, InitiationPurpose } from './conversation-initiator';
import type { CeoExecutiveSettingsStore } from './team-coordinator/executive/ceo-settings';
import { publicCastVoteResult, publicConsensusProposal, type TeamConsensusEngine } from './team-coordinator/executive/team-consensus-engine';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isPriority(value: unknown): value is TaskPriorityLevel {
  return value === 'urgent' || value === 'high' || value === 'normal' || value === 'low';
}

function isPurpose(value: unknown): value is InitiationPurpose {
  return (
    value === 'sales_outreach' ||
    value === 'team_delegation' ||
    value === 'follow_up' ||
    value === 'conflict_check' ||
    value === 'vip_checkin' ||
    value === 'custom'
  );
}

function isContextDomain(value: unknown): value is ContextDomain {
  return value === 'memory' || value === 'dossier' || value === 'fold' || value === 'experience';
}

/** #439: bind smart search to the current chat and keep brand-global experiences out. */
function bindSmartSearchToChat<T>(input: T, chatId: string): T {
  if (!isRecord(input)) return input;
  if (typeof input.chatId === 'string' && input.chatId !== chatId) {
    throw new Error(`${CUSTOMER_LANE_REFUSAL}: memory search names a different contact`);
  }
  const requested = Array.isArray(input.domains) ? input.domains.filter(isContextDomain) : undefined;
  const scoped = (requested ?? ['memory', 'fold']).filter((d) => d === 'memory' || d === 'fold');
  if (requested && scoped.length === 0) {
    throw new Error(`${CUSTOMER_LANE_REFUSAL}: brand-global experience search is not available in the customer lane`);
  }
  return { ...input, chatId, domains: scoped.length > 0 ? scoped : ['memory', 'fold'] };
}

export interface RufloHarnessDeps {
  memoryStore?: MemoryStore;
  taskEngine?: TaskSwitchEngine;
  initiator?: ConversationInitiator;
  ceoSettings?: CeoExecutiveSettingsStore;
  consensusEngine?: TeamConsensusEngine;
}

/**
 * Registers Ruflo-inspired memory evolution, task switching, proactive initiation,
 * and team consensus tools in ToolRegistry.
 */
export function registerRufloHarnessTools(
  registry: ToolRegistry,
  brandId: string,
  deps: RufloHarnessDeps
): void {
  if (deps.memoryStore) {
    const ledger = deps.memoryStore.getExperienceLedger();
    const tierEngine = new ContextTierEngine({ memoryStore: deps.memoryStore, experienceLedger: ledger });
    const smartRetrieval = new SmartRetrievalEngine(tierEngine);
    const consolidator = new MemoryConsolidator(ledger);

    registry.register(brandId, {
      name: 'memory.smart_search',
      kind: 'read',
      customerLane: 'chat_scoped',
      scopeToChat: bindSmartSearchToChat,
      scope: 'context:read',
      description: 'Bilingual query expansion + RRF fusion + MMR diversity search across tiered memories, folds, and experiences.',
      parameters: {
        type: 'OBJECT',
        properties: {
          query: { type: 'STRING' },
          chatId: { type: 'STRING' },
          domains: { type: 'ARRAY', items: { type: 'STRING' } },
          level: { type: 'INTEGER' },
          limit: { type: 'INTEGER' },
        },
        required: ['query'],
      },
      validate: (v): v is { query: string; chatId?: string; domains?: ContextDomain[]; level?: ContextLevel; limit?: number } =>
        isRecord(v) && typeof v.query === 'string' && v.query.trim().length > 0,
      execute: async (input) => {
        const domains = Array.isArray(input.domains) ? input.domains.filter(isContextDomain) : undefined;
        const level: ContextLevel = input.level === 2 ? 2 : input.level === 1 ? 1 : 0;
        return smartRetrieval.search({
          brandId,
          chatId: typeof input.chatId === 'string' ? input.chatId : undefined,
          query: input.query,
          domains,
          level,
          limit: typeof input.limit === 'number' ? input.limit : 6,
        });
      },
    });

    registry.register(brandId, {
      name: 'memory.consolidate',
      kind: 'write',
      scope: 'context:write',
      description: 'Consolidate experience memories: merge near-duplicates, prune stale entries, and detect contradictions.',
      parameters: {
        type: 'OBJECT',
        properties: {
          dedupThreshold: { type: 'NUMBER' },
          maxAgeDays: { type: 'INTEGER' },
        },
      },
      validate: (v): v is { dedupThreshold?: number; maxAgeDays?: number } => isRecord(v),
      execute: async (input) => consolidator.consolidate({
        brandId,
        dedupThreshold: typeof input.dedupThreshold === 'number' ? input.dedupThreshold : undefined,
        maxAgeDays: typeof input.maxAgeDays === 'number' ? input.maxAgeDays : undefined,
      }),
    });
  }

  if (deps.taskEngine) {
    const taskEngine = deps.taskEngine;

    registry.register(brandId, {
      name: 'task.claim',
      kind: 'write',
      scope: 'task:write',
      description: 'Create and claim a task with priority and required capabilities.',
      parameters: {
        type: 'OBJECT',
        properties: {
          title: { type: 'STRING' },
          description: { type: 'STRING' },
          chatId: { type: 'STRING' },
          assigneeId: { type: 'STRING' },
          assigneeName: { type: 'STRING' },
          priority: { type: 'STRING' },
          requiredCapabilities: { type: 'ARRAY', items: { type: 'STRING' } },
        },
        required: ['title'],
      },
      validate: (v): v is { title: string; description?: string; chatId?: string; assigneeId?: string; assigneeName?: string; priority?: TaskPriorityLevel; requiredCapabilities?: string[] } =>
        isRecord(v) && typeof v.title === 'string' && v.title.trim().length > 0,
      execute: async (input) => taskEngine.createAndClaimTask({
        brandId,
        title: input.title,
        description: typeof input.description === 'string' ? input.description : undefined,
        chatId: typeof input.chatId === 'string' ? input.chatId : undefined,
        assigneeId: typeof input.assigneeId === 'string' ? input.assigneeId : undefined,
        assigneeName: typeof input.assigneeName === 'string' ? input.assigneeName : undefined,
        priority: isPriority(input.priority) ? input.priority : 'normal',
        requiredCapabilities: Array.isArray(input.requiredCapabilities)
          ? input.requiredCapabilities.filter((c): c is string => typeof c === 'string')
          : [],
      }),
    });

    registry.register(brandId, {
      name: 'task.switch',
      kind: 'write',
      scope: 'task:write',
      description: 'Pause and checkpoint the current task, then switch to another task.',
      parameters: {
        type: 'OBJECT',
        properties: {
          fromTaskId: { type: 'STRING' },
          toTaskId: { type: 'STRING' },
          summary: { type: 'STRING' },
          nextStep: { type: 'STRING' },
          contextUris: { type: 'ARRAY', items: { type: 'STRING' } },
        },
        required: ['toTaskId'],
      },
      validate: (v): v is { fromTaskId?: string; toTaskId: string; summary?: string; nextStep?: string; contextUris?: string[] } =>
        isRecord(v) && typeof v.toTaskId === 'string' && v.toTaskId.trim().length > 0,
      execute: async (input) => taskEngine.pauseAndSwitch({
        fromTaskId: typeof input.fromTaskId === 'string' ? input.fromTaskId : undefined,
        toTaskId: input.toTaskId,
        checkpoint: {
          summary: typeof input.summary === 'string' ? input.summary : 'Paused via task.switch',
          nextStep: typeof input.nextStep === 'string' ? input.nextStep : undefined,
          contextUris: Array.isArray(input.contextUris)
            ? input.contextUris.filter((u): u is string => typeof u === 'string')
            : [],
        },
      }),
    });

    registry.register(brandId, {
      name: 'task.resume',
      kind: 'write',
      scope: 'task:write',
      description: 'Resume a paused task and restore its saved context checkpoint.',
      parameters: {
        type: 'OBJECT',
        properties: { taskId: { type: 'STRING' } },
        required: ['taskId'],
      },
      validate: (v): v is { taskId: string } => isRecord(v) && typeof v.taskId === 'string' && v.taskId.trim().length > 0,
      execute: async (input) => taskEngine.resumeTask(input.taskId),
    });

    registry.register(brandId, {
      name: 'task.steal',
      kind: 'write',
      scope: 'task:write',
      description: 'Reassign (steal) a stealable, paused, or blocked task to another team member.',
      parameters: {
        type: 'OBJECT',
        properties: {
          taskId: { type: 'STRING' },
          newAssigneeId: { type: 'STRING' },
          newAssigneeName: { type: 'STRING' },
        },
        required: ['taskId', 'newAssigneeId', 'newAssigneeName'],
      },
      validate: (v): v is { taskId: string; newAssigneeId: string; newAssigneeName: string } =>
        isRecord(v) && typeof v.taskId === 'string' && typeof v.newAssigneeId === 'string' && typeof v.newAssigneeName === 'string',
      execute: async (input) => taskEngine.stealTask(input.taskId, input.newAssigneeId, input.newAssigneeName),
    });

    if (deps.ceoSettings) {
      const ceoSettings = deps.ceoSettings;

      registry.register(brandId, {
        name: 'task.recommend_assignee',
        kind: 'read',
        // #439: staff roster scoring is internal; never in a customer turn.
        customerLane: 'excluded',
        scope: 'task:read',
        description: 'Score active roster members using MoE-style capability matching, load balancing, and working hours.',
        parameters: {
          type: 'OBJECT',
          properties: {
            requiredCapabilities: { type: 'ARRAY', items: { type: 'STRING' } },
          },
          required: ['requiredCapabilities'],
        },
        validate: (v): v is { requiredCapabilities: string[] } =>
          isRecord(v) && Array.isArray(v.requiredCapabilities),
        execute: async (input) => ({
          recommendations: taskEngine.recommendAssignee(
            ceoSettings.listRoster(true),
            input.requiredCapabilities.filter((c): c is string => typeof c === 'string')
          ),
        }),
      });

      registry.register(brandId, {
        name: 'task.rebalance',
        kind: 'read',
        // #439: staff workload data is internal; never in a customer turn.
        customerLane: 'excluded',
        scope: 'task:read',
        description: 'Detect overloaded team members and propose safe task reassignments.',
        parameters: {
          type: 'OBJECT',
          properties: { maxActivePerMember: { type: 'INTEGER' } },
        },
        validate: (v): v is { maxActivePerMember?: number } => isRecord(v),
        execute: async (input) => ({
          suggestions: taskEngine.rebalanceOverloaded(
            ceoSettings.listRoster(true),
            typeof input.maxActivePerMember === 'number' ? input.maxActivePerMember : 3
          ),
        }),
      });
    }
  }

  if (deps.initiator) {
    const initiator = deps.initiator;
    registry.register(brandId, {
      name: 'chat.initiate',
      kind: 'write',
      scope: 'chat:write',
      description: 'Proactively initiate a WhatsApp conversation with anti-spam cooldowns and goal tracking.',
      parameters: {
        type: 'OBJECT',
        properties: {
          chatId: { type: 'STRING' },
          recipientName: { type: 'STRING' },
          purpose: { type: 'STRING' },
          goal: { type: 'STRING' },
          initialMessage: { type: 'STRING' },
          linkedTaskId: { type: 'STRING' },
        },
        required: ['chatId', 'purpose', 'goal', 'initialMessage'],
      },
      validate: (v): v is { chatId: string; recipientName?: string; purpose: InitiationPurpose; goal: string; initialMessage: string; linkedTaskId?: string } =>
        isRecord(v) &&
        typeof v.chatId === 'string' &&
        isPurpose(v.purpose) &&
        typeof v.goal === 'string' &&
        typeof v.initialMessage === 'string',
      execute: async (input) => initiator.initiate({
        brandId,
        chatId: input.chatId,
        recipientName: typeof input.recipientName === 'string' ? input.recipientName : undefined,
        purpose: input.purpose,
        goal: input.goal,
        initialMessage: input.initialMessage,
        linkedTaskId: typeof input.linkedTaskId === 'string' ? input.linkedTaskId : undefined,
      }),
    });
  }

  if (deps.consensusEngine) {
    const consensus = deps.consensusEngine;

    registry.register(brandId, {
      name: 'team.consensus_propose',
      kind: 'write',
      scope: 'team:write',
      description: 'Create a weighted quorum decision proposal for team/staff conflict resolution.',
      parameters: {
        type: 'OBJECT',
        properties: {
          topic: { type: 'STRING' },
          options: { type: 'ARRAY', items: { type: 'OBJECT' } },
          eligibleVoters: { type: 'ARRAY', items: { type: 'STRING' } },
          quorumRatio: { type: 'NUMBER' },
          deadlineAt: { type: 'NUMBER' },
        },
        required: ['topic', 'options', 'eligibleVoters'],
      },
      validate: (v): v is { topic: string; options: Array<{ key: string; label: string }>; eligibleVoters: string[]; quorumRatio?: number; deadlineAt?: number } =>
        isRecord(v) && typeof v.topic === 'string' && Array.isArray(v.options) && Array.isArray(v.eligibleVoters),
      execute: async (input) => publicConsensusProposal(consensus.proposeDecision({
        topic: input.topic,
        options: input.options,
        eligibleVoters: input.eligibleVoters,
        quorumRatio: typeof input.quorumRatio === 'number' ? input.quorumRatio : undefined,
        deadlineAt: typeof input.deadlineAt === 'number' ? input.deadlineAt : undefined,
      })),
    });

    registry.register(brandId, {
      name: 'team.consensus_vote',
      kind: 'write',
      scope: 'team:write',
      description: 'Cast a weighted vote on an open team consensus proposal.',
      parameters: {
        type: 'OBJECT',
        properties: {
          proposalId: { type: 'STRING' },
          voterChatId: { type: 'STRING' },
          optionKey: { type: 'STRING' },
          reason: { type: 'STRING' },
        },
        required: ['proposalId', 'voterChatId', 'optionKey'],
      },
      validate: (v): v is { proposalId: string; voterChatId: string; optionKey: string; reason?: string } =>
        isRecord(v) && typeof v.proposalId === 'string' && typeof v.voterChatId === 'string' && typeof v.optionKey === 'string',
      execute: async (input) => {
        const result = consensus.castVote(input);
        // #296: deliver a recorded CEO notice now when a sender is wired; otherwise it stays
        // pending for the autopilot sweep. Vote reasons and brief text never enter this outcome.
        await consensus.flushCeoNotices().catch(() => 0);
        return publicCastVoteResult(result);
      },
    });

    registry.register(brandId, {
      name: 'team.consensus_status',
      kind: 'read',
      customerLane: 'excluded',
      scope: 'team:read',
      description: 'Read a team consensus proposal outcome: status, tally flags, dissent ratio and deadline stage. Vote reasons and brief text are never returned.',
      parameters: {
        type: 'OBJECT',
        properties: { proposalId: { type: 'STRING' } },
        required: ['proposalId'],
      },
      validate: (v): v is { proposalId: string } => isRecord(v) && typeof v.proposalId === 'string',
      execute: async (input) => {
        const proposal = consensus.getProposal(input.proposalId);
        return proposal ? publicConsensusProposal(proposal) : { found: false };
      },
    });

    if (deps.ceoSettings) {
      const ceoSettings = deps.ceoSettings;
      const taskEngine = deps.taskEngine;
      registry.register(brandId, {
        name: 'team.detect_deadlocks',
        kind: 'read',
        // #439: staff follow-up threads and overload data are internal; never in a customer turn.
        customerLane: 'excluded',
        scope: 'team:read',
        description: 'Detect circular waiting and staff overload bottlenecks across follow-up threads and task claims.',
        parameters: { type: 'OBJECT', properties: {} },
        validate: (v): v is Record<string, unknown> => isRecord(v),
        execute: async () => ({
          deadlocks: consensus.detectDeadlocks(
            ceoSettings.listFollowUpThreads(500, 'active'),
            ceoSettings.listRoster(),
            taskEngine ? taskEngine.listTasks({ brandId, status: 'active', limit: 200 }) : []
          ),
        }),
      });
    }
  }
}
