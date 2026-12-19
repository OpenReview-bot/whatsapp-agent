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
    | 'flywheel.proposal_applied' | 'flywheel.lesson_reverted' | 'flywheel.lesson_regression_flagged'
    | 'flywheel.handoff_recorded' | 'flywheel.handoff_resolved';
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
  /**
   * #458 slice 3: resolve open handoffs from later chat activity before
   * judging, so the handoff dimension sees outcomes. Isolated like the
   * lesson watch: a failure never breaks judging.
   */
  resolveHandoffs?: () => void;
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
  private resolveHandoffs?: () => void;

  constructor(options: FlywheelWorkerOptions) {
    this.store = options.store;
    this.brandId = options.brandId;
    this.settingsProvider = options.settings;
    this.model = options.model;
    this.emitCatalog = options.emitCatalog;
    this.now = options.now ?? (() => Date.now());
    this.evaluateLessons = options.evaluateLessons;
    this.resolveHandoffs = options.resolveHandoffs;
  }

  async runOnce(turns: JudgeTurn[]): Promise<FlywheelRunSummary> {
    const startedAt = this.now();
    const summary: FlywheelRunSummary = {
      sampledTurns: 0, judged: 0, skippedDeduped: 0, modelCalls: 0,
      failures: 0, proposalsCreated: 0, budgetExhausted: false,
    };
    const settings = this.settingsProvider();
    if (!settings.enabled) return summary;
    try {
      this.resolveHandoffs?.();
    } catch (error) {
      logEvent('warn', 'flywheel_handoff_resolve_failed', { error: describeError(error) });
    }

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
            ...(turn.inboundMessageId ? { inboundMessageId: turn.inboundMessageId } : {}),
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
  /** #458 slice 3: traces + handoffs enrich turns (consult state, handoff judging). */
  flywheelStore?: Pick<FlywheelStore, 'getGroundingTrace' | 'linkTraceReply' | 'handoffForTurn' | 'listTurnEvents'>;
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
    const trace = input.flywheelStore && inbound
      ? input.flywheelStore.getGroundingTrace({ brandId: input.brandId, turnId: inbound.id })
      : undefined;
    if (trace && inbound) {
      input.flywheelStore?.linkTraceReply({ brandId: input.brandId, inboundMessageId: inbound.id, replyMessageId: reply.id });
    }
    const handoff = input.flywheelStore
      ? input.flywheelStore.handoffForTurn({
        brandId: input.brandId, chatId: chat.id,
        ...(inbound ? { inboundMessageId: inbound.id } : {}),
        before: reply.timestamp,
      })
      : undefined;
    turns.push({
      turnId: reply.id,
      ...(inbound ? { inboundMessageId: inbound.id } : {}),
      chatId: chat.id,
      contactId: chat.id,
      inboundText: inbound?.text ?? '',
      replyText: reply.text,
      transcript,
      durableFacts,
      ...(trace && trace.consultState !== 'not_consulted'
        ? { consultTrace: { state: trace.consultState, hits: trace.consultHits, truncated: trace.consultTruncated } }
        : {}),
      ...(handoff ? { handoff: { reason: handoff.reason ?? 'unknown', ...(handoff.outcome ? { outcome: handoff.outcome } : {}) } } : {}),
      timestamp: reply.timestamp,
    });
  }

  // Handoff turns the agent never answered still deserve a verdict: build
  // a turn around the handed-off inbound when no reply turn covers it.
  if (input.flywheelStore) {
    const covered = new Set(turns.map((turn) => turn.inboundMessageId).filter(Boolean));
    const handoffs = input.flywheelStore.listTurnEvents({ brandId: input.brandId, kind: 'handoff_started', limit: 100 });
    for (const handoff of handoffs) {
      if (!handoff.inboundMessageId || covered.has(handoff.inboundMessageId)) continue;
      const messages = input.memoryStore.getMessages(handoff.chatId, 24).filter((message) => message.text?.trim());
      const inboundIndex = messages.findIndex((message) => message.id === handoff.inboundMessageId);
      if (inboundIndex < 0) continue;
      const inbound = messages[inboundIndex];
      if (!inbound) continue;
      const transcript = messages.slice(Math.max(0, inboundIndex - 11), inboundIndex + 1).map((message) => ({
        role: message.isFromMe ? 'agent' as const : 'customer' as const,
        text: message.text,
      }));
      const durableFacts = input.customers
        ? input.customers.getContext({ brandId: input.brandId, contactId: handoff.chatId }).facts.map((fact) => ({ key: fact.key, value: fact.value }))
        : [];
      const trace = input.flywheelStore.getGroundingTrace({ brandId: input.brandId, turnId: inbound.id });
      turns.push({
        turnId: `handoff:${inbound.id}`,
        inboundMessageId: inbound.id,
        chatId: handoff.chatId,
        contactId: handoff.chatId,
        inboundText: inbound.text,
        replyText: '',
        transcript,
        durableFacts,
        ...(trace && trace.consultState !== 'not_consulted'
          ? { consultTrace: { state: trace.consultState, hits: trace.consultHits, truncated: trace.consultTruncated } }
          : {}),
        handoff: { reason: handoff.reason ?? 'unknown', ...(handoff.outcome ? { outcome: handoff.outcome } : {}) },
        timestamp: inbound.timestamp,
      });
    }
  }
  return turns;
}

/**
 * Resolve open handoffs from later chat activity: the first outbound
 * message after the handoff decides — an agent send (sendIntentId set)
 * means the agent resumed; a manual owner send means the human replied.
 * Handoffs with no later outbound stay open. Returns resolved event ids.
 */
export function resolveOpenHandoffs(input: {
  store: Pick<FlywheelStore, 'listOpenHandoffs' | 'resolveHandoff'>;
  memoryStore: Pick<MemoryStore, 'getMessages'>;
  brandId: string;
  emitCatalog?: (emission: FlywheelCatalogEmission) => void;
}): string[] {
  const resolved: string[] = [];
  for (const handoff of input.store.listOpenHandoffs({ brandId: input.brandId })) {
    const messages = input.memoryStore.getMessages(handoff.chatId, 50);
    const later = messages
      .filter((message) => message.isFromMe && message.timestamp > handoff.at)
      .toSorted((a, b) => a.timestamp - b.timestamp)[0];
    if (!later) continue;
    const outcome = later.sendIntentId ? 'agent_resumed' : 'human_replied';
    input.store.resolveHandoff(handoff.id, outcome, later.timestamp);
    resolved.push(handoff.id);
    input.emitCatalog?.({
      event: 'flywheel.handoff_resolved',
      data: { handoffId: handoff.id, outcome, reason: handoff.reason ?? 'unknown' },
    });
  }
  return resolved;
}

export type { FlywheelVerdict };
