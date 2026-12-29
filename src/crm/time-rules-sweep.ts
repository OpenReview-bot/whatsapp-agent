import type { ContactStage } from '../domain/types';
import { describeError, logEvent } from '../observability/safe-log';
import { evaluateTimeRule, type TimeRuleAction, type TimeRuleSnapshot } from './time-rules';
import type { TimeRulesStore } from './time-rules-store';

/**
 * #926: one pass over the enabled time rules. Conditions read only deal stages, customer messages and
 * orders, and the actions only write owner notices, tags and contact stages, so a rule's actions can
 * never make another rule fire. Every action carries the rule as its origin.
 */
export interface TimeRuleEffects {
  notifyOwner(input: { key: string; chatId: string; title: string; origin: string }): void;
  addTag(input: { chatId: string; tagName: string; origin: string }): void;
  setStage(input: { chatId: string; stage: ContactStage; origin: string }): void;
}

export interface TimeRulesSweepSummary {
  readonly evaluated: number;
  readonly fired: number;
  readonly alreadyFired: number;
  readonly failedActions: number;
}

export const MAX_FIRINGS_PER_SWEEP = 200;

function runAction(effects: TimeRuleEffects, action: TimeRuleAction, input: { key: string; chatId: string; origin: string }): void {
  if (action.type === 'notify_owner') effects.notifyOwner({ key: input.key, chatId: input.chatId, title: action.title, origin: input.origin });
  else if (action.type === 'add_tag') effects.addTag({ chatId: input.chatId, tagName: action.tagName, origin: input.origin });
  else effects.setStage({ chatId: input.chatId, stage: action.stage, origin: input.origin });
}

/** Runs each due firing once: the key is claimed in the ledger first, then the actions run. */
export function runTimeRulesSweep(input: {
  store: TimeRulesStore;
  brandId: string;
  snapshots: Iterable<TimeRuleSnapshot>;
  effects: TimeRuleEffects;
  now?: number;
}): TimeRulesSweepSummary {
  const now = input.now ?? Date.now();
  const rules = input.store.list(input.brandId, { enabledOnly: true });
  let evaluated = 0;
  let fired = 0;
  let alreadyFired = 0;
  let failedActions = 0;
  if (rules.length === 0) return { evaluated, fired, alreadyFired, failedActions };
  for (const snapshot of input.snapshots) {
    for (const rule of rules) {
      if (fired >= MAX_FIRINGS_PER_SWEEP) return { evaluated, fired, alreadyFired, failedActions };
      evaluated += 1;
      const verdict = evaluateTimeRule(rule, snapshot, now);
      if (!verdict.fires) continue;
      if (!input.store.claimRun(input.brandId, { key: verdict.key, ruleId: rule.id, chatId: snapshot.chatId, actions: rule.actions }, now)) {
        alreadyFired += 1;
        continue;
      }
      fired += 1;
      const failed: string[] = [];
      for (const action of rule.actions) {
        try {
          runAction(input.effects, action, { key: verdict.key, chatId: snapshot.chatId, origin: `time_rule:${rule.id}` });
        } catch (error) {
          failed.push(action.type);
          logEvent('warn', 'time_rule_action_failed', { ruleId: rule.id, action: action.type, error: describeError(error) });
        }
      }
      failedActions += failed.length;
      input.store.finishRun(verdict.key, failed.length === 0 ? 'done' : failed.length === rule.actions.length ? 'failed' : 'partial', failed);
    }
  }
  return { evaluated, fired, alreadyFired, failedActions };
}
