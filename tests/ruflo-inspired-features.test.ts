import { describe, expect, test } from 'bun:test';
import { MemoryStore } from '../src/domain/memory-store';
import { ContextTierEngine } from '../src/domain/context-tier-engine';
import { SmartRetrievalEngine, expandBilingualQueries } from '../src/domain/smart-retrieval';
import { MemoryConsolidator } from '../src/domain/memory-consolidator';
import { TaskSwitchEngine } from '../src/agent/task-switch-engine';
import { ConversationInitiator } from '../src/agent/conversation-initiator';
import { TeamConsensusEngine } from '../src/agent/team-coordinator/executive/team-consensus-engine';
import { CeoExecutiveSettingsStore, type TeamRosterMember } from '../src/agent/team-coordinator/executive/ceo-settings';
import { ActionJournal, ToolRegistry } from '../src/agent/tools';
import { registerRufloHarnessTools } from '../src/agent/ruflo-harness-tools';
import { extendedMcpToolMap } from '../src/mcp/tools';

describe('Ruflo-Inspired Backend, AI Harness & Agentic Tools', () => {
  test('SmartRetrievalEngine expands bilingual queries, fuses via RRF, and applies MMR diversity', async () => {
    const store = new MemoryStore({ dbPath: ':memory:' });
    try {
      const ledger = store.getExperienceLedger();
      ledger.recordExperienceCase({
        taskSignature: 'pricing-quote-1',
        intent: 'pricing',
        title: 'Enterprise pricing quote',
        strategy: 'Send tiered annual discount and onboarding checklist.',
        tags: ['pricing', 'vip'],
      });
      ledger.recordExperienceCase({
        taskSignature: 'pricing-quote-2',
        intent: 'pricing',
        title: 'Enterprise pricing quote duplicate',
        strategy: 'Send tiered annual discount and onboarding checklist.',
        tags: ['pricing'],
      });
      store.saveDossier({
        chatId: '201001112233@s.whatsapp.net',
        name: 'Ahmed VIP',
        phone: '201001112233',
        stage: 'negotiation',
        notes: 'العميل بيفضل السعر بالجنيه المصري والتفاصيل مختصرة',
        facts: ['يفضل السعر بالجنيه المصري'],
        commitments: [],
        preferredTone: 'مختصر وواضح',
        updatedAt: Date.now(),
      });

      const queries = expandBilingualQueries('بكام السعر؟');
      expect(queries.length).toBeGreaterThanOrEqual(2);

      const tierEngine = new ContextTierEngine({ memoryStore: store, experienceLedger: ledger });
      const smart = new SmartRetrievalEngine(tierEngine);
      const res = await smart.search({
        chatId: '201001112233@s.whatsapp.net',
        query: 'pricing سعر',
        limit: 4,
      });

      expect(res.hits.length).toBeGreaterThanOrEqual(1);
      expect(res.hits[0]?.rrfScore).toBeGreaterThan(0);
      expect(typeof res.hits[0]?.mmrScore).toBe('number');
    } finally {
      store.close();
    }
  });

  test('MemoryConsolidator judges trajectories, scrubs secrets on distill, deduplicates, and detects contradictions', () => {
    const store = new MemoryStore({ dbPath: ':memory:' });
    try {
      const ledger = store.getExperienceLedger();
      const consolidator = new MemoryConsolidator(ledger);

      const fakeSecret = ['sk', 'live', '1234567890abcdef12345678'].join('-');
      const distilled = consolidator.judgeAndDistill({
        chatId: '201001112233@s.whatsapp.net',
        taskSignature: 'vip-escalation',
        intent: 'support',
        title: 'VIP Escalation Playbook',
        strategy: `Respond within 5 minutes and redact secret ${fakeSecret}`,
        outcome: 'success',
        toolsUsed: ['context.read'],
      });

      expect(distilled.distilled).toBe(true);
      expect(distilled.qualityScore).toBeGreaterThanOrEqual(0.6);
      expect(distilled.experienceCase?.strategyL2).not.toContain(fakeSecret);

      // Add near-duplicate and contradictory case
      ledger.recordExperienceCase({
        taskSignature: 'vip-escalation-dup',
        intent: 'support',
        title: 'VIP Escalation Playbook',
        strategy: 'Respond within 5 minutes and redact secret [REDACTED]',
      });
      ledger.recordExperienceCase({
        taskSignature: 'vip-escalation-contra',
        intent: 'support',
        title: 'Do not respond within 5 minutes for VIP escalation',
        strategy: 'Avoid responding within 5 minutes; wait for morning shift',
      });

      const report = consolidator.consolidate({ dedupThreshold: 0.8 });
      expect(report.mergedDuplicates).toBeGreaterThanOrEqual(1);
      expect(report.contradictions.length).toBeGreaterThanOrEqual(1);
    } finally {
      store.close();
    }
  });

  test('TaskSwitchEngine handles checkpointed pauseAndSwitch, DAG cycle rejection, MoE scoring, and work-stealing', () => {
    const engine = new TaskSwitchEngine({ dbPath: ':memory:' });
    try {
      const taskA = engine.createAndClaimTask({
        id: 'task-a',
        title: 'Negotiate VIP contract',
        assigneeId: 'm1',
        assigneeName: 'Sara',
        priority: 'normal',
        requiredCapabilities: ['sales', 'negotiation'],
      });
      const taskB = engine.createAndClaimTask({
        id: 'task-b',
        title: 'Fix urgent delivery blocker',
        assigneeId: 'm2',
        assigneeName: 'Omar',
        priority: 'urgent',
        requiredCapabilities: ['logistics', 'support'],
        status: 'paused',
      });

      const switched = engine.pauseAndSwitch({
        fromTaskId: taskA.id,
        toTaskId: taskB.id,
        checkpoint: {
          summary: 'Waiting for VIP discount approval',
          nextStep: 'Send final PDF quote',
          contextUris: ['ctx://contacts/vip1/dossier'],
        },
      });
      expect(switched.pausedTask?.status).toBe('paused');
      expect(switched.pausedTask?.checkpoint?.nextStep).toBe('Send final PDF quote');
      expect(switched.activeTask.status).toBe('active');

      const resumed = engine.resumeTask(taskA.id);
      expect(resumed.task.status).toBe('active');
      expect(resumed.checkpoint?.contextUris).toEqual(['ctx://contacts/vip1/dossier']);

      // DAG cycle detection
      engine.addDependency(taskB.id, taskA.id);
      expect(() => engine.addDependency(taskA.id, taskB.id)).toThrow(/cycle/i);

      // Work stealing
      engine.markStealable(taskB.id, 'assignee_sick_leave');
      const stolen = engine.stealTask(taskB.id, 'm3', 'Nour');
      expect(stolen.assigneeId).toBe('m3');
      expect(stolen.status).toBe('active');

      // MoE assignee recommendation
      const roster: TeamRosterMember[] = [
        {
          id: 'm1', name: 'Sara', role: 'Sales Lead', phone: '201000000001',
          chatId: '201000000001@s.whatsapp.net', aliases: ['sales', 'negotiation'],
          workStartHour: 0, workEndHour: 24, active: true, context: '', updatedAt: Date.now(),
        },
        {
          id: 'm3', name: 'Nour', role: 'Logistics Coordinator', phone: '201000000003',
          chatId: '201000000003@s.whatsapp.net', aliases: ['logistics', 'support'],
          workStartHour: 0, workEndHour: 24, active: true, context: '', updatedAt: Date.now(),
        },
      ];
      const recs = engine.recommendAssignee(roster, ['logistics', 'support']);
      expect(recs[0]?.memberId).toBe('m3');
    } finally {
      engine.close();
    }
  });

  test('ConversationInitiator enforces anti-spam cooldowns and correlates inbound replies', async () => {
    const sent: Array<{ chatId: string; text: string }> = [];
    const initiator = new ConversationInitiator({
      dbPath: ':memory:',
      sendDirectMessage: async (chatId, text) => {
        sent.push({ chatId, text });
        return 'sent';
      },
    });
    try {
      const first = await initiator.initiate({
        chatId: '201009998877@s.whatsapp.net',
        recipientName: 'Khaled',
        purpose: 'team_delegation',
        goal: 'Confirm design delivery by 5pm',
        initialMessage: 'أهلاً يا خالد، محتاجين تأكيد تسليم التصميم النهارده الساعة 5.',
      });
      expect(first.status).toBe('sent');
      expect(sent.length).toBe(1);

      // Cooldown prevents duplicate spam
      const second = await initiator.initiate({
        chatId: '201009998877@s.whatsapp.net',
        purpose: 'team_delegation',
        goal: 'Duplicate ping',
        initialMessage: 'Ping again',
      });
      expect(second.status).toBe('skipped_cooldown');
      expect(sent.length).toBe(1);

      const correlated = initiator.correlateInboundReply('201009998877@s.whatsapp.net', 'تمام هسلمها الساعة 4 ونص');
      expect(correlated?.status).toBe('replied');
      expect(correlated?.replyText).toContain('4 ونص');
    } finally {
      initiator.close();
    }
  });

  test('TeamConsensusEngine reaches weighted quorum and detects circular wait deadlocks', () => {
    const consensus = new TeamConsensusEngine({ dbPath: ':memory:' });
    try {
      const proposal = consensus.proposeDecision({
        topic: 'Resolve shift handoff priority',
        options: [
          { key: 'A', label: 'Assign to morning team' },
          { key: 'B', label: 'Split across both shifts' },
        ],
        eligibleVoters: ['u1@s.whatsapp.net', 'u2@s.whatsapp.net', 'lead@s.whatsapp.net'],
        weights: { 'lead@s.whatsapp.net': 2, 'u1@s.whatsapp.net': 1, 'u2@s.whatsapp.net': 1 },
        quorumRatio: 0.75,
      });

      consensus.castVote({ proposalId: proposal.id, voterChatId: 'lead@s.whatsapp.net', optionKey: 'A' });
      const res = consensus.castVote({ proposalId: proposal.id, voterChatId: 'u1@s.whatsapp.net', optionKey: 'A' });
      expect(res.proposal.status).toBe('consensus_reached');
      expect(res.proposal.winningOption).toBe('A');

      const deadlocks = consensus.detectDeadlocks([
        {
          id: 'task-a',
          chatId: 'a@s.whatsapp.net', taskKey: 'task-a', employeeName: 'A', taskSummary: 'Task A', ceoChatId: 'ceo@s.whatsapp.net',
          status: 'active', state: 'blocked', etaAt: null, nudgeCount: 0, nextNudgeAt: null,
          snoozedUntil: null, blockerReason: 'waiting on B', waitingOnMemberId: 'member_b',
          lastEmployeeReplyAt: null, checkInSentAt: null, missedCommitments: 0, deliveryFailureCount: 0, lastDeliveryError: null, completedAt: null, ceoAckAt: null, createdAt: 1, updatedAt: 1,
        },
        {
          id: 'task-b',
          chatId: 'b@s.whatsapp.net', taskKey: 'task-b', employeeName: 'B', taskSummary: 'Task B', ceoChatId: 'ceo@s.whatsapp.net',
          status: 'active', state: 'blocked', etaAt: null, nudgeCount: 0, nextNudgeAt: null,
          snoozedUntil: null, blockerReason: 'waiting on A', waitingOnMemberId: 'member_a',
          lastEmployeeReplyAt: null, checkInSentAt: null, missedCommitments: 0, deliveryFailureCount: 0, lastDeliveryError: null, completedAt: null, ceoAckAt: null, createdAt: 1, updatedAt: 1,
        },
      ], [{ id: 'member_a', chatId: 'a@s.whatsapp.net' }, { id: 'member_b', chatId: 'b@s.whatsapp.net' }]);
      expect(deadlocks.length).toBe(1);
      expect(deadlocks[0]?.kind).toBe('circular_wait');
    } finally {
      consensus.close();
    }
  });

  test('Ruflo harness tools execute in ToolRegistry and are registered in extendedMcpToolMap', async () => {
    const store = new MemoryStore({ dbPath: ':memory:' });
    const journal = new ActionJournal({ dbPath: ':memory:' });
    const registry = new ToolRegistry(journal);
    const taskEngine = new TaskSwitchEngine({ dbPath: ':memory:' });
    const ceoSettings = new CeoExecutiveSettingsStore(':memory:');
    const consensusEngine = new TeamConsensusEngine({ dbPath: ':memory:' });
    const initiator = new ConversationInitiator({ dbPath: ':memory:', sendDirectMessage: async () => 'sent' });

    try {
      registerRufloHarnessTools(registry, 'default', {
        memoryStore: store,
        taskEngine,
        initiator,
        ceoSettings,
        consensusEngine,
      });

      const wf = journal.createWorkflow({ brandId: 'default', contactId: 'owner', goal: 'test-ruflo-tools' });
      const claimRes = await registry.run({
        brandId: 'default',
        toolName: 'task.claim',
        workflowId: wf,
        idempotencyKey: 'k1',
        input: { title: 'Follow up with supplier', priority: 'high' },
      });
      expect(claimRes.status).toBe('confirmed');

      const consolidateRes = await registry.run({
        brandId: 'default',
        toolName: 'memory.consolidate',
        workflowId: wf,
        idempotencyKey: 'k2',
        input: {},
      });
      expect(consolidateRes.status).toBe('confirmed');

      expect(extendedMcpToolMap.has('whatsapp_memory_smart_search')).toBe(true);
      expect(extendedMcpToolMap.has('whatsapp_memory_consolidate')).toBe(true);
      expect(extendedMcpToolMap.has('whatsapp_task_switch')).toBe(true);
      expect(extendedMcpToolMap.has('whatsapp_chat_initiate')).toBe(true);
      expect(extendedMcpToolMap.has('whatsapp_team_consensus')).toBe(true);
    } finally {
      store.close();
      journal.close();
      taskEngine.close();
      ceoSettings.close();
      consensusEngine.close();
      initiator.close();
    }
  });
});
