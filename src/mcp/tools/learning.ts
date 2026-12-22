import {
  type McpToolDefinition,
  optionalBoolean,
  optionalNumber,
  optionalString,
  requireService,
  requiredString,
  resolveBrandId,
} from '../tool-registry';
import { parsedRulePreview, rulesFromEnforcedRules, ruleTextValuesIssue, ruleTextContinuousIssue } from '../../domain/conditional-rules';
import { FlywheelApplyError } from '../../flywheel/apply';
import { aggregateGaps } from '../../flywheel/gaps';
import { reconstructGroundingTrace } from '../../flywheel/traces';
import { resolveFlywheelSettings } from '../../flywheel/types';

export const learningTools: McpToolDefinition[] = [
  {
    name: 'whatsapp_get_flywheel_gaps',
    description: 'Get the live flywheel Evolution gaps (#458): judged-turn failure classes, knowledge near-misses and empty retrievals, proposal queue states, applied lessons with regression/review flags, and judge budget settings. Read-only; proposals apply only through the owner-gated apply tool.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {} },
    handler: async (_args, ctx) => {
      const store = requireService(ctx.flywheelStore, 'Flywheel store');
      const brandId = ctx.flywheelBrandId ?? 'default';
      const observations = store.listRetrievalObservations({ brandId });
      const verdicts = store.listVerdicts({ brandId, limit: 1000 });
      const dayStart = new Date();
      dayStart.setHours(0, 0, 0, 0);
      const lessons = store.listLessons({ brandId });
      const now = Date.now();
      const routerStats = store.routerStats({ brandId });
      const routerRecorded = routerStats.matched + routerStats.noMatch + routerStats.failed > 0;
      const handoffStats = store.handoffStats({ brandId });
      return {
        settings: resolveFlywheelSettings(ctx.moderatorAgent.getPersona()),
        gaps: aggregateGaps({
          retrievalObservations: observations,
          verdicts,
          sources: [
            { name: 'retrieval', complete: observations.length > 0, reason: observations.length > 0 ? undefined : 'no retrieval observations recorded yet' },
            { name: 'router', complete: routerRecorded, reason: routerRecorded ? undefined : 'no route decisions recorded yet' },
          ],
          routerStats,
          routeQuality: store.routeQuality({ brandId }),
          handoffStats: { handoffs: handoffStats.handoffs, turns: verdicts.length + handoffStats.handoffs },
          costStats: {
            modelCalls: store.judgeModelCallsSince(brandId, dayStart.getTime()),
            judgedTurns: verdicts.length,
          },
          lessonStats: lessons.map((lesson) => ({
            lessonId: lesson.id,
            failureClass: lesson.failureClass,
            state: lesson.state,
            regressionSuspected: lesson.regressionSuspectedAt !== undefined,
            reviewDue: lesson.state === 'active' && now > lesson.reviewBy,
          })),
        }),
        proposals: store.listProposals({ brandId }),
        lessons,
        verdictCount: verdicts.length,
        applyEnabled: ctx.flywheelApply !== undefined,
      };
    },
  },
  {
    name: 'whatsapp_get_flywheel_routes',
    description: 'Get flywheel route accounting (#458 slice 3): per-route (tier + model) judged failure rates, turn latency, router coverage stats, handoff outcomes by reason, and stage-transition counts. Read-only metadata; never customer text.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {} },
    handler: async (_args, ctx) => {
      const store = requireService(ctx.flywheelStore, 'Flywheel store');
      const brandId = ctx.flywheelBrandId ?? 'default';
      return {
        routeQuality: store.routeQuality({ brandId }),
        routerStats: store.routerStats({ brandId }),
        handoffStats: store.handoffStats({ brandId }),
        recentHandoffs: store.listTurnEvents({ brandId, kind: 'handoff_started', limit: 20 }),
        stageStats: store.stageStats({ brandId }),
      };
    },
  },
  {
    name: 'whatsapp_get_grounding_trace',
    description: 'Get the historical grounding trace for a past reply (#458 slice 3): consult state, knowledge sources, durable-fact references (hashes only), lessons active at reply time, route, and stage — reconstructed as of the reply time with missing sources declared. Accepts the reply message id or the inbound message id. Read-only; never returns message text.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        turnId: { type: 'string', description: 'Reply message id or inbound message id of the turn' },
      },
      required: ['turnId'],
    },
    handler: async (args, ctx) => {
      const store = requireService(ctx.flywheelStore, 'Flywheel store');
      const brandId = ctx.flywheelBrandId ?? 'default';
      const turnId = requiredString(args.turnId, 'turnId').trim();
      const recorded = store.getGroundingTrace({ brandId, turnId });
      if (recorded) {
        return {
          success: true,
          trace: reconstructGroundingTrace(store, {
            brandId, chatId: recorded.chatId, inboundMessageId: recorded.inboundMessageId,
            ...(recorded.replyMessageId ? { replyMessageId: recorded.replyMessageId } : {}),
            replyTimestamp: recorded.recordedAt,
          }),
        };
      }
      const route = store.getRouteRecord({ brandId, inboundMessageId: turnId });
      if (!route) return { success: false, outcome: 'not_found', detail: 'No grounding trace or route record for this turn' };
      return {
        success: true,
        trace: reconstructGroundingTrace(store, {
          brandId, chatId: route.chatId, inboundMessageId: route.inboundMessageId, replyTimestamp: route.decidedAt,
        }),
      };
    },
  },
  {
    name: 'whatsapp_apply_flywheel_proposal',
    description: 'Apply a flywheel improvement proposal as the owner (#458 slice 2): publishes a new prompt version, adds a workbook rule, ingests a knowledge entry, or activates a router tier preference after the evaluation-fixture gate. Fails closed on gate regression unless overrideGate with a reason; conflicts need acknowledgeConflicts. This is the owner approval action — proposals never apply themselves.',
    readOnly: false,
    annotations: { readOnlyHint: false, destructiveHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        proposalId: { type: 'string', description: 'Flywheel proposal id from whatsapp_get_flywheel_gaps' },
        editedBullet: { type: 'string', description: 'Optional owner-edited lesson bullet (max 280 chars, no PII)' },
        reviewByDays: { type: 'number', description: 'Days until the lesson review date (default 30)' },
        overrideGate: { type: 'boolean', description: 'Override a blocking evaluation gate (requires overrideReason)' },
        overrideReason: { type: 'string', description: 'Why the gate verdict is being overridden (min 10 chars, audit-logged)' },
        acknowledgeConflicts: { type: 'boolean', description: 'Acknowledge contradicting/same-class active lessons; same-class lessons are superseded' },
      },
      required: ['proposalId'],
    },
    handler: async (args, ctx) => {
      const apply = requireService(ctx.flywheelApply, 'Flywheel apply service');
      const proposalId = requiredString(args.proposalId, 'proposalId').trim();
      try {
        const outcome = await apply.applyProposal(proposalId, {
          actor: 'owner',
          ...(optionalString(args.editedBullet, 'editedBullet') ? { editedBullet: optionalString(args.editedBullet, 'editedBullet') } : {}),
          ...(optionalNumber(args.reviewByDays, 'reviewByDays') !== undefined ? { reviewByDays: optionalNumber(args.reviewByDays, 'reviewByDays') } : {}),
          ...(optionalBoolean(args.overrideGate, 'overrideGate') ? { overrideGate: true } : {}),
          ...(optionalString(args.overrideReason, 'overrideReason') ? { overrideReason: optionalString(args.overrideReason, 'overrideReason') } : {}),
          ...(optionalBoolean(args.acknowledgeConflicts, 'acknowledgeConflicts') ? { acknowledgeConflicts: true } : {}),
        });
        if (outcome.kind === 'gate_blocked') return { success: false, outcome: 'gate_blocked', gate: outcome.gate, proposal: outcome.proposal };
        if (outcome.kind === 'manual') return { success: true, outcome: 'manual', detail: outcome.detail, proposal: outcome.proposal };
        return { success: true, outcome: 'applied', lesson: outcome.lesson, proposal: outcome.proposal, conflicts: outcome.conflicts };
      } catch (error) {
        if (error instanceof FlywheelApplyError) {
          return { success: false, outcome: error.code, detail: error.message, ...(error.conflicts ? { conflicts: error.conflicts } : {}) };
        }
        throw error;
      }
    },
  },
  {
    name: 'whatsapp_revert_flywheel_lesson',
    description: 'Revert an applied flywheel lesson (#458 slice 2): prompt pointer moves back (or a minus-section version publishes), the workbook rule is removed, the knowledge source is retired, or the router tier preference is deactivated. Audit-logged.',
    readOnly: false,
    annotations: { readOnlyHint: false, destructiveHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        lessonId: { type: 'string', description: 'Applied lesson id from whatsapp_get_flywheel_gaps' },
        reason: { type: 'string', description: 'Optional revert reason (audit-logged)' },
      },
      required: ['lessonId'],
    },
    handler: async (args, ctx) => {
      const apply = requireService(ctx.flywheelApply, 'Flywheel apply service');
      const lessonId = requiredString(args.lessonId, 'lessonId').trim();
      try {
        const lesson = await apply.revertLesson(lessonId, {
          actor: 'owner',
          ...(optionalString(args.reason, 'reason') ? { reason: optionalString(args.reason, 'reason') } : {}),
        });
        return { success: true, lesson };
      } catch (error) {
        if (error instanceof FlywheelApplyError) return { success: false, outcome: error.code, detail: error.message };
        throw error;
      }
    },
  },
  {
    name: 'whatsapp_get_learning_state',
    description: 'Get continuous learning workbook rules, notebook, compaction status, and recent reflection runs.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {} },
    handler: async (_args, ctx) => {
      const manager = requireService(ctx.dualMemoryManager ?? ctx.moderatorAgent.getDualMemoryManager(), 'Dual memory manager');
      return {
        workbook: manager.getWorkbook(),
        // #321: the typed view of the same rules: conditions, templates and approved values.
        parsedRules: rulesFromEnforcedRules(manager.getWorkbook().enforcedRules),
        notebook: manager.getNotebook(),
        needsCompaction: manager.needsCompaction(),
        recentReflections: ctx.memoryStore.getReflectionRuns(undefined, 10),
      };
    },
  },
  {
    name: 'whatsapp_add_learning_rule',
    description: 'Add a permanent enforced rule to the AI learning workbook. A rule may carry markers: [when: keyword, intent=name] for when it applies, [continuous: 3] to stay active for 3 turns of a chat once matched, [values: 500 EGP, 10%] for owner-approved amounts/percents the claim gate accepts, [allows: free, refund] for promises (free, guarantee, refund, same_day) the claim gate accepts, and [template] for approved wording.',
    readOnly: false,
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        rule: { type: 'string', description: 'Enforced rule text to add to workbook' },
      },
      required: ['rule'],
    },
    handler: async (args, ctx) => {
      const manager = requireService(ctx.dualMemoryManager ?? ctx.moderatorAgent.getDualMemoryManager(), 'Dual memory manager');
      const rule = requiredString(args.rule, 'rule').trim();
      if (!rule) throw new Error('rule must be a non-empty string');
      const valuesIssue = ruleTextValuesIssue(rule);
      if (valuesIssue) throw new Error(valuesIssue);
      const continuousIssue = ruleTextContinuousIssue(rule);
      if (continuousIssue) throw new Error(continuousIssue);
      manager.addEnforcedRule(rule);
      return { success: true, workbook: manager.getWorkbook(), parsed: parsedRulePreview(rule) };
    },
  },
  {
    name: 'whatsapp_trigger_reflection',
    description: 'Trigger offline learning reflection on a specific chatId or sweep all cold threads.',
    readOnly: false,
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        chatId: { type: 'string', description: 'Optional chat JID to reflect on; if omitted, sweeps cold threads' },
      },
    },
    handler: async (args, ctx) => {
      const worker = requireService(ctx.reflectionWorker, 'Reflection worker');
      const chatId = optionalString(args.chatId, 'chatId')?.trim();
      if (chatId) {
        const result = await worker.reflectOnThread(chatId, 'manual_api');
        return { success: true, result };
      }
      const sweep = await worker.sweepColdThreads();
      return { success: true, sweep };
    },
  },
  {
    name: 'whatsapp_compact_learning',
    description: 'Propose a merged set of the continuous learning workbook rules. Nothing changes until the owner approves it through POST /api/learning/compaction/:id/approve.',
    readOnly: false,
    annotations: { readOnlyHint: false },
    inputSchema: { type: 'object', properties: {} },
    handler: async (_args, ctx) => {
      const engine = requireService(ctx.reflectionEngine, 'Reflection engine');
      const proposal = await engine.performCompaction();
      return { success: true, proposal: proposal ?? null };
    },
  },
  {
    name: 'whatsapp_get_rsi_status',
    description: 'Get Recursive Self-Improvement (RSI) generations, recent transitions, and JEPA OPF diagnostics.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        brandId: { type: 'string', description: 'Brand ID (default: default)' },
      },
    },
    handler: async (args, ctx) => {
      const brandId = resolveBrandId(args.brandId);
      const ledger = requireService(ctx.rsiLedger, 'RSI ledger');
      const jepa = requireService(ctx.jepaWorldModel, 'JEPA world model');
      const recentTransitions = ledger.getRecentTransitions(brandId, 100);
      return {
        brandId,
        latestGeneration: ledger.getLatestPromotedGeneration(brandId),
        recentGenerations: ledger.getRecentGenerations(brandId, 10),
        recentTransitions: recentTransitions.slice(0, 20),
        opfDiagnostics: jepa.computeOpfDiagnostics(recentTransitions),
      };
    },
  },
  {
    name: 'whatsapp_rollback_rsi_generation',
    description: 'Roll back an RSI generation by generationId.',
    readOnly: false,
    annotations: { readOnlyHint: false, destructiveHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        brandId: { type: 'string', description: 'Brand ID (default: default)' },
        generationId: { type: 'number', description: 'Generation integer ID (>= 1)' },
      },
      required: ['generationId'],
    },
    handler: async (args, ctx) => {
      const orchestrator = requireService(ctx.rsiOrchestrator, 'RSI orchestrator');
      const brandId = resolveBrandId(args.brandId);
      const generationId = optionalNumber(args.generationId, 'generationId');
      if (generationId === undefined || !Number.isSafeInteger(generationId) || generationId < 1) {
        throw new Error('generationId must be a positive integer');
      }
      const outcome = orchestrator.rollbackGeneration(brandId, generationId);
      return { success: outcome.rolledBack, ...outcome };
    },
  },
  {
    name: 'whatsapp_search_learning_harness',
    description: 'Search or list entries in the dual-memory learning harness store.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Optional search query' },
        chatId: { type: 'string', description: 'Optional chat JID filter' },
      },
    },
    handler: async (args, ctx) => {
      const manager = requireService(ctx.dualMemoryManager ?? ctx.moderatorAgent.getDualMemoryManager(), 'Dual memory manager');
      const query = optionalString(args.query, 'query')?.trim() || '';
      const chatId = optionalString(args.chatId, 'chatId')?.trim();
      const store = manager.getHarnessStore();
      const entries = query
        ? store.rankEntries(query, { chatId, limit: 25 })
        : store.listEntries({ chatId });
      return { entries };
    },
  },
];
