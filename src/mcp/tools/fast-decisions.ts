import { isJevConfigured } from '../../ai/model-router';
import { applyFastDecisionStateChange } from '../../ai/fast-decision/runner';
import {
  type McpToolDefinition,
  optionalBoolean,
  optionalString,
  requiredString,
} from '../tool-registry';

/** #456: operator surface for the Jev fast-decision observe→decide lifecycle. */
export const fastDecisionTools: McpToolDefinition[] = [
  {
    name: 'whatsapp_get_fast_decision_tasks',
    description: 'Get Jev fast-decision tasks (model_route, sentiment_handoff, manipulation_signal) with lifecycle state (off/observing/deciding), 7/30-day and replay concordance, coverage traces, latency, cost, circuit-breaker state, promotion blockers and checklist.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {} },
    handler: async (_args, ctx) => ({
      tasks: ctx.moderatorAgent.getFastDecisionRunner().operatorCards(),
    }),
  },
  {
    name: 'whatsapp_set_fast_decision_state',
    description: 'Promote or demote a Jev fast-decision task (state: off|observing|deciding). Promotion to deciding requires confirm=true; unmet promotion-checklist evidence must be explicitly acknowledged with acknowledgeBlockers=true; observe-only tasks refuse deciding. The task starts observing and only this explicit owner action promotes it.',
    readOnly: false,
    annotations: { readOnlyHint: false, idempotentHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: 'model_route | sentiment_handoff | manipulation_signal' },
        state: { type: 'string', description: 'off | observing | deciding' },
        confirm: { type: 'boolean', description: 'Explicit confirmation of the lifecycle change (required true)' },
        acknowledgeBlockers: { type: 'boolean', description: 'Acknowledge unmet promotion-checklist blockers (required when blockers exist)' },
        reason: { type: 'string', description: 'Optional owner note recorded with the change (max 500 chars)' },
      },
      required: ['taskId', 'state', 'confirm'],
    },
    handler: async (args, ctx) => {
      const taskId = requiredString(args.taskId, 'taskId').trim();
      const state = requiredString(args.state, 'state').trim();
      const confirm = optionalBoolean(args.confirm, 'confirm');
      const acknowledgeBlockers = optionalBoolean(args.acknowledgeBlockers, 'acknowledgeBlockers');
      const reason = optionalString(args.reason, 'reason')?.trim();
      if (reason !== undefined && reason.length > 500) throw new Error('reason must be at most 500 characters');
      const runner = ctx.moderatorAgent.getFastDecisionRunner();
      const result = applyFastDecisionStateChange(
        ctx.memoryStore.getFastDecisionStore(),
        taskId,
        { state, confirm, acknowledgeBlockers, reason },
        {
          jevConfigured: isJevConfigured(),
          breakerState: (id) => runner.breakerSnapshot(id),
          resolveState: (task) => runner.resolution(task.id),
        },
      );
      if (!result.ok) {
        throw new Error(`Fast-decision state change refused (${result.code})${result.blockers.length ? `: ${result.blockers.join(', ')}` : ''}`);
      }
      return { success: true, task: result.card };
    },
  },
];
