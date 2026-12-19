import { canonicalizePhoneDigits, normalizePhoneToChatId } from '../crm/phone';
import { describeError, hashChatId, logEvent } from '../observability/safe-log';
import type { CatalogEmission } from './event-catalog';
import { mapVerificationUpdated } from './event-catalog';
import type {
  VerificationRecord,
  VerificationSource,
  VerificationStatus,
  WhatsAppVerificationStore,
} from './whatsapp-verification-store';

/**
 * #493: onWhatsApp verification before first send, as broadcast/import
 * preflight, with a positive+negative TTL cache.
 *
 * The contract that shapes everything here: only a proven
 * `not_on_whatsapp` verdict may block a send. A transport failure, an
 * unsupported transport (Meta Cloud validates recipients server-side), a
 * rate-guard cooldown, or a non-phone chat all resolve to `unknown`, and
 * unknown sends proceed. Verification must never become a new way to lose
 * a message to a reachable customer.
 *
 * Decision order for a direct phone chat:
 *   1. a fresh cache verdict wins (either status);
 *   2. inbound history with no cache row proves registration without a
 *      live check (warm start when the feature first enables);
 *   3. a live batched check through the rate guard refreshes a stale or
 *      missing verdict;
 *   4. anything else is `unknown` and the send proceeds (fail-safe).
 *
 * The rate guard batches concurrent checks into one transport query per
 * chunk (Baileys `onWhatsApp` takes many numbers at once), bounds how
 * many batches run at once, dedupes repeat checks for the same number,
 * cools down per number after failures, and opens a circuit breaker
 * after consecutive batch failures so a sick transport is not hammered
 * by every send.
 */

export type VerificationDecisionStatus = VerificationStatus | 'unknown';

export type VerificationDecisionSource =
  | 'cache'
  | 'live'
  | 'inbound_history'
  | 'unsupported'
  | 'disabled'
  | 'not_applicable'
  | 'fail_safe';

export interface VerificationDecision {
  chatId: string;
  /** Canonical digits; absent when the chat is not a phone chat. */
  phoneDigits?: string;
  status: VerificationDecisionStatus;
  source: VerificationDecisionSource;
  lidJid?: string;
  checkedAt?: number;
  expiresAt?: number;
  /** The stale cached status, when a live recheck could not refresh it. */
  previousStatus?: VerificationStatus;
}

export interface VerificationProbeResult {
  exists: boolean;
  lidJid?: string;
}

/**
 * The transport seam. Implementations resolve with one entry per number
 * the provider answered for; a missing entry on a successful query means
 * the provider does not know the number (Baileys filters unregistered
 * numbers out of its USync answer). Throwing means the query itself
 * failed and every number in the batch is unknown.
 */
export interface WhatsAppVerificationProbe {
  verifyBatch(phoneDigitsList: readonly string[]): Promise<ReadonlyMap<string, VerificationProbeResult>>;
}

export interface VerificationConfig {
  enabled: boolean;
  positiveTtlMs: number;
  negativeTtlMs: number;
}

export const VERIFICATION_DEFAULT_POSITIVE_TTL_DAYS = 30;
export const VERIFICATION_DEFAULT_NEGATIVE_TTL_DAYS = 7;
export const VERIFICATION_MAX_POSITIVE_TTL_DAYS = 365;
export const VERIFICATION_MAX_NEGATIVE_TTL_DAYS = 90;

const DAY_MS = 24 * 60 * 60 * 1000;

export function verificationConfigFromPersona(persona: {
  whatsappVerificationEnabled?: boolean;
  whatsappVerificationPositiveTtlDays?: number;
  whatsappVerificationNegativeTtlDays?: number;
}): VerificationConfig {
  const positiveDays = persona.whatsappVerificationPositiveTtlDays;
  const negativeDays = persona.whatsappVerificationNegativeTtlDays;
  return {
    enabled: persona.whatsappVerificationEnabled !== false,
    positiveTtlMs: (positiveDays !== undefined && Number.isInteger(positiveDays) && positiveDays >= 1 && positiveDays <= VERIFICATION_MAX_POSITIVE_TTL_DAYS
      ? positiveDays
      : VERIFICATION_DEFAULT_POSITIVE_TTL_DAYS) * DAY_MS,
    negativeTtlMs: (negativeDays !== undefined && Number.isInteger(negativeDays) && negativeDays >= 1 && negativeDays <= VERIFICATION_MAX_NEGATIVE_TTL_DAYS
      ? negativeDays
      : VERIFICATION_DEFAULT_NEGATIVE_TTL_DAYS) * DAY_MS,
  };
}

/**
 * Shared construction for every runtime surface (server, API fallback,
 * MCP fallback) so the gate, the operator routes, and the tools all read
 * one cache with one set of counters. `getPersona` is read per check, so
 * owner TTL/toggle changes apply without a restart.
 */
export function createWhatsAppVerificationService(deps: {
  store: WhatsAppVerificationStore;
  probe?: WhatsAppVerificationProbe;
  getPersona: () => {
    whatsappVerificationEnabled?: boolean;
    whatsappVerificationPositiveTtlDays?: number;
    whatsappVerificationNegativeTtlDays?: number;
  };
  hasInboundHistory?: (chatId: string) => boolean;
  captureLid?: (phoneJid: string, lidJid: string) => void;
  emitCatalog?: (emission: CatalogEmission) => void;
}): WhatsAppVerificationService {
  return new WhatsAppVerificationService({
    store: deps.store,
    ...(deps.probe ? { probe: deps.probe } : {}),
    config: () => verificationConfigFromPersona(deps.getPersona()),
    ...(deps.hasInboundHistory ? { hasInboundHistory: deps.hasInboundHistory } : {}),
    ...(deps.captureLid ? { captureLid: deps.captureLid } : {}),
    ...(deps.emitCatalog ? { emitCatalog: deps.emitCatalog } : {}),
  });
}

export interface VerificationRuntimeStats {
  supported: boolean;
  enabled: boolean;
  liveChecks: number;
  liveBatches: number;
  cacheHits: number;
  cacheMisses: number;
  unknowns: number;
  probeFailures: number;
  circuitOpen: boolean;
  store: ReturnType<WhatsAppVerificationStore['stats']>;
}

interface PendingCheck {
  phoneDigits: string;
  chatId: string;
  force: boolean;
  source: VerificationSource;
  resolve: (decision: VerificationDecision) => void;
}

export interface WhatsAppVerificationDeps {
  store: WhatsAppVerificationStore;
  /** Absent on transports with no registration check (Meta Cloud): every live check is honestly unsupported. */
  probe?: WhatsAppVerificationProbe;
  config: () => VerificationConfig;
  /** True when the chat has a stored inbound message from this contact. */
  hasInboundHistory?: (chatId: string) => boolean;
  /** Captures a phone↔LID pairing into contact identity (alias observation + review). */
  captureLid?: (phoneJid: string, lidJid: string) => void;
  /** Catalog emission sink (durable webhook outbox); transitions only. */
  emitCatalog?: (emission: CatalogEmission) => void;
  now?: () => number;
  /** Rate-guard bounds; tests shrink them, production uses the defaults. */
  maxBatchSize?: number;
  maxConcurrentBatches?: number;
  attemptCooldownMs?: number;
  circuitFailureThreshold?: number;
  circuitCooldownMs?: number;
}

const DEFAULT_MAX_BATCH_SIZE = 20;
const DEFAULT_MAX_CONCURRENT_BATCHES = 2;
const DEFAULT_ATTEMPT_COOLDOWN_MS = 5 * 60_000;
const DEFAULT_CIRCUIT_FAILURE_THRESHOLD = 3;
const DEFAULT_CIRCUIT_COOLDOWN_MS = 60_000;
const MAX_CIRCUIT_COOLDOWN_MS = 10 * 60_000;

function errorClassOf(error: unknown): string {
  if (error !== null && typeof error === 'object' && 'code' in error) {
    const code = error.code;
    if (typeof code === 'string' && code) return code.slice(0, 120);
  }
  return error instanceof Error ? error.name.slice(0, 120) : 'unknown_error';
}

export class WhatsAppVerificationService {
  private readonly now: () => number;
  private readonly maxBatchSize: number;
  private readonly maxConcurrentBatches: number;
  private readonly attemptCooldownMs: number;
  private readonly circuitFailureThreshold: number;
  private readonly circuitCooldownMs: number;

  private readonly pending = new Map<string, PendingCheck[]>();
  private flushScheduled = false;
  private activeBatches = 0;
  private readonly batchWaiters: Array<() => void> = [];
  /** Per-number last failed attempt (covers numbers with no store row yet). */
  private readonly attemptCooldownUntil = new Map<string, number>();
  private consecutiveBatchFailures = 0;
  private circuitOpenUntil = 0;
  private circuitCooldown = 0;

  private liveChecks = 0;
  private liveBatches = 0;
  private cacheHits = 0;
  private cacheMisses = 0;
  private unknowns = 0;
  private probeFailures = 0;

  constructor(private readonly deps: WhatsAppVerificationDeps) {
    this.now = deps.now ?? Date.now;
    this.maxBatchSize = Math.max(1, Math.min(100, deps.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE));
    this.maxConcurrentBatches = Math.max(1, Math.min(8, deps.maxConcurrentBatches ?? DEFAULT_MAX_CONCURRENT_BATCHES));
    this.attemptCooldownMs = Math.max(0, deps.attemptCooldownMs ?? DEFAULT_ATTEMPT_COOLDOWN_MS);
    this.circuitFailureThreshold = Math.max(1, deps.circuitFailureThreshold ?? DEFAULT_CIRCUIT_FAILURE_THRESHOLD);
    this.circuitCooldownMs = Math.max(1_000, deps.circuitCooldownMs ?? DEFAULT_CIRCUIT_COOLDOWN_MS);
    this.circuitCooldown = this.circuitCooldownMs;
  }

  get supported(): boolean {
    return this.deps.probe !== undefined;
  }

  get enabled(): boolean {
    return this.deps.config().enabled;
  }

  /**
   * The send-gate decision for one chat. Blocks only on a proven
   * `not_on_whatsapp`; every other outcome lets the send proceed.
   */
  async check(chatId: string, options: { force?: boolean; source?: VerificationSource } = {}): Promise<VerificationDecision> {
    const decisions = await this.verifyMany([chatId], options);
    const decision = decisions.get(chatId);
    if (!decision) throw new Error(`Verification decision missing for ${chatId}`);
    return decision;
  }

  /**
   * Batch form for broadcast/import preflight: cache and history resolve
   * locally, live checks coalesce into rate-guarded transport batches.
   * The returned map is keyed by the chat ids as passed in.
   */
  async verifyMany(
    chatIds: readonly string[],
    options: { force?: boolean; source?: VerificationSource } = {},
  ): Promise<Map<string, VerificationDecision>> {
    const now = this.now();
    const config = this.deps.config();
    const decisions = new Map<string, VerificationDecision>();
    const liveWaiters: Array<Promise<void>> = [];

    for (const chatId of chatIds) {
      if (decisions.has(chatId)) continue;
      const target = this.resolveTarget(chatId);
      if (!target) {
        decisions.set(chatId, { chatId, status: 'unknown', source: 'not_applicable' });
        continue;
      }
      if (!config.enabled) {
        decisions.set(chatId, { chatId, phoneDigits: target.phoneDigits, status: 'unknown', source: 'disabled' });
        continue;
      }
      const cached = this.deps.store.getByDigits(target.phoneDigits);
      if (cached && cached.expiresAt > now && !options.force) {
        this.cacheHits++;
        decisions.set(chatId, this.decisionFromRecord(chatId, cached, 'cache'));
        continue;
      }
      if (!cached && this.deps.hasInboundHistory?.(target.chatId)) {
        const recorded = this.deps.store.recordProvenReachable({
          phoneDigits: target.phoneDigits,
          chatId: target.chatId,
          source: 'inbound',
          now,
          expiresAt: now + config.positiveTtlMs,
        });
        if (recorded) {
          this.emitTransition(recorded.record, recorded.previousStatus, recorded.transitioned);
          decisions.set(chatId, this.decisionFromRecord(chatId, recorded.record, 'inbound_history'));
          continue;
        }
      }
      this.cacheMisses++;
      if (!this.deps.probe) {
        this.unknowns++;
        decisions.set(chatId, {
          chatId, phoneDigits: target.phoneDigits, status: 'unknown', source: 'unsupported',
          ...(cached ? { previousStatus: cached.status, checkedAt: cached.checkedAt, expiresAt: cached.expiresAt } : {}),
        });
        continue;
      }
      if (!options.force && this.inAttemptCooldown(target.phoneDigits, cached, now)) {
        this.unknowns++;
        decisions.set(chatId, {
          chatId, phoneDigits: target.phoneDigits, status: 'unknown', source: 'fail_safe',
          ...(cached ? { previousStatus: cached.status, checkedAt: cached.checkedAt, expiresAt: cached.expiresAt } : {}),
        });
        continue;
      }
      liveWaiters.push(new Promise<void>((resolve) => {
        const entry: PendingCheck = {
          phoneDigits: target.phoneDigits,
          chatId: target.chatId,
          force: options.force === true,
          source: options.source ?? 'onwhatsapp',
          resolve: (decision) => {
            decisions.set(chatId, { ...decision, chatId });
            resolve();
          },
        };
        const queue = this.pending.get(target.phoneDigits);
        if (queue) queue.push(entry);
        else this.pending.set(target.phoneDigits, [entry]);
        this.scheduleFlush();
      }));
    }

    await Promise.all(liveWaiters);
    return decisions;
  }

  /** Operator recheck: bypasses the cache and the attempt cooldown, still rate-guarded. */
  async recheck(chatId: string): Promise<VerificationDecision> {
    return this.check(chatId, { force: true, source: 'manual' });
  }

  /** The service clock, so operator surfaces judge freshness on the same time base as the gate. */
  nowMs(): number {
    return this.now();
  }

  /** The cached verdict for operator surfaces, without triggering a live check. */
  peek(chatId: string): VerificationRecord | undefined {
    const target = this.resolveTarget(chatId);
    return target ? this.deps.store.getByDigits(target.phoneDigits) : undefined;
  }

  recordInbound(chatId: string): void {
    this.recordProven(chatId, 'inbound');
  }

  recordSendAccepted(chatId: string): void {
    this.recordProven(chatId, 'send_accepted');
  }

  recordReceipt(chatId: string): void {
    this.recordProven(chatId, 'send_receipt');
  }

  /** Number-change signal: the next check for this chat re-verifies from scratch. */
  invalidate(chatId: string): boolean {
    const digits = canonicalizePhoneDigits(chatId);
    if (digits) {
      this.attemptCooldownUntil.delete(digits);
      return this.deps.store.invalidate(digits);
    }
    const byLid = this.deps.store.getByLid(chatId.trim());
    return byLid ? this.deps.store.invalidate(byLid.phoneDigits) : false;
  }

  stats(): VerificationRuntimeStats {
    const now = this.now();
    return {
      supported: this.supported,
      enabled: this.enabled,
      liveChecks: this.liveChecks,
      liveBatches: this.liveBatches,
      cacheHits: this.cacheHits,
      cacheMisses: this.cacheMisses,
      unknowns: this.unknowns,
      probeFailures: this.probeFailures,
      circuitOpen: now < this.circuitOpenUntil,
      store: this.deps.store.stats(now),
    };
  }

  list(filter: Parameters<WhatsAppVerificationStore['list']>[0] = {}): ReturnType<WhatsAppVerificationStore['list']> {
    return this.deps.store.list(filter);
  }

  private recordProven(chatId: string, source: 'inbound' | 'send_accepted' | 'send_receipt'): void {
    if (!this.enabled) return;
    const target = this.resolveTarget(chatId);
    if (!target) return;
    try {
      const now = this.now();
      const recorded = this.deps.store.recordProvenReachable({
        phoneDigits: target.phoneDigits,
        chatId: target.chatId,
        source,
        now,
        expiresAt: now + this.deps.config().positiveTtlMs,
      });
      if (recorded) this.emitTransition(recorded.record, recorded.previousStatus, recorded.transitioned);
    } catch (err) {
      logEvent('warn', 'whatsapp_verification_record_failed', { chat: hashChatId(chatId), error: describeError(err) });
    }
  }

  /**
   * Resolves a chat id to the phone identity to verify: canonical phone
   * chats directly, LID chats through a captured LID mapping. Groups,
   * broadcasts, newsletters and service chats are not verifiable.
   */
  private resolveTarget(chatId: string): { phoneDigits: string; chatId: string } | undefined {
    const normalized = normalizePhoneToChatId(chatId);
    if (normalized?.phone) {
      const digits = canonicalizePhoneDigits(normalized.chatId);
      return digits ? { phoneDigits: digits, chatId: normalized.chatId } : undefined;
    }
    const trimmed = chatId.trim();
    if (trimmed.endsWith('@lid')) {
      const byLid = this.deps.store.getByLid(trimmed);
      if (byLid) return { phoneDigits: byLid.phoneDigits, chatId: byLid.chatId };
    }
    return undefined;
  }

  private decisionFromRecord(chatId: string, record: VerificationRecord, source: VerificationDecisionSource): VerificationDecision {
    return {
      chatId,
      phoneDigits: record.phoneDigits,
      status: record.status,
      source,
      ...(record.lidJid ? { lidJid: record.lidJid } : {}),
      checkedAt: record.checkedAt,
      expiresAt: record.expiresAt,
    };
  }

  private inAttemptCooldown(phoneDigits: string, cached: VerificationRecord | undefined, now: number): boolean {
    if (now < this.circuitOpenUntil) return true;
    const until = this.attemptCooldownUntil.get(phoneDigits);
    if (until !== undefined && now < until) return true;
    return cached !== undefined
      && cached.consecutiveFailures > 0
      && cached.lastAttemptAt !== undefined
      && now - cached.lastAttemptAt < this.attemptCooldownMs;
  }

  private scheduleFlush(): void {
    if (this.flushScheduled) return;
    this.flushScheduled = true;
    queueMicrotask(() => {
      this.flushScheduled = false;
      void this.flush();
    });
  }

  private async flush(): Promise<void> {
    while (this.pending.size > 0) {
      const batch: PendingCheck[][] = [];
      for (const [digits, queue] of this.pending) {
        batch.push(queue);
        this.pending.delete(digits);
        if (batch.length >= this.maxBatchSize) break;
      }
      await this.runBatch(batch);
    }
  }

  private async acquireBatchSlot(): Promise<void> {
    if (this.activeBatches < this.maxConcurrentBatches) {
      this.activeBatches++;
      return;
    }
    await new Promise<void>((resolve) => { this.batchWaiters.push(resolve); });
    this.activeBatches++;
  }

  private releaseBatchSlot(): void {
    this.activeBatches--;
    const next = this.batchWaiters.shift();
    if (next) next();
  }

  private async runBatch(batch: PendingCheck[][]): Promise<void> {
    const probe = this.deps.probe;
    const now = this.now();
    if (!probe || now < this.circuitOpenUntil) {
      for (const queue of batch) {
        for (const entry of queue) {
          this.unknowns++;
          entry.resolve(this.failSafeDecision(entry));
        }
      }
      return;
    }
    await this.acquireBatchSlot();
    try {
      const digitsList = batch.map((queue) => {
        const first = queue[0];
        if (!first) throw new Error('Empty verification batch entry');
        return first.phoneDigits;
      });
      this.liveBatches++;
      this.liveChecks += digitsList.length;
      let results: ReadonlyMap<string, VerificationProbeResult>;
      try {
        results = await probe.verifyBatch(digitsList);
      } catch (err) {
        this.onBatchFailure(batch, err);
        return;
      }
      this.consecutiveBatchFailures = 0;
      this.circuitCooldown = this.circuitCooldownMs;
      const checkedAt = this.now();
      const config = this.deps.config();
      for (const queue of batch) {
        const first = queue[0];
        if (!first) continue;
        const result = results.get(first.phoneDigits);
        const status: VerificationStatus = result?.exists ? 'on_whatsapp' : 'not_on_whatsapp';
        const stored = this.deps.store.upsertResult({
          phoneDigits: first.phoneDigits,
          chatId: first.chatId,
          status,
          ...(result?.lidJid ? { lidJid: result.lidJid } : {}),
          source: first.source,
          checkedAt,
          expiresAt: checkedAt + (status === 'on_whatsapp' ? config.positiveTtlMs : config.negativeTtlMs),
        });
        this.attemptCooldownUntil.delete(first.phoneDigits);
        if (result?.lidJid) this.captureLid(first.chatId, result.lidJid);
        this.emitTransition(stored.record, stored.previousStatus, stored.transitioned);
        const decision = this.decisionFromRecord(first.chatId, stored.record, 'live');
        for (const entry of queue) entry.resolve(decision);
      }
    } finally {
      this.releaseBatchSlot();
    }
  }

  private onBatchFailure(batch: PendingCheck[][], err: unknown): void {
    const now = this.now();
    this.probeFailures++;
    this.consecutiveBatchFailures++;
    if (this.consecutiveBatchFailures >= this.circuitFailureThreshold) {
      this.circuitOpenUntil = now + this.circuitCooldown;
      this.circuitCooldown = Math.min(MAX_CIRCUIT_COOLDOWN_MS, this.circuitCooldown * 2);
      logEvent('warn', 'whatsapp_verification_circuit_open', {
        failures: this.consecutiveBatchFailures,
        cooldownMs: this.circuitCooldown,
        error: describeError(err),
      });
    } else {
      logEvent('warn', 'whatsapp_verification_batch_failed', { error: describeError(err) });
    }
    const errorClass = errorClassOf(err);
    for (const queue of batch) {
      const first = queue[0];
      if (!first) continue;
      this.attemptCooldownUntil.set(first.phoneDigits, now + this.attemptCooldownMs);
      try {
        this.deps.store.recordAttemptFailure(first.phoneDigits, errorClass, now);
      } catch (storeErr) {
        logEvent('warn', 'whatsapp_verification_record_failed', { error: describeError(storeErr) });
      }
      for (const entry of queue) {
        this.unknowns++;
        entry.resolve(this.failSafeDecision(entry));
      }
    }
  }

  private failSafeDecision(entry: PendingCheck): VerificationDecision {
    const cached = this.deps.store.getByDigits(entry.phoneDigits);
    return {
      chatId: entry.chatId,
      phoneDigits: entry.phoneDigits,
      status: 'unknown',
      source: 'fail_safe',
      ...(cached ? { previousStatus: cached.status, checkedAt: cached.checkedAt, expiresAt: cached.expiresAt } : {}),
    };
  }

  private captureLid(phoneJid: string, lidJid: string): void {
    try {
      this.deps.captureLid?.(phoneJid, lidJid);
    } catch (err) {
      logEvent('warn', 'whatsapp_verification_lid_capture_failed', { chat: hashChatId(phoneJid), error: describeError(err) });
    }
  }

  private emitTransition(record: VerificationRecord, previousStatus: VerificationStatus | undefined, transitioned: boolean): void {
    if (!transitioned || !this.deps.emitCatalog) return;
    try {
      this.deps.emitCatalog(mapVerificationUpdated({
        chatId: record.chatId,
        status: record.status,
        ...(previousStatus ? { previousStatus } : {}),
        source: record.source,
        ...(record.lidJid ? { lidJid: record.lidJid } : {}),
        checkedAt: record.checkedAt,
        expiresAt: record.expiresAt,
      }));
    } catch (err) {
      logEvent('warn', 'catalog_event_emit_failed', { event: 'contact.verification_updated', error: describeError(err) });
    }
  }
}
