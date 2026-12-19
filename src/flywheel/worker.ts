import { createHash } from 'node:crypto';
import type { CustomerContextStore } from '../agent/customer-context';
import type { MemoryStore } from '../domain/memory-store';
import { describeError, hashChatId, logEvent } from '../observability/safe-log';
import { distillProposals, type DistillableVerdict } from './distiller';
import type { FlywheelStore } from './flywheel-store';
import { judgeTurn } from './judge';
import type {
  FlywheelJudgeModel,
  FlywheelSettings,
  FlywheelVerdict,
  JudgeTurn,
} from './types';

export interface FlywheelRunSummary {
  sampledTurns: number;
  judged: number;
  skippedDeduped: number;
  modelCalls: number;
  failures: number;
  proposalsCreated: number;
  budgetExhausted: boolean;
}

export interface FlywheelCatalogEmission {
  event:
    | 'flywheel.verdict_recorded' | 'flywheel.proposal_created' | 'flywheel.proposal_reviewed'
    | 'flywheel.proposal_applied' | 'flywheel.lesson_reverted' | 'flywheel.lesson_regression_flagged';
  data: Record<string, unknown>;
}

export interface FlywheelWorkerOptions {
  store: FlywheelStore;
  brandId: string;
  settings: () => FlywheelSettings;
  model?: FlywheelJudgeModel;
  emitCatalog?: (emission: FlywheelCatalogEmission) => void;
  now?: () => number;
  /**
   * #458 slice 2: post-apply lesson watch, run after each judging sweep so
   * fresh verdicts feed the regression check. Isolated: a watch failure
   * never breaks judging.
   */
  evaluateLessons?: () => void;
}

/** Deterministic per-turn sampling: the same turn always lands on the same side of the rate. */
export function flywheelSampled(turnId: string, samplingRate: number): boolean {
  if (samplingRate >= 1) return true;
  if (samplingRate <= 0) return false;
  const bucket = createHash('sha256').update(turnId).digest().readUInt32BE(0) % 10000;
  return bucket < samplingRate * 10000;
}

/** Latest completed turn per contact: re-runs judge fresh turns, not the same thread twice. */
export function latestTurnPerContact(turns: JudgeTurn[]): JudgeTurn[] {
  const byContact = new Map<string, JudgeTurn>();
  for (const turn of turns) {
    const key = turn.contactId ?? turn.chatId;
    const existing = byContact.get(key);
    if (!existing || turn.timestamp > existing.timestamp) byContact.set(key, turn);
  }
  return [...byContact.values()].toSorted((a, b) => b.timestamp - a.timestamp);
}

/**
 * Offline judge worker. Runs after turns complete (hooked to the
 * reflection sweep), so a judge failure can never affect a live reply:
 * every model call is isolated, counted against the budget caps, and
 * deduped by (turnId, dimension) before any model spend.
 */
export class FlywheelWorker {
  private store: FlywheelStore;
  private brandId: string;
  private settingsProvider: () => FlywheelSettings;
  private model?: FlywheelJudgeModel;
  private emitCatalog?: (emission: FlywheelCatalogEmission) => void;
  private now: () => number;
  private evaluateLessons?: () => void;

  constructor(options: FlywheelWorkerOptions) {
    this.store = options.store;
    this.brandId = options.brandId;
    this.settingsProvider = options.settings;
    this.model = options.model;
    this.emitCatalog = options.emitCatalog;
    this.now = options.now ?? (() => Date.now());
    this.evaluateLessons = options.evaluateLessons;
  }

  async runOnce(turns: JudgeTurn[]): Promise<FlywheelRunSummary> {
    const startedAt = this.now();
    const summary: FlywheelRunSummary = {
      sampledTurns: 0, judged: 0, skippedDeduped: 0, modelCalls: 0,
      failures: 0, proposalsCreated: 0, budgetExhausted: false,
    };
    const settings = this.settingsProvider();
    if (!settings.enabled) return summary;

    const dayStart = new Date(startedAt);
    dayStart.setHours(0, 0, 0, 0);
    const spentToday = this.store.judgeModelCallsSince(this.brandId, dayStart.getTime());
    let remainingBudget = Math.min(
      settings.maxJudgeCallsPerRun,
      Math.max(0, settings.maxJudgeCallsPerDay - spentToday),
    );

    const candidates = latestTurnPerContact(turns).filter((turn) => flywheelSampled(turn.turnId, settings.samplingRate));
    summary.sampledTurns = candidates.length;
    const freshVerdicts: DistillableVerdict[] = [];

    for (const turn of candidates) {
      for (const dimension of settings.dimensions) {
        if (this.store.getVerdict(this.brandId, turn.turnId, dimension)) {
          summary.skippedDeduped += 1;
          continue;
        }
        try {
          const outcome = await judgeTurn(turn, dimension, remainingBudget > 0 ? this.model : undefined);
          if (outcome.modelCalls > 0) {
            remainingBudget -= outcome.modelCalls;
            summary.modelCalls += outcome.modelCalls;
          }
          if (remainingBudget <= 0 && this.model) summary.budgetExhausted = true;
          const recorded = this.store.recordVerdict({
            brandId: this.brandId,
            turnId: turn.turnId,
            chatId: turn.chatId,
            dimension,
            verdict: outcome.verdict,
            labels: outcome.labels,
            evidenceExcerpt: outcome.evidenceExcerpt,
            ...(outcome.failureClass ? { failureClass: outcome.failureClass } : {}),
            judgedAt: this.now(),
            modelCalls: outcome.modelCalls,
          });
          if (recorded.inserted) {
            summary.judged += 1;
            freshVerdicts.push(recorded.verdict);
            this.emitCatalog?.({
              event: 'flywheel.verdict_recorded',
              data: { verdictId: recorded.verdict.id, dimension, verdict: recorded.verdict.verdict },
            });
          }
        } catch (error) {
          summary.failures += 1;
          if (this.model) summary.modelCalls += 1;
          remainingBudget = Math.max(0, remainingBudget - 1);
          if (remainingBudget <= 0) summary.budgetExhausted = true;
          logEvent('warn', 'flywheel_judge_failed', {
            chat: hashChatId(turn.chatId), dimension, error: describeError(error),
          });
        }
      }
    }

    for (const proposal of distillProposals(freshVerdicts)) {
      const recorded = this.store.recordProposal({ brandId: this.brandId, ...proposal, createdAt: this.now() });
      if (recorded.inserted) {
        summary.proposalsCreated += 1;
        this.emitCatalog?.({
          event: 'flywheel.proposal_created',
          data: { proposalId: recorded.proposal.id, failureClass: recorded.proposal.failureClass },
        });
      }
    }

    this.store.recordJudgeRun({
      brandId: this.brandId,
      startedAt,
      judged: summary.judged,
      modelCalls: summary.modelCalls,
      failures: summary.failures,
      proposalsCreated: summary.proposalsCreated,
      budgetExhausted: summary.budgetExhausted,
    });
    try {
      this.evaluateLessons?.();
    } catch (error) {
      logEvent('warn', 'flywheel_lesson_watch_failed', { error: describeError(error) });
    }
    return summary;
  }
}

/**
 * Build judge turns from stored conversations: the latest completed
 * moderator turn per chat (last outbound reply + the inbound it answered),
 * durable facts from the customer context, and the transcript window the
 * memory-hygiene dimension reads.
 */
export function buildJudgeTurns(input: {
  memoryStore: Pick<MemoryStore, 'listChats' | 'getMessages'>;
  customers?: Pick<CustomerContextStore, 'getContext'>;
  brandId: string;
  maxChats?: number;
}): JudgeTurn[] {
  const turns: JudgeTurn[] = [];
  const chats = input.memoryStore.listChats().filter((chat) => !chat.isGroup).slice(0, input.maxChats ?? 200);
  for (const chat of chats) {
    const messages = input.memoryStore.getMessages(chat.id, 24).filter((message) => message.text?.trim());
    const replyIndex = messages.map((message, index) => ({ message, index })).toReversed().find(({ message }) => message.isFromMe)?.index;
    if (replyIndex === undefined) continue;
    const reply = messages[replyIndex];
    if (!reply) continue;
    const inbound = messages.slice(0, replyIndex).toReversed().find((message) => !message.isFromMe);
    const transcript = messages.slice(Math.max(0, replyIndex - 11), replyIndex + 1).map((message) => ({
      role: message.isFromMe ? 'agent' as const : 'customer' as const,
      text: message.text,
    }));
    const durableFacts = input.customers
      ? input.customers.getContext({ brandId: input.brandId, contactId: chat.id }).facts.map((fact) => ({ key: fact.key, value: fact.value }))
      : [];
    turns.push({
      turnId: reply.id,
      chatId: chat.id,
      contactId: chat.id,
      inboundText: inbound?.text ?? '',
      replyText: reply.text,
      transcript,
      durableFacts,
      timestamp: reply.timestamp,
    });
  }
  return turns;
}

export type { FlywheelVerdict };
