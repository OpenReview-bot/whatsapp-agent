/**
 * The Salla webhook worker (docs/salla/02 §5.3).
 *
 * It claims due receipts under a 60 s lease, runs the handler for each event, and either completes
 * the receipt or schedules a retry (2 s doubling, capped at 5 minutes) until the fifth attempt
 * dead-letters it with a redacted reason. An event with no handler, or for a tenant that no
 * longer has usable tokens, completes with a note instead of burning retries. `wake()` runs a
 * pass soon after an ingest; a slow poll picks up retries. `stop()` cancels the timers and waits
 * for the pass in progress, so shutdown never cuts a receipt off mid-transaction.
 */
import { logEvent } from '../../observability/safe-log';
import type { SallaControlStore } from '../db/repository';
import type { ClaimedReceipt } from '../db/receipt-queue';
import { SallaTenantUnavailableError } from '../auth/token-refresher';

export interface SallaEventContext {
  merchantId: string;
  event: string;
  data: Record<string, unknown>;
  receipt: ClaimedReceipt;
}

export type SallaEventHandler = (context: SallaEventContext) => Promise<void> | void;

export interface SallaWebhookWorkerDeps {
  store: SallaControlStore;
  handlers: ReadonlyMap<string, SallaEventHandler>;
  now?: () => number;
  pollMs?: number;
  batchSize?: number;
}

export type ReceiptOutcome = 'completed' | 'queued' | 'dead' | 'ignored';

function payloadData(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === 'object' && 'data' in parsed) {
      const data: unknown = parsed.data;
      if (data !== null && typeof data === 'object' && !Array.isArray(data)) return Object.fromEntries(Object.entries(data));
    }
  } catch (error) {
    logEvent('warn', 'salla_receipt_unparsable', { reason: error instanceof Error ? error.name : 'unknown' });
  }
  return {};
}

export class SallaWebhookWorker {
  private readonly now: () => number;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private poller: ReturnType<typeof setInterval> | undefined;
  private running: Promise<number> | undefined;
  private stopped = true;
  private stopping = false;

  constructor(private readonly deps: SallaWebhookWorkerDeps) {
    this.now = deps.now ?? Date.now;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.stopping = false;
    this.poller = setInterval(() => this.wake(), this.deps.pollMs ?? 5_000);
    this.wake();
  }

  /** Runs a pass soon; calls that arrive while one is scheduled share it. */
  wake(): void {
    if (this.stopped || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.runOnce();
    }, 0);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.stopping = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.poller) clearInterval(this.poller);
    this.timer = undefined;
    this.poller = undefined;
    await this.running;
  }

  /** Processes every receipt due now, one pass at a time; returns how many it handled. */
  runOnce(): Promise<number> {
    this.running ??= this.pass().finally(() => { this.running = undefined; });
    return this.running;
  }

  private async pass(): Promise<number> {
    let handled = 0;
    for (;;) {
      const claimed = this.deps.store.receipts.claimDue(this.now(), this.deps.batchSize ?? 10);
      if (claimed.length === 0) return handled;
      for (const receipt of claimed) {
        await this.process(receipt);
        handled += 1;
      }
      // A stop lets the claimed batch finish and leaves the rest queued for the next start.
      if (this.stopping) return handled;
    }
  }

  /** Runs one claimed receipt to its next state. */
  async process(receipt: ClaimedReceipt): Promise<ReceiptOutcome> {
    const { store } = this.deps;
    const handler = this.deps.handlers.get(receipt.eventName);
    if (!handler) {
      store.receipts.complete(receipt.deliveryKey, this.now(), 'unhandled_event');
      return 'ignored';
    }
    try {
      await handler({ merchantId: receipt.merchantId, event: receipt.eventName, data: payloadData(receipt.rawPayload), receipt });
      store.receipts.complete(receipt.deliveryKey, this.now());
      return 'completed';
    } catch (error) {
      if (error instanceof SallaTenantUnavailableError) {
        store.receipts.complete(receipt.deliveryKey, this.now(), `tenant_unavailable:${error.reason}`);
        return 'ignored';
      }
      const status = store.receipts.fail(receipt, error, this.now());
      logEvent('warn', 'salla_webhook_attempt_failed', { event: receipt.eventName, attempts: receipt.attempts, status });
      return status;
    }
  }
}
