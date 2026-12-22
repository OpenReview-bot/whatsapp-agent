/**
 * #625: dossier fact re-extraction after message edits/deletes (#495).
 *
 * A dossier fact extracted from a message the customer later corrects must
 * not keep asserting the retracted text. This service is the correction
 * sink for the dossier:
 *
 * 1. Synchronously (fail-safe): the store stales/retracts affected records
 *    and enterprise memories sourced from the corrected message retract, so
 *    no later model turn can inject the superseded fact as current truth.
 * 2. Asynchronously: a bounded, coalesced re-extraction re-runs the existing
 *    extraction machinery over the corrected window (current stored truth
 *    only — superseded text never reaches the extractor) and resolves the
 *    stale records: reactivated, superseded, or retracted.
 *
 * Edit storms coalesce per chat into one extractor run; extractor failures
 * retry a bounded number of times and then leave facts stale (excluded
 * from context) rather than guessing. Every transition is audited in the
 * store (`dossier_fact_audit`) and surfaced through the #492 catalog
 * (`dossier.fact_retracted` / `dossier.fact_reextracted`, ids/counts only)
 * and the internal `dossier_updated` SSE event.
 *
 * Composition with #627 (#495): `correctionSideEffects` in `src/index.ts`
 * calls `handleCorrection` after the store applied the correction, so the
 * service reads corrected store truth directly (the event-text override is
 * a no-op safeguard for windows read mid-flight).
 */
import type { MemoryStore } from './memory-store';
import type { ChatMessage } from './types';
import {
  mapDossierFactReextracted,
  mapDossierFactRetracted,
  type CatalogEmission,
} from './event-catalog';
import { describeErrorDetail, hashChatId, logEvent } from '../observability/safe-log';

export interface DossierExtractionInput {
  chatId: string;
  /** Corrected live window: deleted messages excluded, edits applied. */
  messages: ChatMessage[];
  triggerMessageIds: string[];
}

export interface DossierExtractionResult {
  facts: Array<{ text: string; sourceMessageIds?: string[] }>;
  commitments: Array<{ text: string; sourceMessageIds?: string[] }>;
}

export type DossierExtractor = (input: DossierExtractionInput) => Promise<DossierExtractionResult>;

export interface DossierCorrectionEvent {
  chatId: string;
  messageId: string;
  kind: 'edit' | 'delete';
  /** Corrected text for edits (from #627's event/store contract). */
  correctedText?: string;
  /** Historical repairs fix stored truth silently: no catalog emission. */
  historical?: boolean;
  at?: number;
}

export interface DossierReextractionDeps {
  memoryStore: MemoryStore;
  /** Production wiring: ModeratorAgent.extractDossierFacts. Absent = facts stay stale. */
  extract?: DossierExtractor;
  emitCatalog?: (emission: CatalogEmission) => void;
  broadcast?: (event: 'dossier_updated', data: Record<string, unknown>) => void;
  now?: () => number;
  debounceMs?: number;
  maxAttempts?: number;
  windowSize?: number;
  /** Test seam for the debounce timer. */
  schedule?: (fn: () => void, ms: number) => unknown;
}

interface PendingChat {
  triggers: Set<string>;
  /** messageId -> corrected text, or null for a delete tombstone. */
  overrides: Map<string, string | null>;
  attempts: number;
  timer?: unknown;
  running?: Promise<void>;
}

const DEFAULT_DEBOUNCE_MS = 1500;
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_WINDOW_SIZE = 50;

export class DossierReextractionService {
  private readonly memoryStore: MemoryStore;
  private readonly extract?: DossierExtractor;
  private readonly emitCatalog?: (emission: CatalogEmission) => void;
  private readonly broadcast?: (event: 'dossier_updated', data: Record<string, unknown>) => void;
  private readonly now: () => number;
  private readonly debounceMs: number;
  private readonly maxAttempts: number;
  private readonly windowSize: number;
  private readonly schedule: (fn: () => void, ms: number) => unknown;
  private readonly pending = new Map<string, PendingChat>();

  constructor(deps: DossierReextractionDeps) {
    this.memoryStore = deps.memoryStore;
    this.extract = deps.extract;
    this.emitCatalog = deps.emitCatalog;
    this.broadcast = deps.broadcast;
    this.now = deps.now ?? Date.now;
    this.debounceMs = deps.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    this.maxAttempts = Math.max(1, deps.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
    this.windowSize = Math.max(1, deps.windowSize ?? DEFAULT_WINDOW_SIZE);
    this.schedule = deps.schedule ?? ((fn, ms) => {
      const timer = setTimeout(fn, ms);
      timer.unref?.();
      return timer;
    });
  }

  /**
   * Apply one correction event: stale/retract synchronously, retract
   * enterprise memories sourced from the message, then schedule the
   * coalesced re-extraction. Returns the store outcome for the caller.
   */
  handleCorrection(event: DossierCorrectionEvent) {
    const at = event.at ?? this.now();
    const outcome = this.memoryStore.applyDossierCorrection(event.chatId, event.messageId, event.kind, at);
    const retractedMemories = this.memoryStore.retractEnterpriseMemoriesBySource(
      event.chatId, event.messageId,
      event.kind === 'delete' ? 'source message deleted (#625)' : 'source message edited (#625)',
      at,
    );
    if (outcome.changed || retractedMemories.memories > 0) {
      logEvent('info', 'dossier_correction_applied', {
        chat: hashChatId(event.chatId),
        kind: event.kind,
        staled: outcome.staled.length,
        retracted: outcome.retracted.length,
        surviving: outcome.surviving.length,
        memoriesRetracted: retractedMemories.memories,
      });
    }
    if (!event.historical) {
      for (const { kind, record } of outcome.retracted) {
        this.emitCatalog?.(mapDossierFactRetracted({
          chatId: event.chatId, recordId: record.id, kind,
          reason: record.retractReason ?? 'source_deleted', sourceMessageId: event.messageId,
        }));
      }
    }
    if (outcome.changed) this.broadcastDossier(event.chatId);
    if (outcome.staled.length > 0 || outcome.retracted.length > 0) {
      this.queue(event.chatId, event.messageId, event.kind === 'delete' ? null : event.correctedText);
    }
    return outcome;
  }

  /** Operator-triggered re-extraction for one chat (API/MCP parity surface). */
  requestReextraction(chatId: string, triggerMessageIds: string[] = []): void {
    const state = this.stateFor(chatId);
    for (const id of triggerMessageIds) state.triggers.add(id);
    this.arm(chatId);
  }

  pendingChats(): string[] {
    return [...this.pending.keys()];
  }

  /** Run pending re-extractions now (one chat, or all). Test/operator seam. */
  async flush(chatId?: string): Promise<void> {
    const targets = chatId ? [chatId] : [...this.pending.keys()];
    for (const target of targets) {
      const state = this.pending.get(target);
      if (!state) continue;
      if (state.running) await state.running;
      else await this.run(target);
    }
  }

  private stateFor(chatId: string): PendingChat {
    let state = this.pending.get(chatId);
    if (!state) {
      state = { triggers: new Set(), overrides: new Map(), attempts: 0 };
      this.pending.set(chatId, state);
    }
    return state;
  }

  private queue(chatId: string, messageId: string, correctedText: string | null | undefined): void {
    const state = this.stateFor(chatId);
    state.triggers.add(messageId);
    if (correctedText !== undefined) state.overrides.set(messageId, correctedText);
    this.arm(chatId);
  }

  private arm(chatId: string): void {
    const state = this.stateFor(chatId);
    state.timer = this.schedule(() => { void this.run(chatId); }, this.debounceMs);
  }

  private correctedWindow(chatId: string, state: PendingChat): ChatMessage[] {
    const messages = this.memoryStore.getMessages(chatId, this.windowSize);
    const live: ChatMessage[] = [];
    for (const message of messages) {
      if (message.deletedAt !== undefined) continue;
      const override = state.overrides.get(message.id);
      if (override === null) continue;
      live.push(override === undefined ? message : { ...message, text: override });
    }
    return live;
  }

  private async run(chatId: string): Promise<void> {
    const state = this.pending.get(chatId);
    if (!state || state.running) return;
    const runPromise = this.runOnce(chatId, state);
    state.running = runPromise;
    try {
      await runPromise;
    } finally {
      if (state.running === runPromise) state.running = undefined;
    }
  }

  private async runOnce(chatId: string, state: PendingChat): Promise<void> {
    const triggers = [...state.triggers];
    if (!this.extract) {
      // No extractor wired: facts stay stale (fail-safe) and the run is
      // audited so the operator surface can explain the pending state.
      this.memoryStore.recordDossierReextractionFailure(chatId, {
        attempts: 0, triggerMessageIds: triggers,
      }, this.now());
      this.pending.delete(chatId);
      return;
    }
    while (state.attempts < this.maxAttempts) {
      state.attempts += 1;
      try {
        const messages = this.correctedWindow(chatId, state);
        const extracted = await this.extract({ chatId, messages, triggerMessageIds: triggers });
        const resolved = this.memoryStore.resolveDossierReextraction(chatId, {
          facts: extracted.facts, commitments: extracted.commitments,
          triggerMessageIds: triggers, now: this.now(),
        });
        await this.consolidateReextracted(chatId, resolved.added.map(({ record }) => record), triggers);
        for (const { kind, record } of resolved.retracted) {
          this.emitCatalog?.(mapDossierFactRetracted({
            chatId, recordId: record.id, kind,
            reason: record.retractReason ?? 'support_vanished',
            sourceMessageId: triggers[0],
          }));
        }
        this.emitCatalog?.(mapDossierFactReextracted({
          chatId,
          reactivated: resolved.reactivated.length,
          retracted: resolved.retracted.length,
          added: resolved.added.length,
          triggerMessageId: triggers[0],
        }));
        this.broadcastDossier(chatId);
        logEvent('info', 'dossier_reextraction_resolved', {
          chat: hashChatId(chatId),
          reactivated: resolved.reactivated.length,
          retracted: resolved.retracted.length,
          added: resolved.added.length,
          attempts: state.attempts,
        });
        this.pending.delete(chatId);
        return;
      } catch (error: unknown) {
        logEvent('warn', 'dossier_reextraction_attempt_failed', {
          chat: hashChatId(chatId), attempt: state.attempts, error: describeErrorDetail(error),
        });
      }
    }
    this.memoryStore.recordDossierReextractionFailure(chatId, {
      attempts: state.attempts, triggerMessageIds: triggers,
    }, this.now());
    this.broadcastDossier(chatId);
    this.pending.delete(chatId);
  }

  /** Mirror newly extracted facts into enterprise memory, like the turn path does. */
  private async consolidateReextracted(
    chatId: string,
    added: Array<{ text: string; sourceMessageIds: string[] }>,
    triggers: string[],
  ): Promise<void> {
    const facts = added.slice(0, 10);
    if (facts.length === 0) return;
    await this.memoryStore.consolidateMemoryBatch(facts.map((fact) => ({
      brandId: 'default',
      scope: 'contact' as const,
      scopeId: chatId,
      actorId: chatId,
      role: 'user' as const,
      text: fact.text,
      category: 'fact' as const,
      sourceMessageId: fact.sourceMessageIds[0] ?? triggers[0],
    }))).catch((error: unknown) => {
      logEvent('warn', 'dossier_reextraction_consolidation_failed', {
        chat: hashChatId(chatId), error: describeErrorDetail(error),
      });
    });
  }

  private broadcastDossier(chatId: string): void {
    this.broadcast?.('dossier_updated', { chatId, dossier: this.memoryStore.getDossier(chatId) });
  }
}
