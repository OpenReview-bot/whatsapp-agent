import {
  type McpToolDefinition,
  optionalNumber,
  optionalString,
  requireService,
  requiredString,
  resolveBrandId,
} from '../tool-registry';
import { parsedRulePreview, rulesFromEnforcedRules, ruleTextContinuousIssue, ruleTextValuesIssue } from '../../domain/conditional-rules';

export const learningTools: McpToolDefinition[] = [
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
