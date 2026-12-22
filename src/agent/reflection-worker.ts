import type { MemoryStore } from '../domain/memory-store';
import type { DualMemoryManager, LearningPersistenceStore } from '../domain/learning-memory';
import type { ReflectionEngine, ModerationFeedbackEvent, ReflectionResult } from '../ai/reflection-engine';
import type { PostgresLearningStore } from '../persistence/postgres/learning-store';
import { describeError, hashChatId, logEvent } from '../observability/safe-log';
import { AutoRefineTrigger } from './auto-refine-trigger';
import { extractConversationalFeedback } from '../ai/conversational-feedback';
import { StatefulCheckpointStore } from './mcl-pipeline';
import {
  DEFAULT_ROUTINE_POLICY,
  evaluateRoutineTick,
  WakeupCoalescer,
  type RoutinePolicyConfig,
} from './coordination';

export interface ReflectionWorkerOptions {
  memoryStore: MemoryStore;
  memoryManager: DualMemoryManager;
  reflectionEngine: ReflectionEngine;
  persistenceStore?: PostgresLearningStore | LearningPersistenceStore;
  brandId?: string;
  idleThresholdMs?: number; // Defaults to 15 minutes (15 * 60 * 1000)
  maxBatchPerSweep?: number;
  /** #458: live flywheel judge pass, run after each sweep on completed turns. */
  flywheelRun?: () => Promise<void>;
}

export interface ThreadActivityRecord {
  chatId: string;
  lastActivityAt: number;
  lastReflectedAt: number;
  isProcessing: boolean;
}

export class ReflectionWorker {
  private memoryStore: MemoryStore;
  private reflectionEngine: ReflectionEngine;
  private persistenceStore?: PostgresLearningStore | LearningPersistenceStore;
  private brandId: string;
  private idleThresholdMs: number;
  private maxBatchPerSweep: number;
  private flywheelRun?: () => Promise<void>;

  private activityMap = new Map<string, ThreadActivityRecord>();
  private pendingFeedback = new Map<string, ModerationFeedbackEvent[]>();
  private refineTrigger: AutoRefineTrigger;
  private checkpointStore = new StatefulCheckpointStore();
  private wakeupCoalescer = new WakeupCoalescer();
  private routinePolicy: RoutinePolicyConfig = DEFAULT_ROUTINE_POLICY;
  private sweepTimer?: ReturnType<typeof setTimeout>;
  private loopActive = false;
  private minIntervalMs = 60_000;
  private maxIntervalMs = 300_000;
  private errorRecoveryMs = 5_000;
  private currentBackoffMs = 60_000;
  private inFlightSweep?: Promise<{ evaluatedCount: number; results: ReflectionResult[] }>;
  private static readonly MAX_PENDING_FEEDBACK_PER_CHAT = 50;

  constructor(options: ReflectionWorkerOptions) {
    this.memoryStore = options.memoryStore;
    this.reflectionEngine = options.reflectionEngine;
    this.persistenceStore = options.persistenceStore;
    this.brandId = options.brandId ?? 'default';
    this.idleThresholdMs = options.idleThresholdMs ?? 15 * 60 * 1000; // 15 mins default
    this.maxBatchPerSweep = options.maxBatchPerSweep ?? 5;
    this.flywheelRun = options.flywheelRun;
    this.refineTrigger = new AutoRefineTrigger();
  }

  /**
   * Records inbound or outbound message timestamp for a thread.
   */
  recordActivity(chatId: string, timestamp = Date.now()): void {
    const existing = this.activityMap.get(chatId) || {
      chatId,
      lastActivityAt: timestamp,
      lastReflectedAt: 0,
      isProcessing: false
    };

    existing.lastActivityAt = Math.max(existing.lastActivityAt, timestamp);
    this.activityMap.set(chatId, existing);
    this.wakeupCoalescer.enqueue(
      {
        workspaceId: this.brandId,
        agentId: 'reflection_worker',
        scopeKey: chatId,
        source: 'activity',
      },
      timestamp,
    );

    // Mirror to Postgres/Supabase store if available
    const pg = this.persistenceStore;
    if (pg && 'updateThreadActivity' in pg && typeof pg.updateThreadActivity === 'function') {
      void pg.updateThreadActivity(this.brandId, chatId, timestamp).catch((err) => {
        logEvent('warn', 'reflection_thread_activity_failed', { error: describeError(err) });
      });
    }

    // Arm turn-interval / implicit-feedback auto-refine trigger from recent messages
    try {
      const recent = this.memoryStore.getMessages(chatId, 8);
      const signals = extractConversationalFeedback(recent);
      this.refineTrigger.recordTurn(chatId, signals);
    } catch {
      // Best-effort turn signal extraction; never block inbound activity recording
    }
  }

  /** WA-018: read-only snapshot of a thread's activity record (watermark introspection). */
  getThreadActivity(chatId: string): ThreadActivityRecord | undefined {
    const record = this.activityMap.get(chatId);
    return record ? { ...record } : undefined;
  }

  /** Read-only snapshot of pending moderation feedback for a thread. */
  getPendingFeedback(chatId: string): ModerationFeedbackEvent[] {
    const list = this.pendingFeedback.get(chatId);
    return list ? [...list] : [];
  }

  /**
   * Enqueues explicit human moderation feedback for the next reflection cycle.
   */
  recordModerationFeedback(feedback: ModerationFeedbackEvent): void {
    const list = this.pendingFeedback.get(feedback.chatId) || [];
    list.push(feedback);
    // WA-018: bound the durable backlog; the oldest entry is dropped loudly, never silently.
    if (list.length > ReflectionWorker.MAX_PENDING_FEEDBACK_PER_CHAT) {
      logEvent('warn', 'reflection_feedback_backlog_full');
      list.splice(0, list.length - ReflectionWorker.MAX_PENDING_FEEDBACK_PER_CHAT);
    }
    this.pendingFeedback.set(feedback.chatId, list);
    this.recordActivity(feedback.chatId, Date.now());
    this.nudgeSweep();

    // Mirror to Postgres/Supabase store if available
    const pg = this.persistenceStore;
    if (pg && 'recordModerationFeedback' in pg && typeof pg.recordModerationFeedback === 'function') {
      void pg.recordModerationFeedback({ ...feedback, brandId: this.brandId }).catch((err) => {
        logEvent('warn', 'reflection_feedback_save_failed', { error: describeError(err) });
      });
    }
  }

  /**
   * Sweeps threads that have exceeded the idle threshold (cold threads) or have explicit feedback.
   */
  async sweepColdThreads(): Promise<{ evaluatedCount: number; results: ReflectionResult[] }> {
    // WA-018: single-flight. A tick that arrives while a sweep is still running skips
    // instead of stacking overlapping evaluations and contending for the model.
    if (this.inFlightSweep) {
      logEvent('warn', 'reflection_sweep_skipped', { reason: 'in_flight' });
      return { evaluatedCount: 0, results: [] };
    }
    this.inFlightSweep = this.sweepColdThreadsInner();
    try {
      return await this.inFlightSweep;
    } finally {
      this.inFlightSweep = undefined;
    }
  }

  private async sweepColdThreadsInner(): Promise<{ evaluatedCount: number; results: ReflectionResult[] }> {
    const now = Date.now();
    const candidates: string[] = [];

    // Check Postgres/Supabase store for cold threads first if available
    const pg = this.persistenceStore;
    if (pg && 'getColdThreads' in pg && typeof pg.getColdThreads === 'function') {
      try {
        const pgCandidates = await pg.getColdThreads(this.brandId, this.idleThresholdMs, this.maxBatchPerSweep);
        for (const c of pgCandidates) {
          if (!this.activityMap.get(c)?.isProcessing) {
            candidates.push(c);
          }
        }
      } catch (err: unknown) {
        logEvent('warn', 'reflection_cold_threads_failed', { error: describeError(err) });
      }
    }

    const results: ReflectionResult[] = [];
    const claimedRuns = new Map<string, { reason: string; generationVersion: number }>();

    if (candidates.length === 0) {
      for (const [chatId, record] of this.activityMap.entries()) {
        if (record.isProcessing) continue;

        const isCold = (now - record.lastActivityAt) >= this.idleThresholdMs;
        const hasUnreflectedMessages = record.lastActivityAt > record.lastReflectedAt;
        const hasFeedback = (this.pendingFeedback.get(chatId)?.length ?? 0) > 0;
        const claimed = hasUnreflectedMessages ? this.refineTrigger.tryClaimRound(chatId, now) : null;

        if ((isCold && hasUnreflectedMessages) || hasFeedback || claimed) {
          candidates.push(chatId);
          if (claimed) claimedRuns.set(chatId, claimed);
          if (candidates.length >= this.maxBatchPerSweep) break;
        }
      }
    }

    for (const chatId of candidates) {
      const claimed = claimedRuns.get(chatId);
      const res = await this.reflectOnThread(chatId, claimed ? claimed.reason : 'idle_sweep');
      if (claimed) {
        this.refineTrigger.finishRound(chatId, claimed.generationVersion, Boolean(res));
      }
      if (res) results.push(res);
    }

    // Prune stale reflected activity records to prevent unbounded memory growth
    const retentionThreshold = now - 24 * 60 * 60 * 1000;
    for (const [chatId, record] of this.activityMap.entries()) {
      if (record.isProcessing) continue;
      if (
        record.lastActivityAt < retentionThreshold &&
        record.lastReflectedAt >= record.lastActivityAt &&
        (!this.pendingFeedback.has(chatId) || (this.pendingFeedback.get(chatId)?.length ?? 0) === 0)
      ) {
        this.activityMap.delete(chatId);
      }
    }

    // Recompute Kumo-inspired Predictive Lead & Churn Scores on sweep
    try {
      this.memoryStore.recomputePredictiveScores({ brandId: this.brandId, queueDrafts: false, now });
    } catch {
      // Best-effort predictive scoring; never break reflection sweep
    }

    // #458: judge completed live turns on the same offline cadence. Isolated:
    // a flywheel failure never breaks reflection and never touches a live turn.
    if (this.flywheelRun) {
      try {
        await this.flywheelRun();
      } catch (err: unknown) {
        logEvent('warn', 'flywheel_sweep_failed', { error: describeError(err) });
      }
    }

    // #297: append observable customer outcomes for sent drafts and auto-sends,
    // offline on the reflection cadence, never on the reply hot path.
    try {
      this.memoryStore.sweepDraftCustomerOutcomes(now);
    } catch (err: unknown) {
      logEvent('warn', 'draft_customer_outcome_sweep_failed', { error: describeError(err) });
    }

    return {
      evaluatedCount: results.length,
      results
    };
  }

  /**
   * Evaluates a single conversation thread asynchronously.
   */
  async reflectOnThread(chatId: string, reason: string): Promise<ReflectionResult | null> {
    const record = this.activityMap.get(chatId) || {
      chatId,
      lastActivityAt: Date.now(),
      lastReflectedAt: 0,
      isProcessing: false
    };

    const tick = evaluateRoutineTick(this.routinePolicy, {
      isActiveRun: record.isProcessing,
      missedTicks: 0,
      lastActivityAt: record.lastActivityAt,
      lastRunAt: record.lastReflectedAt,
    });
    if (!tick.shouldRun && reason === 'idle_sweep') {
      return null;
    }

    if (record.isProcessing) {
      return null;
    }

    record.isProcessing = true;
    this.activityMap.set(chatId, record);

    try {
      // 1. Fetch recent messages
      const messages = this.memoryStore.getMessages(chatId, 30);
      if (messages.length === 0) {
        record.isProcessing = false;
        return null;
      }

      // 2. Snapshot pending moderation feedback WITHOUT consuming it. The snapshot is only
      // acknowledged after a successful evaluation, so a failure keeps it for the retry and
      // feedback arriving during the evaluation is never accidentally acknowledged.
      const localSnapshot = [...(this.pendingFeedback.get(chatId) || [])];
      let feedback = [...localSnapshot];

      const pg = this.persistenceStore;
      if (pg && 'getUnreflectedFeedback' in pg && typeof pg.getUnreflectedFeedback === 'function') {
        try {
          const pgFeedback = await pg.getUnreflectedFeedback(chatId, this.brandId);
          if (pgFeedback.length > 0) {
            feedback = [...feedback, ...pgFeedback];
          }
        } catch (err) {
          logEvent('warn', 'reflection_feedback_query_failed', { error: describeError(err) });
        }
      }

      // 3. Stateful checkpoint (DataHub Stateful Ingestion): skip redundant LLM evaluation
      // when no explicit feedback is pending and the message window is unchanged since last commit.
      const stateHash = StatefulCheckpointStore.hashState({
        messageIds: messages.map((m) => m.id),
        feedback
      });
      if (feedback.length === 0 && !this.checkpointStore.hasChanged('reflection_worker', chatId, stateHash)) {
        const evaluatedUpTo = messages.reduce((max, m) => Math.max(max, m.timestamp), 0);
        record.lastReflectedAt = evaluatedUpTo;
        return null;
      }

      // 4. Run high-reasoning reflection in background
      const result = await this.reflectionEngine.evaluateThread({
        chatId,
        messages,
        moderationFeedback: feedback
      });
      this.checkpointStore.commit('reflection_worker', chatId, stateHash);

      // WA-018: acknowledge exactly what was evaluated. Wall-clock completion would ack
      // messages that arrived during the evaluation without ever being reflected on.
      const evaluatedUpTo = messages.reduce((max, m) => Math.max(max, m.timestamp), 0);
      record.lastReflectedAt = evaluatedUpTo;

      // The evaluation committed: acknowledge only the snapshotted local feedback.
      if (localSnapshot.length > 0) {
        const current = this.pendingFeedback.get(chatId) || [];
        const remaining = current.slice(localSnapshot.length);
        if (remaining.length > 0) {
          this.pendingFeedback.set(chatId, remaining);
        } else {
          this.pendingFeedback.delete(chatId);
        }
      }

      // 4. Record reflection in Postgres/Supabase store if available
      if (pg && 'saveReflectionRun' in pg && typeof pg.saveReflectionRun === 'function') {
        try {
          await pg.saveReflectionRun({
            brandId: this.brandId,
            chatId,
            triggerReason: reason,
            inputMessageCount: messages.length,
            selfCorrectionsCount: result.selfCorrectionsDetected,
            rulesAdded: result.rulesAdded,
            factsAdded: result.factsAdded,
            summary: result.summary,
            createdAt: Date.now()
          });
        } catch (err) {
          logEvent('warn', 'reflection_run_save_failed', { error: describeError(err) });
        }

        if ('markFeedbackReflected' in pg && typeof pg.markFeedbackReflected === 'function') {
          await pg.markFeedbackReflected(chatId, this.brandId).catch((err) => {
            logEvent('warn', 'reflection_feedback_mark_failed', { error: describeError(err) });
          });
        }
        if ('markThreadReflected' in pg && typeof pg.markThreadReflected === 'function') {
          await pg.markThreadReflected(this.brandId, chatId, record.lastReflectedAt).catch((err) => {
            logEvent('warn', 'reflection_thread_mark_failed', { error: describeError(err) });
          });
        }
      }

      return result;
    } catch (err: unknown) {
      logEvent('warn', 'reflection_failed', { chat: hashChatId(chatId), reason, error: describeError(err) });
      return null;
    } finally {
      record.isProcessing = false;
    }
  }

  /**
   * Starts adaptive background sweep loop (DataHub PgQueue empty-poll backoff pattern):
   * resets to minIntervalMs when work is found, doubles on empty polls up to maxIntervalMs,
   * and uses errorRecoveryMs on failures without inflating empty-poll backoff.
   */
  startPeriodicSweep(
    intervalMs = 60_000,
    options: { maxIntervalMs?: number; errorRecoveryMs?: number } = {}
  ): void {
    if (this.loopActive) return;
    this.minIntervalMs = Math.max(10, intervalMs);
    this.maxIntervalMs = Math.max(this.minIntervalMs, options.maxIntervalMs ?? this.minIntervalMs * 5);
    this.errorRecoveryMs = Math.max(10, options.errorRecoveryMs ?? Math.min(5_000, this.minIntervalMs));
    this.currentBackoffMs = this.minIntervalMs;
    this.loopActive = true;
    this.scheduleNextSweep(this.currentBackoffMs);
  }

  private scheduleNextSweep(delayMs: number): void {
    if (!this.loopActive) return;
    if (this.sweepTimer) clearTimeout(this.sweepTimer);
    this.sweepTimer = setTimeout(() => {
      this.sweepColdThreads()
        .then((res) => {
          if (!this.loopActive) return undefined;
          this.currentBackoffMs = res.evaluatedCount > 0
            ? this.minIntervalMs
            : Math.min(this.maxIntervalMs, this.currentBackoffMs * 2);
          this.scheduleNextSweep(this.currentBackoffMs);
          return undefined;
        })
        .catch((err) => {
          logEvent('warn', 'reflection_sweep_failed', { error: describeError(err) });
          if (this.loopActive) {
            this.scheduleNextSweep(this.errorRecoveryMs);
          }
        });
    }, delayMs);
  }

  /**
   * Wakes an idle adaptive loop early when new feedback or high-priority activity arrives.
   */
  nudgeSweep(): void {
    if (!this.loopActive) return;
    this.currentBackoffMs = this.minIntervalMs;
    this.scheduleNextSweep(this.minIntervalMs);
  }

  getLoopDiagnostics(): {
    loopActive: boolean;
    currentBackoffMs: number;
    minIntervalMs: number;
    maxIntervalMs: number;
  } {
    return {
      loopActive: this.loopActive,
      currentBackoffMs: this.currentBackoffMs,
      minIntervalMs: this.minIntervalMs,
      maxIntervalMs: this.maxIntervalMs
    };
  }

  /**
   * Stops periodic timer and drains any in-flight sweep before returning.
   */
  async stopPeriodicSweep(): Promise<void> {
    this.loopActive = false;
    if (this.sweepTimer) {
      clearTimeout(this.sweepTimer);
      this.sweepTimer = undefined;
    }
    if (this.inFlightSweep) {
      await this.inFlightSweep.catch((err) => {
        logEvent('warn', 'reflection_sweep_failed', { during: 'shutdown', error: describeError(err) });
      });
    }
  }
}
