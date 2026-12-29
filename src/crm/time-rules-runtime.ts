import type { ContactActivity } from '../domain/db-retrieval';
import type { ContactDossier, ContactStage } from '../domain/types';
import { describeError, logEvent } from '../observability/safe-log';
import type { SalesDealState } from '../sales/types';
import type { TimeRuleSnapshot } from './time-rules';
import type { TimeRulesStore } from './time-rules-store';
import { runTimeRulesSweep, type TimeRuleEffects } from './time-rules-sweep';

/** #926: off unless the owner turns it on; each rule is also off until the owner enables it. */
export const TIME_RULES_FLAG = 'WA_TIME_RULES';
export const timeRulesEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => env[TIME_RULES_FLAG] === '1';
export const TIME_RULES_INTERVAL_MS = 15 * 60_000;
const PAGE = 500;

export interface TimeRuleSources {
  listContactActivity(afterChatId?: string, limit?: number): ContactActivity[];
  deal(chatId: string): Pick<SalesDealState, 'stage' | 'stageEnteredAt'> | null | undefined;
  lastOrderAt(chatId: string): number | undefined;
}

/** Every one-to-one contact with a message, a page at a time, joined with its deal and last order. */
export function* timeRuleSnapshots(sources: TimeRuleSources): Generator<TimeRuleSnapshot> {
  let after = '';
  for (;;) {
    const page = sources.listContactActivity(after, PAGE);
    for (const activity of page) {
      const deal = sources.deal(activity.chatId);
      const lastOrderAt = sources.lastOrderAt(activity.chatId);
      yield {
        chatId: activity.chatId,
        firstSeenAt: activity.firstSeenAt,
        ...(activity.lastCustomerMessageAt !== undefined ? { lastCustomerMessageAt: activity.lastCustomerMessageAt } : {}),
        ...(deal ? { dealStage: deal.stage, dealStageEnteredAt: deal.stageEnteredAt } : {}),
        ...(lastOrderAt !== undefined ? { lastOrderAt } : {}),
      };
    }
    const last = page.at(-1);
    if (!last || page.length < PAGE) return;
    after = last.chatId;
  }
}

export interface TimeRuleTargets {
  notices?: { raise(input: { key: string; kind: string; severity?: 'info' | 'warning' | 'critical'; title: string; body?: string }): unknown };
  addTagToContact(chatId: string, tagName: string): unknown;
  getDossier(chatId: string): ContactDossier | undefined;
  saveDossier(dossier: ContactDossier): unknown;
}

/** The cockpit-only actions, written where the rest of the app keeps them. */
export function timeRuleEffects(targets: TimeRuleTargets): TimeRuleEffects {
  return {
    notifyOwner: ({ key, title }) => {
      if (!targets.notices) throw new Error('no notice store');
      targets.notices.raise({ key: `time-rule:${key}`, kind: 'time-rule', severity: 'info', title });
    },
    addTag: ({ chatId, tagName }) => { targets.addTagToContact(chatId, tagName); },
    setStage: ({ chatId, stage }: { chatId: string; stage: ContactStage }) => {
      const dossier = targets.getDossier(chatId);
      const now = Date.now();
      targets.saveDossier(dossier
        ? { ...dossier, stage, updatedAt: now }
        : { chatId, name: chatId.split('@')[0] || chatId, stage, facts: [], commitments: [], updatedAt: now });
    },
  };
}

/** Runs the sweep on a timer; returns a stop function. A failing pass is logged and the next one runs. */
export function startTimeRulesSweep(input: { store: TimeRulesStore; brandId: string; sources: TimeRuleSources; targets: TimeRuleTargets; intervalMs?: number }): () => void {
  const effects = timeRuleEffects(input.targets);
  const pass = () => {
    try {
      const summary = runTimeRulesSweep({ store: input.store, brandId: input.brandId, snapshots: timeRuleSnapshots(input.sources), effects });
      if (summary.fired > 0 || summary.failedActions > 0) logEvent('info', 'time_rules_sweep', { ...summary });
    } catch (error) {
      logEvent('warn', 'time_rules_sweep_failed', { error: describeError(error) });
    }
  };
  const timer = setInterval(pass, input.intervalMs ?? TIME_RULES_INTERVAL_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}
