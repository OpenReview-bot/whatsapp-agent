import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { runMigrations } from '../persistence/sqlite/migrations';
import { describeError, logEvent } from '../observability/safe-log';
import type { SendIntentInput } from './send-ledger';

/**
 * #257: account-level outbound budget for Baileys numbers.
 *
 * One shared gate consulted before agent-initiated sends dispatch, so
 * broadcasts, executive sends and MCP initiation all count against the same
 * per-number budget. Customer replies are never gated — ban risk
 * concentrates in initiation — but they are counted separately so the
 * number-health read model stays truthful.
 *
 * The gate is inert until the owner enables it: with `enabled: false` every
 * admission is allowed and dispatch behavior is unchanged.
 */

export type OutboundSendClass = 'reply' | 'initiated';
export type OutboundWindow = 'minute' | 'hour' | 'day';
export type OutboundSignalKind = 'opt_out' | 'disconnect' | 'restriction';
export type OutboundPauseReason =
  | 'manual'
  | 'opt_out_spike'
  | 'disconnect_spike'
  | 'restriction'
  | 'low_reply_rate';

export interface OutboundPolicy {
  /** Master switch; false keeps dispatch exactly as before #257. */
  enabled: boolean;
  /** Initiated-send budgets per rolling window (per transport account). */
  perMinute: number;
  perHour: number;
  perDay: number;
  /** New numbers ramp from `warmupStartFraction` of the budget to the full budget. */
  warmupEnabled: boolean;
  warmupDays: number;
  warmupStartFraction: number;
  /** When false, initiated sends require prior inbound history or explicit opt-in. */
  allowColdOutreach: boolean;
  /** Pause proactive sends automatically on ban-risk signals. */
  autoPauseEnabled: boolean;
  optOutSpikeThreshold: number;
  optOutSpikeWindowMs: number;
  disconnectThreshold: number;
  disconnectWindowMs: number;
  /** Low-reply pause needs at least this many initiated chats in the window. */
  lowReplyMinSample: number;
  /** Pause when the share of initiated chats that replied drops below this. */
  lowReplyRateThreshold: number;
  lowReplyWindowMs: number;
}

export const DEFAULT_OUTBOUND_POLICY: OutboundPolicy = {
  enabled: false,
  perMinute: 30,
  perHour: 300,
  perDay: 1000,
  warmupEnabled: true,
  warmupDays: 14,
  warmupStartFraction: 0.1,
  allowColdOutreach: false,
  autoPauseEnabled: true,
  optOutSpikeThreshold: 5,
  optOutSpikeWindowMs: 3_600_000,
  disconnectThreshold: 4,
  disconnectWindowMs: 3_600_000,
  lowReplyMinSample: 20,
  lowReplyRateThreshold: 0.1,
  lowReplyWindowMs: 86_400_000,
};

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

const WINDOW_MS: Record<OutboundWindow, number> = {
  minute: MINUTE_MS,
  hour: HOUR_MS,
  day: DAY_MS,
};

export const BAILEYS_ACCOUNT_KEY = 'baileys:default';

/**
 * The transport account a send counts against. Meta sends carry their phone
 * number id and are governed by Meta's own messaging tiers, so the budget
 * records them but never gates them; everything else rides the paired
 * Baileys number.
 */
export function outboundAccountKey(intent: Pick<SendIntentInput, 'transportAccountId'>): string {
  return intent.transportAccountId ? `meta:${intent.transportAccountId}` : BAILEYS_ACCOUNT_KEY;
}

export const isMetaAccount = (accountKey: string): boolean => accountKey.startsWith('meta:');
/** #719: the account key Meta sends are recorded under, the same key `outboundAccountKey` derives from an intent. */
export const metaAccountKey = (phoneNumberId: string): string => `meta:${phoneNumberId}`;

/**
 * Reply vs initiated. An explicit `sendClass` from the caller wins; otherwise
 * a send anchored to an inbound message (reply target, answered ingress,
 * reply batch), an owner-approved draft, or a manual UI send is a reply.
 * Templates and unanchored automated sends are initiated.
 */
export function classifySendClass(
  intent: SendIntentInput & { batchId?: string },
): OutboundSendClass {
  if (intent.sendClass) return intent.sendClass;
  if (intent.actionKind === 'template') return 'initiated';
  // #499: a Status post is initiated on the number even though the owner
  // composes it in the UI; it answers no inbound message.
  if (intent.actionKind === 'status') return 'initiated';
  if (intent.replyToMessageId || intent.answeredIngress !== undefined || intent.batchId) return 'reply';
  if (intent.sourceKind === 'draft' || intent.sourceKind === 'ui') return 'reply';
  return 'initiated';
}

/** Fraction of the full budget a number of `ageDays` may use under the warm-up curve. */
export function warmupFraction(policy: OutboundPolicy, ageDays: number): number {
  if (!policy.warmupEnabled) return 1;
  const days = Math.max(1, policy.warmupDays);
  const start = Math.min(1, Math.max(0, policy.warmupStartFraction));
  if (ageDays >= days) return 1;
  if (ageDays <= 0) return start;
  return start + (1 - start) * (ageDays / days);
}

const effectiveBudget = (base: number, fraction: number): number =>
  base <= 0 ? 0 : Math.max(1, Math.floor(base * fraction));

export interface OutboundWindowCounts {
  initiatedMinute: number;
  initiatedHour: number;
  initiatedDay: number;
  replyDay: number;
}

export interface OutboundPauseState {
  accountKey: string;
  reason: OutboundPauseReason;
  pausedAt: number;
  pausedBy: string;
}

export interface OutboundHealth {
  accountKey: string;
  enabled: boolean;
  /** Meta numbers are governed by Meta messaging tiers, not this budget. */
  metaTierManagedExternally: boolean;
  paused: boolean;
  pauseReason?: OutboundPauseReason;
  pausedAt?: number;
  /** Days since the number was first seen (pairing/first dispatch). */
  accountAgeDays: number;
  warmupDay: number;
  warmupFraction: number;
  effectivePerMinute: number;
  effectivePerHour: number;
  effectivePerDay: number;
  usedMinute: number;
  usedHour: number;
  usedDay: number;
  repliesDay: number;
  remainingMinute: number;
  remainingHour: number;
  remainingDay: number;
  lastRefusal?: { reason: string; window?: OutboundWindow; at: number };
  heldCount: number;
  /** #719: Meta's own messaging tier beside this account's recorded sends; Meta accounts only. */
  metaTier?: OutboundMetaTierUsage;
  /**
   * #719: broadcast campaigns on this number over the low-reply window, lowest reply rate first,
   * so a low-reply pause can be traced to the campaign behind it. Absent without broadcast data.
   */
  campaignReplyRates?: OutboundCampaignReplyRate[];
}

export interface OutboundCampaignReplyRate {
  campaignId: string;
  name: string;
  initiatedChats: number;
  repliedChats: number;
}

/**
 * #719: the messaging tier Meta reports for a Cloud API number. Meta limits how many distinct
 * customers a number may start conversations with in a rolling 24 hours; the repo already reads
 * that tier from the phone health lookup. A failed lookup stays `unavailable`, never a silent tier.
 */
export interface OutboundMetaTierInput {
  state: 'reported' | 'not_reported' | 'unavailable';
  limit: { kind: 'tier'; perDay: number } | { kind: 'unlimited' } | null;
}

export interface OutboundMetaTierUsage {
  state: OutboundMetaTierInput['state'];
  /** Distinct customers per rolling 24 hours, when Meta reports a numbered tier. */
  limitPerDay: number | null;
  unlimited: boolean;
  /** Distinct chats this number started (initiated sends) in the last 24 hours, from the local ledger. */
  initiatedChatsDay: number;
  /** Limit minus initiated chats, when the limit is known and numbered. */
  remainingDay: number | null;
  /** True when local initiated chats reach 80% of the numbered tier. */
  nearLimit: boolean;
}

/** Share of the Meta tier at which the health view warns the owner. */
export const META_TIER_WARN_FRACTION = 0.8;

export function metaTierUsage(input: OutboundMetaTierInput | undefined, initiatedChatsDay: number): OutboundMetaTierUsage {
  const state = input?.state ?? 'unavailable';
  const limit = state === 'reported' ? input?.limit ?? null : null;
  const limitPerDay = limit?.kind === 'tier' ? limit.perDay : null;
  const remainingDay = limitPerDay === null ? null : Math.max(0, limitPerDay - initiatedChatsDay);
  return {
    state,
    limitPerDay,
    unlimited: limit?.kind === 'unlimited',
    initiatedChatsDay,
    remainingDay,
    nearLimit: limitPerDay !== null && limitPerDay > 0 && initiatedChatsDay >= limitPerDay * META_TIER_WARN_FRACTION,
  };
}

interface EventRow {
  recorded_at: number;
}

/**
 * Durable outbound counters beside the send ledger. One row per dispatched
 * intent (UNIQUE intent key), so a retry of the same intent can never
 * double-count, and rolling windows survive restarts.
 */
export class OutboundBudgetStore {
  constructor(private readonly db: Database) {
    runMigrations(db, 'memory.outbound_budget', [
      {
        version: 1,
        name: 'outbound-budget',
        up: (database) => {
          database.run(`
            CREATE TABLE IF NOT EXISTS outbound_accounts (
              account_key TEXT PRIMARY KEY,
              first_seen_at INTEGER NOT NULL
            )
          `);
          database.run(`
            CREATE TABLE IF NOT EXISTS outbound_events (
              id TEXT PRIMARY KEY,
              account_key TEXT NOT NULL,
              intent_key TEXT NOT NULL,
              chat_id TEXT NOT NULL,
              send_class TEXT NOT NULL,
              recorded_at INTEGER NOT NULL,
              UNIQUE(account_key, intent_key)
            )
          `);
          database.run('CREATE INDEX IF NOT EXISTS idx_outbound_events_window ON outbound_events(account_key, send_class, recorded_at)');
          database.run(`
            CREATE TABLE IF NOT EXISTS outbound_signals (
              id TEXT PRIMARY KEY,
              account_key TEXT NOT NULL,
              kind TEXT NOT NULL,
              chat_id TEXT,
              recorded_at INTEGER NOT NULL
            )
          `);
          database.run('CREATE INDEX IF NOT EXISTS idx_outbound_signals_window ON outbound_signals(account_key, kind, recorded_at)');
          database.run(`
            CREATE TABLE IF NOT EXISTS outbound_inbound_replies (
              id TEXT PRIMARY KEY,
              chat_id TEXT NOT NULL,
              recorded_at INTEGER NOT NULL
            )
          `);
          database.run('CREATE INDEX IF NOT EXISTS idx_outbound_replies_chat ON outbound_inbound_replies(chat_id, recorded_at)');
          database.run(`
            CREATE TABLE IF NOT EXISTS outbound_pause (
              account_key TEXT PRIMARY KEY,
              reason TEXT NOT NULL,
              paused_at INTEGER NOT NULL,
              paused_by TEXT NOT NULL
            )
          `);
          database.run(`
            CREATE TABLE IF NOT EXISTS outbound_refusals (
              id TEXT PRIMARY KEY,
              account_key TEXT NOT NULL,
              intent_key TEXT NOT NULL,
              reason TEXT NOT NULL,
              window_name TEXT,
              recorded_at INTEGER NOT NULL
            )
          `);
          database.run('CREATE INDEX IF NOT EXISTS idx_outbound_refusals_account ON outbound_refusals(account_key, recorded_at)');
        },
      },
    ]);
  }

  /** First-seen (pairing) anchor for warm-up age; the earliest observation wins. */
  noteAccountSeen(accountKey: string, at: number): void {
    this.db.prepare(`
      INSERT INTO outbound_accounts (account_key, first_seen_at) VALUES (?, ?)
      ON CONFLICT(account_key) DO UPDATE SET first_seen_at = MIN(first_seen_at, excluded.first_seen_at)
    `).run(accountKey, at);
  }

  accountFirstSeenAt(accountKey: string): number | undefined {
    const row = this.db.query<{ first_seen_at: number }, [string]>('SELECT first_seen_at FROM outbound_accounts WHERE account_key = ?')
      .get(accountKey);
    return row?.first_seen_at;
  }

  /** Record one dispatched send. Idempotent per intent key. Returns true when newly recorded. */
  recordDispatch(input: {
    accountKey: string;
    intentKey: string;
    chatId: string;
    sendClass: OutboundSendClass;
    now: number;
  }): boolean {
    this.noteAccountSeen(input.accountKey, input.now);
    const changed = this.db.prepare(`
      INSERT INTO outbound_events (id, account_key, intent_key, chat_id, send_class, recorded_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(account_key, intent_key) DO NOTHING
    `).run(randomUUID(), input.accountKey, input.intentKey, input.chatId, input.sendClass, input.now);
    return changed.changes === 1;
  }

  private countSince(accountKey: string, sendClass: OutboundSendClass, since: number, now: number): number {
    const row = this.db.query<{ n: number }, [string, string, number, number]>(`
      SELECT COUNT(*) AS n FROM outbound_events
      WHERE account_key = ? AND send_class = ? AND recorded_at > ? AND recorded_at <= ?
    `).get(accountKey, sendClass, since, now);
    return row?.n ?? 0;
  }

  windowCounts(accountKey: string, now: number): OutboundWindowCounts {
    return {
      initiatedMinute: this.countSince(accountKey, 'initiated', now - MINUTE_MS, now),
      initiatedHour: this.countSince(accountKey, 'initiated', now - HOUR_MS, now),
      initiatedDay: this.countSince(accountKey, 'initiated', now - DAY_MS, now),
      replyDay: this.countSince(accountKey, 'reply', now - DAY_MS, now),
    };
  }

  /** When the oldest send in a full window ages out, freeing one slot. */
  windowRefillAt(accountKey: string, window: OutboundWindow, budget: number, now: number): number {
    const span = WINDOW_MS[window];
    const rows = this.db.query<EventRow, [string, number, number]>(`
      SELECT recorded_at FROM outbound_events
      WHERE account_key = ? AND send_class = 'initiated' AND recorded_at > ? AND recorded_at <= ?
      ORDER BY recorded_at ASC
    `).all(accountKey, now - span, now);
    if (rows.length < budget) return now;
    const freeing = rows[rows.length - budget];
    return freeing ? freeing.recorded_at + span : now + span;
  }

  recordSignal(input: { accountKey: string; kind: OutboundSignalKind; chatId?: string; now: number }): void {
    this.db.prepare(`
      INSERT INTO outbound_signals (id, account_key, kind, chat_id, recorded_at) VALUES (?, ?, ?, ?, ?)
    `).run(randomUUID(), input.accountKey, input.kind, input.chatId ?? null, input.now);
  }

  signalCount(accountKey: string, kind: OutboundSignalKind, since: number, now: number): number {
    const row = this.db.query<{ n: number }, [string, string, number, number]>(`
      SELECT COUNT(*) AS n FROM outbound_signals
      WHERE account_key = ? AND kind = ? AND recorded_at > ? AND recorded_at <= ?
    `).get(accountKey, kind, since, now);
    return row?.n ?? 0;
  }

  recordInboundReply(chatId: string, now: number): void {
    this.db.prepare('INSERT INTO outbound_inbound_replies (id, chat_id, recorded_at) VALUES (?, ?, ?)')
      .run(randomUUID(), chatId, now);
  }

  /** #719: distinct chats this account started in the window (Meta counts customers, not messages). */
  initiatedChatCount(accountKey: string, since: number, now: number): number {
    const row = this.db.query<{ n: number }, [string, number, number]>(`
      SELECT COUNT(DISTINCT chat_id) AS n FROM outbound_events
      WHERE account_key = ? AND send_class = 'initiated' AND recorded_at > ? AND recorded_at <= ?
    `).get(accountKey, since, now);
    return row?.n ?? 0;
  }

  /** Initiated chats in the window and how many of them replied inside it. */
  replyRate(accountKey: string, since: number, now: number): { initiatedChats: number; repliedChats: number } {
    const initiated = this.db.query<{ n: number }, [string, number, number]>(`
      SELECT COUNT(DISTINCT chat_id) AS n FROM outbound_events
      WHERE account_key = ? AND send_class = 'initiated' AND recorded_at > ? AND recorded_at <= ?
    `).get(accountKey, since, now);
    const replied = this.db.query<{ n: number }, [string, number, number, number]>(`
      SELECT COUNT(DISTINCT e.chat_id) AS n FROM outbound_events e
      WHERE e.account_key = ? AND e.send_class = 'initiated' AND e.recorded_at > ? AND e.recorded_at <= ?
        AND EXISTS (
          SELECT 1 FROM outbound_inbound_replies r
          WHERE r.chat_id = e.chat_id AND r.recorded_at >= e.recorded_at AND r.recorded_at <= ?
        )
    `).get(accountKey, since, now, now);
    return { initiatedChats: initiated?.n ?? 0, repliedChats: replied?.n ?? 0 };
  }

  pauseState(accountKey: string): OutboundPauseState | undefined {
    const row = this.db.query<{ account_key: string; reason: OutboundPauseReason; paused_at: number; paused_by: string }, [string]>('SELECT account_key, reason, paused_at, paused_by FROM outbound_pause WHERE account_key = ?')
      .get(accountKey);
    if (!row) return undefined;
    return { accountKey: row.account_key, reason: row.reason, pausedAt: row.paused_at, pausedBy: row.paused_by };
  }

  setPause(accountKey: string, reason: OutboundPauseReason, by: string, now: number): boolean {
    const changed = this.db.prepare(`
      INSERT INTO outbound_pause (account_key, reason, paused_at, paused_by) VALUES (?, ?, ?, ?)
      ON CONFLICT(account_key) DO NOTHING
    `).run(accountKey, reason, now, by);
    return changed.changes === 1;
  }

  clearPause(accountKey: string): boolean {
    return this.db.prepare('DELETE FROM outbound_pause WHERE account_key = ?').run(accountKey).changes === 1;
  }

  recordRefusal(input: {
    accountKey: string;
    intentKey: string;
    reason: string;
    window?: OutboundWindow;
    now: number;
  }): void {
    this.db.prepare(`
      INSERT INTO outbound_refusals (id, account_key, intent_key, reason, window_name, recorded_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(randomUUID(), input.accountKey, input.intentKey, input.reason, input.window ?? null, input.now);
  }

  lastRefusal(accountKey: string): { reason: string; window?: OutboundWindow; at: number } | undefined {
    const row = this.db.query<{ reason: string; window_name: OutboundWindow | null; recorded_at: number }, [string]>(`
      SELECT reason, window_name, recorded_at FROM outbound_refusals
      WHERE account_key = ? ORDER BY recorded_at DESC LIMIT 1
    `).get(accountKey);
    if (!row) return undefined;
    return { reason: row.reason, window: row.window_name ?? undefined, at: row.recorded_at };
  }

  refusalCountSince(accountKey: string, since: number): number {
    const row = this.db.query<{ n: number }, [string, number]>(`
      SELECT COUNT(*) AS n FROM outbound_refusals WHERE account_key = ? AND recorded_at > ?
    `).get(accountKey, since);
    return row?.n ?? 0;
  }
}

export type OutboundAdmission =
  | { decision: 'allow' }
  | { decision: 'hold'; reason: 'outbound_budget_exceeded' | 'outbound_paused'; window?: OutboundWindow; retryAt: number }
  | { decision: 'refuse'; reason: 'outbound_ineligible_cold' };

export interface OutboundAdmitInput {
  accountKey: string;
  intentKey: string;
  chatId: string;
  sendClass: OutboundSendClass;
  /** Explicit opt-in evidence carried by the intent itself (e.g. template consent). */
  optedIn?: boolean;
  now?: number;
}

export interface OutboundGateDeps {
  store: OutboundBudgetStore;
  policy: () => OutboundPolicy;
  hasPriorInbound?: (chatId: string) => boolean;
  hasOptIn?: (chatId: string) => boolean;
  emitCatalog?: (event: 'budget.exhausted' | 'outbound.paused' | 'outbound.resumed', data: Record<string, unknown>) => void;
  /**
   * #719: chats the gate never holds or budgets, such as the owner's own
   * number. A pause alert to the owner must reach them while the pause it
   * reports is in force.
   */
  exemptChat?: (chatId: string) => boolean;
  /** #719: per-campaign reply rates for an account over a window, lowest rate first. */
  campaignReplyRates?: (accountKey: string, since: number, now: number) => OutboundCampaignReplyRate[];
  now?: () => number;
}

/**
 * The shared outbound policy check. `admit` runs before dispatch of an
 * initiated send; `recordDispatch` runs once the transport accepted it.
 * Budget and pause holds are transient — the send stays queued and resumes
 * when the window refills or the owner resumes — while a cold-eligibility
 * refusal is terminal with its reason recorded.
 */
export class OutboundGate {
  constructor(private readonly deps: OutboundGateDeps) {}

  private now(input?: number): number {
    return input ?? this.deps.now?.() ?? Date.now();
  }

  private emit(event: 'budget.exhausted' | 'outbound.paused' | 'outbound.resumed', data: Record<string, unknown>): void {
    try {
      this.deps.emitCatalog?.(event, data);
    } catch (err) {
      logEvent('warn', 'catalog_event_emit_failed', { event, error: describeError(err) });
    }
  }

  admit(input: OutboundAdmitInput): OutboundAdmission {
    const policy = this.deps.policy();
    if (!policy.enabled || input.sendClass === 'reply' || isMetaAccount(input.accountKey) ||
        this.deps.exemptChat?.(input.chatId) === true) {
      return { decision: 'allow' };
    }
    const now = this.now(input.now);
    const store = this.deps.store;

    const pause = store.pauseState(input.accountKey);
    if (pause) {
      store.recordRefusal({ accountKey: input.accountKey, intentKey: input.intentKey, reason: 'outbound_paused', now });
      return { decision: 'hold', reason: 'outbound_paused', retryAt: now + MINUTE_MS };
    }

    if (!policy.allowColdOutreach && !input.optedIn) {
      const eligible = (this.deps.hasPriorInbound?.(input.chatId) ?? false) ||
        (this.deps.hasOptIn?.(input.chatId) ?? false);
      if (!eligible) {
        store.recordRefusal({ accountKey: input.accountKey, intentKey: input.intentKey, reason: 'outbound_ineligible_cold', now });
        return { decision: 'refuse', reason: 'outbound_ineligible_cold' };
      }
    }

    const health = this.health(input.accountKey, now);
    const windows: Array<{ window: OutboundWindow; used: number; budget: number }> = [
      { window: 'minute', used: health.usedMinute, budget: health.effectivePerMinute },
      { window: 'hour', used: health.usedHour, budget: health.effectivePerHour },
      { window: 'day', used: health.usedDay, budget: health.effectivePerDay },
    ];
    for (const entry of windows) {
      if (entry.used >= entry.budget) {
        const retryAt = store.windowRefillAt(input.accountKey, entry.window, entry.budget, now);
        store.recordRefusal({
          accountKey: input.accountKey, intentKey: input.intentKey,
          reason: 'outbound_budget_exceeded', window: entry.window, now,
        });
        this.emit('budget.exhausted', {
          accountKey: input.accountKey, window: entry.window,
          used: entry.used, budget: entry.budget, retryAt,
        });
        return { decision: 'hold', reason: 'outbound_budget_exceeded', window: entry.window, retryAt };
      }
    }
    return { decision: 'allow' };
  }

  recordDispatch(input: OutboundAdmitInput): void {
    const now = this.now(input.now);
    this.deps.store.recordDispatch({
      accountKey: input.accountKey, intentKey: input.intentKey,
      chatId: input.chatId, sendClass: input.sendClass, now,
    });
  }

  recordInboundReply(chatId: string, now?: number): void {
    this.deps.store.recordInboundReply(chatId, this.now(now));
  }

  /** Feed a ban-risk signal; crossing a threshold auto-pauses proactive sends. */
  recordSignal(input: { accountKey: string; kind: OutboundSignalKind; chatId?: string; now?: number }): void {
    const now = this.now(input.now);
    this.deps.store.recordSignal({ ...input, now });
    this.evaluateSignals(input.accountKey, now);
  }

  /** Re-evaluate every auto-pause rule (signal spikes and low reply rate). */
  evaluateSignals(accountKey: string, now?: number): void {
    const policy = this.deps.policy();
    if (!policy.enabled || !policy.autoPauseEnabled || isMetaAccount(accountKey)) return;
    const at = this.now(now);
    const store = this.deps.store;
    if (store.pauseState(accountKey)) return;
    if (store.signalCount(accountKey, 'restriction', at - policy.disconnectWindowMs, at) > 0) {
      this.pause(accountKey, 'restriction', 'auto', at);
      return;
    }
    if (store.signalCount(accountKey, 'opt_out', at - policy.optOutSpikeWindowMs, at) >= policy.optOutSpikeThreshold) {
      this.pause(accountKey, 'opt_out_spike', 'auto', at);
      return;
    }
    if (store.signalCount(accountKey, 'disconnect', at - policy.disconnectWindowMs, at) >= policy.disconnectThreshold) {
      this.pause(accountKey, 'disconnect_spike', 'auto', at);
      return;
    }
    const rate = store.replyRate(accountKey, at - policy.lowReplyWindowMs, at);
    if (rate.initiatedChats >= policy.lowReplyMinSample &&
        rate.repliedChats / rate.initiatedChats < policy.lowReplyRateThreshold) {
      this.pause(accountKey, 'low_reply_rate', 'auto', at);
    }
  }

  pause(accountKey: string, reason: OutboundPauseReason, by: string, now?: number): boolean {
    const at = this.now(now);
    const created = this.deps.store.setPause(accountKey, reason, by, at);
    if (created) {
      this.emit('outbound.paused', { accountKey, reason, pausedBy: by, pausedAt: at });
      logEvent('warn', 'outbound_paused', { accountKey, reason });
    }
    return created;
  }

  resume(accountKey: string, by: string, now?: number): boolean {
    const at = this.now(now);
    const cleared = this.deps.store.clearPause(accountKey);
    if (cleared) {
      this.emit('outbound.resumed', { accountKey, resumedBy: by, resumedAt: at });
      logEvent('info', 'outbound_resumed', { accountKey });
    }
    return cleared;
  }

  /**
   * #719: `metaTier` is Meta's reported tier for this number. It is only read for a Meta account,
   * whose sends this gate records but never budgets.
   */
  health(accountKey: string, now?: number, metaTier?: OutboundMetaTierInput): OutboundHealth {
    const policy = this.deps.policy();
    const at = this.now(now);
    const store = this.deps.store;
    const firstSeen = store.accountFirstSeenAt(accountKey);
    const ageDays = firstSeen === undefined ? 0 : Math.max(0, Math.floor((at - firstSeen) / DAY_MS));
    const fraction = isMetaAccount(accountKey) ? 1 : warmupFraction(policy, ageDays);
    const counts = store.windowCounts(accountKey, at);
    const effectivePerMinute = effectiveBudget(policy.perMinute, fraction);
    const effectivePerHour = effectiveBudget(policy.perHour, fraction);
    const effectivePerDay = effectiveBudget(policy.perDay, fraction);
    const pause = store.pauseState(accountKey);
    return {
      accountKey,
      enabled: policy.enabled,
      metaTierManagedExternally: isMetaAccount(accountKey),
      paused: Boolean(pause),
      pauseReason: pause?.reason,
      pausedAt: pause?.pausedAt,
      accountAgeDays: ageDays,
      warmupDay: Math.min(ageDays, Math.max(1, policy.warmupDays)),
      warmupFraction: fraction,
      effectivePerMinute,
      effectivePerHour,
      effectivePerDay,
      usedMinute: counts.initiatedMinute,
      usedHour: counts.initiatedHour,
      usedDay: counts.initiatedDay,
      repliesDay: counts.replyDay,
      remainingMinute: Math.max(0, effectivePerMinute - counts.initiatedMinute),
      remainingHour: Math.max(0, effectivePerHour - counts.initiatedHour),
      remainingDay: Math.max(0, effectivePerDay - counts.initiatedDay),
      lastRefusal: store.lastRefusal(accountKey),
      heldCount: store.refusalCountSince(accountKey, at - DAY_MS),
      ...(isMetaAccount(accountKey)
        ? { metaTier: metaTierUsage(metaTier, store.initiatedChatCount(accountKey, at - DAY_MS, at)) }
        : {}),
      ...(this.deps.campaignReplyRates
        ? { campaignReplyRates: this.deps.campaignReplyRates(accountKey, at - policy.lowReplyWindowMs, at) }
        : {}),
    };
  }
}

/** Persona settings → gate policy. Absent fields keep the conservative defaults. */
export function outboundPolicyFromPersona(persona: {
  outboundGateEnabled?: boolean;
  outboundPerMinute?: number;
  outboundPerHour?: number;
  outboundPerDay?: number;
  outboundWarmupEnabled?: boolean;
  outboundWarmupDays?: number;
  outboundWarmupStartPercent?: number;
  outboundAllowColdOutreach?: boolean;
  outboundAutoPauseEnabled?: boolean;
  outboundOptOutSpikeThreshold?: number;
  outboundDisconnectThreshold?: number;
  outboundLowReplyMinSample?: number;
  outboundLowReplyRatePercent?: number;
}): OutboundPolicy {
  return {
    ...DEFAULT_OUTBOUND_POLICY,
    enabled: persona.outboundGateEnabled === true,
    perMinute: persona.outboundPerMinute ?? DEFAULT_OUTBOUND_POLICY.perMinute,
    perHour: persona.outboundPerHour ?? DEFAULT_OUTBOUND_POLICY.perHour,
    perDay: persona.outboundPerDay ?? DEFAULT_OUTBOUND_POLICY.perDay,
    warmupEnabled: persona.outboundWarmupEnabled !== false,
    warmupDays: persona.outboundWarmupDays ?? DEFAULT_OUTBOUND_POLICY.warmupDays,
    warmupStartFraction: (persona.outboundWarmupStartPercent ?? DEFAULT_OUTBOUND_POLICY.warmupStartFraction * 100) / 100,
    allowColdOutreach: persona.outboundAllowColdOutreach === true,
    autoPauseEnabled: persona.outboundAutoPauseEnabled !== false,
    optOutSpikeThreshold: persona.outboundOptOutSpikeThreshold ?? DEFAULT_OUTBOUND_POLICY.optOutSpikeThreshold,
    disconnectThreshold: persona.outboundDisconnectThreshold ?? DEFAULT_OUTBOUND_POLICY.disconnectThreshold,
    lowReplyMinSample: persona.outboundLowReplyMinSample ?? DEFAULT_OUTBOUND_POLICY.lowReplyMinSample,
    lowReplyRateThreshold: (persona.outboundLowReplyRatePercent ?? DEFAULT_OUTBOUND_POLICY.lowReplyRateThreshold * 100) / 100,
  };
}
