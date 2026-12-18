/**
 * #456: fast-decision runner — the observe→decide lifecycle at turn time.
 *
 * Observing tasks shadow the turn: Jev is fired without awaiting it, the incumbent outcome
 * is returned untouched, and the comparison is appended to the observation store.
 * Deciding tasks run Jev under a hard timeout; any failure, timeout, or open breaker
 * falls back to the incumbent and records a coverage trace (reason class only).
 * The runner never throws into a turn.
 */
import {
  askJevChoice,
  callJevModelRoute,
  isJevConfigured,
  JevCallError,
  DEFAULT_ROUTER_TIMEOUT_MS,
  type JevChoiceResult,
  type JevRouteRequest,
  type RoutingDecision,
} from '../model-router';
import { logEvent } from '../../observability/safe-log';
import type { FastDecisionStore } from './observation-store';
import {
  FAST_DECISION_TASKS,
  FastDecisionCircuitBreaker,
  combineFastDecisionOutcome,
  fastDecisionEnvKey,
  getFastDecisionTask,
  isLifecycleState,
  promotionChecklist,
  resolveEffectiveState,
  thresholdedJevOutcome,
  type CircuitBreakerSnapshot,
  type EffectiveStateResolution,
  type FastDecisionCoverageReason,
  type FastDecisionLifecycleState,
  type FastDecisionTask,
  type PromotionChecklistItem,
} from './tasks';

export type JevChoiceFn = (task: FastDecisionTask, text: string) => Promise<JevChoiceResult>;
export type JevRouteFn = (input: JevRouteRequest) => Promise<RoutingDecision>;

export interface FastDecisionRunnerOptions {
  store?: FastDecisionStore;
  jevChoice?: JevChoiceFn;
  routeModel?: JevRouteFn;
  jevConfigured?: () => boolean;
  routerEnabled?: () => boolean;
  stateOverrides?: Partial<Record<string, FastDecisionLifecycleState>>;
  env?: NodeJS.ProcessEnv;
  /** Hard outer timeout for a deciding call, independent of the transport timeout. */
  timeoutMs?: number;
  /** Estimated per-call Jev cost recorded on verdicts (micro-USD); 0 = unpriced. */
  costPerCallMicroUsd?: number;
  breakerOptions?: { failureThreshold?: number; cooldownMs?: number };
  now?: () => number;
  tasks?: readonly FastDecisionTask[];
}

export interface ModelRouteRunResult {
  source: 'jev' | 'incumbent';
  effectiveTier: string;
  jevDecision?: RoutingDecision;
}

export interface SignalRunResult {
  source: 'jev' | 'incumbent';
  effectiveOutcome: string;
  jevOutcome?: string;
  jevConfidence?: number;
}

const DAY_MS = 24 * 3600 * 1000;

function coverageReasonForBypass(decision: RoutingDecision): FastDecisionCoverageReason {
  if (decision.reason.includes('HTTP error')) return 'http_error';
  if (decision.reason.includes('Invalid optional router configuration')) return 'invalid_config';
  if (decision.reason.includes('No usable routing content')) return 'empty_content';
  if (decision.reason.includes('HTTPS')) return 'invalid_endpoint';
  if (decision.reason.includes('bypassed')) return 'not_configured';
  return 'router_error';
}

function failureReason(err: unknown): FastDecisionCoverageReason {
  return err instanceof JevCallError ? err.reason : 'router_error';
}

function isBreakerFailure(reason: FastDecisionCoverageReason): boolean {
  return reason === 'http_error' || reason === 'timeout' || reason === 'invalid_response' || reason === 'router_error';
}

export class FastDecisionRunner {
  private readonly store?: FastDecisionStore;
  private readonly jevChoice: JevChoiceFn;
  private readonly routeModel: JevRouteFn;
  private readonly jevConfiguredFn: () => boolean;
  private readonly routerEnabledFn: () => boolean;
  private readonly stateOverrides?: Partial<Record<string, FastDecisionLifecycleState>>;
  private readonly env: NodeJS.ProcessEnv;
  private readonly timeoutMs: number;
  private readonly costPerCallMicroUsd: number;
  private readonly breakerOptions?: { failureThreshold?: number; cooldownMs?: number };
  private readonly now: () => number;
  private readonly tasks: readonly FastDecisionTask[];
  private readonly breakers = new Map<string, FastDecisionCircuitBreaker>();
  private readonly pending = new Set<Promise<void>>();

  constructor(options: FastDecisionRunnerOptions = {}) {
    this.store = options.store;
    this.env = options.env ?? process.env;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_ROUTER_TIMEOUT_MS;
    this.jevChoice = options.jevChoice ?? ((task, text) => askJevChoice({
      message: text,
      questionId: task.id,
      instructions: task.jevQuestion.instructions,
      criteria: task.jevQuestion.criteria,
      timeoutMs: this.timeoutMs,
    }));
    this.routeModel = options.routeModel ?? callJevModelRoute;
    this.jevConfiguredFn = options.jevConfigured ?? (() => isJevConfigured(this.env));
    this.routerEnabledFn = options.routerEnabled ?? (() => this.env.JEV_ROUTER_ENABLED !== 'false');
    this.stateOverrides = options.stateOverrides;
    const envCost = Number(this.env.JEV_COST_PER_CALL_MICRO_USD ?? 0);
    this.costPerCallMicroUsd = options.costPerCallMicroUsd ?? (Number.isFinite(envCost) && envCost > 0 ? Math.round(envCost) : 0);
    this.breakerOptions = options.breakerOptions;
    this.now = options.now ?? Date.now;
    this.tasks = options.tasks ?? FAST_DECISION_TASKS;
  }

  task(taskId: string): FastDecisionTask | undefined {
    return this.tasks.find((task) => task.id === taskId) ?? getFastDecisionTask(taskId);
  }

  resolution(taskId: string): EffectiveStateResolution {
    const task = this.task(taskId);
    if (!task) return { state: 'off', requested: 'off', blockers: ['unknown_task'] };
    const override = this.stateOverrides?.[taskId] ?? this.env[fastDecisionEnvKey(taskId)];
    return resolveEffectiveState(task, {
      stored: this.store?.rawTaskState(taskId),
      ...(override === undefined ? {} : { envOverride: override }),
      jevConfigured: this.jevConfiguredFn(),
      routerEnabled: this.routerEnabledFn(),
    });
  }

  breaker(taskId: string): FastDecisionCircuitBreaker {
    let breaker = this.breakers.get(taskId);
    if (!breaker) {
      breaker = new FastDecisionCircuitBreaker({ ...this.breakerOptions, now: this.now });
      this.breakers.set(taskId, breaker);
    }
    return breaker;
  }

  breakerSnapshot(taskId: string): CircuitBreakerSnapshot {
    return this.breaker(taskId).snapshot();
  }

  /** Waits for in-flight shadow observations to land (tests, shutdown, CLI). */
  async drain(): Promise<void> {
    while (this.pending.size > 0) {
      await Promise.allSettled(this.pending);
    }
  }

  private recordSafe(input: Parameters<FastDecisionStore['record']>[0]): void {
    if (!this.store) return;
    try {
      this.store.record({ ...input, createdAt: input.createdAt ?? this.now() });
    } catch {
      logEvent('warn', 'fast_decision_record_failed', { task: input.taskId });
    }
  }

  private async withTimeout<T>(work: Promise<T>): Promise<{ ok: true; value: T } | { ok: false }> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const value = await Promise.race([
        work,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('fast-decision timeout')), this.timeoutMs);
        }),
      ]);
      return { ok: true, value };
    } catch (err) {
      if (err instanceof Error && err.message === 'fast-decision timeout') return { ok: false };
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private shadow(work: Promise<void>): void {
    const tracked = work.catch(() => undefined).finally(() => this.pending.delete(tracked));
    this.pending.add(tracked);
  }

  async runModelRoute(input: {
    text: string;
    incumbentTier: string;
    routerInput?: Partial<JevRouteRequest>;
  }): Promise<ModelRouteRunResult> {
    const task = this.task('model_route');
    const { state } = this.resolution('model_route');
    if (!task || state === 'off') return { source: 'incumbent', effectiveTier: input.incumbentTier };

    const call = async (): Promise<{ decision: RoutingDecision } | { coverage: FastDecisionCoverageReason; latencyMs: number }> => {
      if (!this.breaker('model_route').allow()) return { coverage: 'circuit_open', latencyMs: 0 };
      try {
        const raced = await this.withTimeout(this.routeModel({
          message: input.text,
          timeoutMs: this.timeoutMs,
          ...input.routerInput,
        }));
        if (!raced.ok) {
          this.breaker('model_route').recordFailure();
          return { coverage: 'timeout', latencyMs: this.timeoutMs };
        }
        const decision = raced.value;
        if (decision.bypassed) {
          const reason = coverageReasonForBypass(decision);
          if (isBreakerFailure(reason)) this.breaker('model_route').recordFailure();
          return { coverage: reason, latencyMs: decision.routerLatencyMs };
        }
        this.breaker('model_route').recordSuccess();
        return { decision };
      } catch (err) {
        const reason = failureReason(err);
        if (isBreakerFailure(reason)) this.breaker('model_route').recordFailure();
        return { coverage: reason, latencyMs: err instanceof JevCallError ? err.latencyMs : 0 };
      }
    };

    if (state === 'observing') {
      this.shadow((async () => {
        const outcome = await call();
        if ('decision' in outcome) {
          this.recordSafe({
            taskId: 'model_route', mode: 'observing',
            jevVerdict: outcome.decision.tier, jevConfidence: outcome.decision.confidence,
            incumbentVerdict: input.incumbentTier, effectiveOutcome: input.incumbentTier,
            agreed: outcome.decision.tier === input.incumbentTier,
            latencyMs: outcome.decision.routerLatencyMs, costMicroUsd: this.costPerCallMicroUsd,
          });
        } else {
          this.recordSafe({
            taskId: 'model_route', mode: 'observing',
            incumbentVerdict: input.incumbentTier, effectiveOutcome: input.incumbentTier,
            agreed: null, covered: true, coverageReason: outcome.coverage, latencyMs: outcome.latencyMs,
          });
        }
      })());
      return { source: 'incumbent', effectiveTier: input.incumbentTier };
    }

    const outcome = await call();
    if (!('decision' in outcome)) {
      this.recordSafe({
        taskId: 'model_route', mode: 'deciding',
        incumbentVerdict: input.incumbentTier, effectiveOutcome: input.incumbentTier,
        agreed: null, covered: true, coverageReason: outcome.coverage, latencyMs: outcome.latencyMs,
      });
      return { source: 'incumbent', effectiveTier: input.incumbentTier };
    }
    const effectiveTier = combineFastDecisionOutcome(task, input.incumbentTier, outcome.decision.tier);
    this.recordSafe({
      taskId: 'model_route', mode: 'deciding',
      jevVerdict: outcome.decision.tier, jevConfidence: outcome.decision.confidence,
      incumbentVerdict: input.incumbentTier, effectiveOutcome: effectiveTier,
      agreed: outcome.decision.tier === input.incumbentTier,
      latencyMs: outcome.decision.routerLatencyMs, costMicroUsd: this.costPerCallMicroUsd,
    });
    return { source: 'jev', effectiveTier, jevDecision: outcome.decision };
  }

  async runSignal(taskId: string, input: { text: string; incumbentOutcome: string }): Promise<SignalRunResult> {
    const task = this.task(taskId);
    const { state } = this.resolution(taskId);
    if (!task || state === 'off') return { source: 'incumbent', effectiveOutcome: input.incumbentOutcome };

    const call = async (): Promise<{ result: JevChoiceResult } | { coverage: FastDecisionCoverageReason; latencyMs: number }> => {
      if (!this.breaker(taskId).allow()) return { coverage: 'circuit_open', latencyMs: 0 };
      try {
        const raced = await this.withTimeout(this.jevChoice(task, input.text));
        if (!raced.ok) {
          this.breaker(taskId).recordFailure();
          return { coverage: 'timeout', latencyMs: this.timeoutMs };
        }
        this.breaker(taskId).recordSuccess();
        return { result: raced.value };
      } catch (err) {
        const reason = failureReason(err);
        if (isBreakerFailure(reason)) this.breaker(taskId).recordFailure();
        return { coverage: reason, latencyMs: err instanceof JevCallError ? err.latencyMs : 0 };
      }
    };

    if (state === 'observing') {
      this.shadow((async () => {
        const outcome = await call();
        if ('result' in outcome) {
          const jevOutcome = thresholdedJevOutcome(task, outcome.result.choice, outcome.result.confidence);
          this.recordSafe({
            taskId, mode: 'observing',
            jevVerdict: outcome.result.choice, jevConfidence: outcome.result.confidence,
            incumbentVerdict: input.incumbentOutcome, effectiveOutcome: input.incumbentOutcome,
            agreed: jevOutcome === input.incumbentOutcome,
            latencyMs: outcome.result.latencyMs, costMicroUsd: this.costPerCallMicroUsd,
          });
        } else {
          this.recordSafe({
            taskId, mode: 'observing',
            incumbentVerdict: input.incumbentOutcome, effectiveOutcome: input.incumbentOutcome,
            agreed: null, covered: true, coverageReason: outcome.coverage, latencyMs: outcome.latencyMs,
          });
        }
      })());
      return { source: 'incumbent', effectiveOutcome: input.incumbentOutcome };
    }

    const outcome = await call();
    if (!('result' in outcome)) {
      this.recordSafe({
        taskId, mode: 'deciding',
        incumbentVerdict: input.incumbentOutcome, effectiveOutcome: input.incumbentOutcome,
        agreed: null, covered: true, coverageReason: outcome.coverage, latencyMs: outcome.latencyMs,
      });
      return { source: 'incumbent', effectiveOutcome: input.incumbentOutcome };
    }
    const jevOutcome = thresholdedJevOutcome(task, outcome.result.choice, outcome.result.confidence);
    const effectiveOutcome = combineFastDecisionOutcome(task, input.incumbentOutcome, jevOutcome);
    this.recordSafe({
      taskId, mode: 'deciding',
      jevVerdict: outcome.result.choice, jevConfidence: outcome.result.confidence,
      incumbentVerdict: input.incumbentOutcome, effectiveOutcome,
      agreed: jevOutcome === input.incumbentOutcome,
      latencyMs: outcome.result.latencyMs, costMicroUsd: this.costPerCallMicroUsd,
    });
    return {
      source: effectiveOutcome !== input.incumbentOutcome ? 'jev' : 'incumbent',
      effectiveOutcome,
      jevOutcome,
      jevConfidence: outcome.result.confidence,
    };
  }

  /** Deskcomm coverage trace: the incumbent already covers this turn, so Jev is not asked. */
  recordIncumbentCovered(taskId: string, incumbentOutcome: string): void {
    const { state } = this.resolution(taskId);
    if (state === 'off') return;
    this.recordSafe({
      taskId, mode: state,
      incumbentVerdict: incumbentOutcome, effectiveOutcome: incumbentOutcome,
      agreed: null, covered: true, coverageReason: 'incumbent_covered', latencyMs: 0,
    });
  }

  operatorCards(now = this.now()): FastDecisionOperatorCard[] {
    return buildFastDecisionOperatorCards(this.store, {
      jevConfigured: this.jevConfiguredFn(),
      now,
      tasks: this.tasks,
      resolveState: (task) => this.resolution(task.id),
      breakerState: (taskId) => this.breakerSnapshot(taskId),
    });
  }
}

export interface FastDecisionOperatorCard {
  id: string;
  family: FastDecisionTask['family'];
  primitive: FastDecisionTask['primitive'];
  incumbent: string;
  dataScope: FastDecisionTask['dataScope'];
  observeOnly: boolean;
  storedState: FastDecisionLifecycleState | null;
  requestedState: FastDecisionLifecycleState;
  effectiveState: FastDecisionLifecycleState;
  blockers: string[];
  checklist: PromotionChecklistItem[];
  concordance: {
    d7: { compared: number; agreed: number; rate: number | null };
    d30: { compared: number; agreed: number; rate: number | null };
    replay: { compared: number; agreed: number; rate: number | null };
  };
  coverage: { count30d: number; rate30d: number; byReason: Record<string, number> };
  latency: { avgMs: number | null; p95Ms: number | null };
  costMicroUsd30d: number;
  breaker: CircuitBreakerSnapshot;
  lastObservationAt: number | null;
}

export function buildFastDecisionOperatorCards(
  store: FastDecisionStore | undefined,
  ctx: {
    jevConfigured: boolean;
    now?: number;
    tasks?: readonly FastDecisionTask[];
    resolveState?: (task: FastDecisionTask) => EffectiveStateResolution;
    breakerState?: (taskId: string) => CircuitBreakerSnapshot;
  },
): FastDecisionOperatorCard[] {
  const now = ctx.now ?? Date.now();
  const tasks = ctx.tasks ?? FAST_DECISION_TASKS;
  return tasks.map((task) => {
    const stats7 = store?.stats(task.id, now - 7 * DAY_MS, now);
    const stats30 = store?.stats(task.id, now - 30 * DAY_MS, now);
    const replay = store?.stats(task.id, now - 90 * DAY_MS, now, 'replay');
    const breaker = ctx.breakerState?.(task.id) ?? { state: 'closed' as const, consecutiveFailures: 0 };
    const resolution = ctx.resolveState?.(task) ?? resolveEffectiveState(task, {
      stored: store?.rawTaskState(task.id),
      jevConfigured: ctx.jevConfigured,
      routerEnabled: true,
    });
    const { items, blockers: checklistBlockers } = promotionChecklist(task, {
      jevConfigured: ctx.jevConfigured,
      compared30d: stats30?.compared ?? 0,
      concordanceRate30d: stats30?.concordanceRate ?? null,
      coverageRate30d: stats30?.coverageRate ?? 0,
      breakerState: breaker.state,
    });
    const blockers = [...new Set([...resolution.blockers, ...checklistBlockers])];
    const stored = store?.getTaskState(task.id);
    return {
      id: task.id,
      family: task.family,
      primitive: task.primitive,
      incumbent: task.incumbent,
      dataScope: task.dataScope,
      observeOnly: task.observeOnly,
      storedState: stored?.state ?? null,
      requestedState: resolution.requested,
      effectiveState: resolution.state,
      blockers,
      checklist: items,
      concordance: {
        d7: { compared: stats7?.compared ?? 0, agreed: stats7?.agreed ?? 0, rate: stats7?.concordanceRate ?? null },
        d30: { compared: stats30?.compared ?? 0, agreed: stats30?.agreed ?? 0, rate: stats30?.concordanceRate ?? null },
        replay: { compared: replay?.compared ?? 0, agreed: replay?.agreed ?? 0, rate: replay?.concordanceRate ?? null },
      },
      coverage: {
        count30d: stats30?.coverageCount ?? 0,
        rate30d: stats30?.coverageRate ?? 0,
        byReason: stats30?.coverageByReason ?? {},
      },
      latency: { avgMs: stats30?.avgLatencyMs ?? null, p95Ms: stats30?.p95LatencyMs ?? null },
      costMicroUsd30d: stats30?.totalCostMicroUsd ?? 0,
      breaker,
      lastObservationAt: stats30?.lastObservationAt ?? null,
    };
  });
}

export type FastDecisionStateChangeResult =
  | { ok: true; card: FastDecisionOperatorCard }
  | { ok: false; code: string; blockers: string[]; checklist?: PromotionChecklistItem[] };

/**
 * The one promotion gate shared by the operator API, MCP tools, and CLI. Promotion to
 * deciding requires explicit confirmation; observe-only tasks are refused outright;
 * unmet checklist evidence must be explicitly acknowledged by the owner.
 */
export function applyFastDecisionStateChange(
  store: FastDecisionStore,
  taskId: string,
  input: { state: unknown; confirm?: unknown; acknowledgeBlockers?: unknown; reason?: unknown },
  ctx: {
    jevConfigured: boolean;
    now?: number;
    tasks?: readonly FastDecisionTask[];
    breakerState?: (taskId: string) => CircuitBreakerSnapshot;
    resolveState?: (task: FastDecisionTask) => EffectiveStateResolution;
  },
): FastDecisionStateChangeResult {
  const tasks = ctx.tasks ?? FAST_DECISION_TASKS;
  const task = tasks.find((candidate) => candidate.id === taskId);
  if (!task) return { ok: false, code: 'unknown_task', blockers: [] };
  if (!isLifecycleState(input.state)) return { ok: false, code: 'invalid_state', blockers: [] };
  if (input.confirm !== true) return { ok: false, code: 'confirmation_required', blockers: [] };
  if (input.state === 'deciding' && task.observeOnly) {
    return { ok: false, code: 'observe_only', blockers: ['observe_only'] };
  }
  const now = ctx.now ?? Date.now();
  if (input.state === 'deciding') {
    const stats30 = store.stats(taskId, now - 30 * DAY_MS, now);
    const { items, blockers } = promotionChecklist(task, {
      jevConfigured: ctx.jevConfigured,
      compared30d: stats30.compared,
      concordanceRate30d: stats30.concordanceRate,
      coverageRate30d: stats30.coverageRate,
      breakerState: ctx.breakerState?.(taskId).state ?? 'closed',
    });
    if (blockers.length > 0 && input.acknowledgeBlockers !== true) {
      return { ok: false, code: 'blockers_unacknowledged', blockers, checklist: items };
    }
  }
  const reason = typeof input.reason === 'string' && input.reason.trim() ? input.reason.trim().slice(0, 500) : undefined;
  store.setTaskState(taskId, input.state, { updatedBy: 'owner', ...(reason ? { reason } : {}), now });
  const card = buildFastDecisionOperatorCards(store, {
    jevConfigured: ctx.jevConfigured,
    now,
    tasks,
    ...(ctx.breakerState ? { breakerState: ctx.breakerState } : {}),
    ...(ctx.resolveState ? { resolveState: ctx.resolveState } : {}),
  }).find((candidate) => candidate.id === taskId);
  if (!card) return { ok: false, code: 'unknown_task', blockers: [] };
  return { ok: true, card };
}
