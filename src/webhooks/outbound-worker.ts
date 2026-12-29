import type { MemoryStore } from '../domain/memory-store';
import type { SendIntentService } from '../domain/send-intent-service';
import { describeError, hashChatId, logEvent } from '../observability/safe-log';
import type { SSEBroadcaster } from '../server/sse';
import type { WhatsAppSocketClient } from '../transport/whatsapp-socket';
import type { InboundWebhookStore } from './inbound-webhook-store';
import type { NormalizedCommerceEvent, OutboundEventJob, WebhookEventRule } from './inbound-webhook-types';
import {
  buildActiveOrderContextNote,
  DEFAULT_EVENT_RULES,
  renderWebhookTemplate,
  selectTemplateForEvent,
} from './templates';

const DEFAULT_MIN_JITTER_MS = 4_000;
const DEFAULT_MAX_JITTER_MS = 11_000;
const DEFAULT_TYPING_MIN_MS = 1_500;
const DEFAULT_TYPING_MAX_MS = 3_500;
const DEFAULT_POLL_INTERVAL_MS = 3_000;
const MAX_ATTEMPTS = 3;
const ACCEPTED_STATES = new Set(['accepted', 'delivered', 'read']);

export interface WebhookJitterBounds {
  minJitterMs: number;
  maxJitterMs: number;
}

export function resolveWebhookJitterBounds(
  env: Readonly<Record<string, string | undefined>> = process.env,
): WebhookJitterBounds {
  const parsedMin = Number(env.WEBHOOK_QUEUE_MIN_JITTER_MS);
  const parsedMax = Number(env.WEBHOOK_QUEUE_MAX_JITTER_MS);
  const minJitterMs = Number.isFinite(parsedMin) && parsedMin >= 0
    ? Math.floor(parsedMin)
    : DEFAULT_MIN_JITTER_MS;
  const maxRaw = Number.isFinite(parsedMax) && parsedMax >= 0
    ? Math.floor(parsedMax)
    : DEFAULT_MAX_JITTER_MS;
  return { minJitterMs, maxJitterMs: Math.max(minJitterMs, maxRaw) };
}

function randomBetween(min: number, max: number): number {
  if (max <= min) return min;
  return min + Math.floor(Math.random() * (max - min + 1));
}

function defaultSleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

export interface InboundWebhookWorkerDeps {
  store: InboundWebhookStore;
  memoryStore: MemoryStore;
  getDelivery: () => Pick<SendIntentService, 'sendSystemText'>;
  whatsappClient?: Pick<WhatsAppSocketClient, 'getState' | 'verifyOnWhatsApp'>;
  isConnected?: () => boolean;
  getPolicyVersion?: () => number;
  generateAiDraft?: (input: {
    event: NormalizedCommerceEvent;
    rule: WebhookEventRule;
    fallbackText: string;
  }) => Promise<string | undefined>;
  sse?: Pick<SSEBroadcaster, 'broadcast'>;
  env?: Readonly<Record<string, string | undefined>>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  minJitterMs?: number;
  maxJitterMs?: number;
  typingMinMs?: number;
  typingMaxMs?: number;
  pollIntervalMs?: number;
}

export class InboundWebhookWorker {
  private readonly minJitterMs: number;
  private readonly maxJitterMs: number;
  private readonly typingMinMs: number;
  private readonly typingMaxMs: number;
  private readonly pollIntervalMs: number;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly nowFn: () => number;
  private timer: ReturnType<typeof setInterval> | undefined;
  private inFlight: Promise<number> | undefined;
  private stopping = false;

  constructor(private readonly deps: InboundWebhookWorkerDeps) {
    const envBounds = resolveWebhookJitterBounds(deps.env);
    this.minJitterMs = deps.minJitterMs ?? envBounds.minJitterMs;
    this.maxJitterMs = Math.max(this.minJitterMs, deps.maxJitterMs ?? envBounds.maxJitterMs);
    this.typingMinMs = deps.typingMinMs ?? DEFAULT_TYPING_MIN_MS;
    this.typingMaxMs = Math.max(this.typingMinMs, deps.typingMaxMs ?? DEFAULT_TYPING_MAX_MS);
    this.pollIntervalMs = deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.sleepFn = deps.sleep ?? defaultSleep;
    this.nowFn = deps.now ?? (() => Date.now());
  }

  private canSend(): boolean {
    if (this.deps.isConnected) return this.deps.isConnected();
    return this.deps.whatsappClient?.getState().state === 'connected';
  }

  start(): void {
    if (this.timer || this.stopping) return;
    this.timer = setInterval(() => {
      void this.drainDue();
    }, this.pollIntervalMs);
    this.timer.unref?.();
    void this.drainDue();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    if (this.inFlight) {
      await this.inFlight;
    }
  }

  async drainDue(maxJobs: number = 10): Promise<number> {
    if (this.inFlight || this.stopping || !this.canSend()) return 0;
    const run = this.runSequential(maxJobs).finally(() => {
      this.inFlight = undefined;
    });
    this.inFlight = run;
    return run;
  }

  private async runSequential(maxJobs: number): Promise<number> {
    let processed = 0;
    while (!this.stopping && processed < maxJobs && this.canSend()) {
      const job = this.deps.store.claimNextDueJob(this.nowFn());
      if (!job) break;
      await this.processJob(job);
      processed += 1;
      if (!this.stopping && processed < maxJobs && this.canSend() && this.deps.store.hasDueJob(this.nowFn())) {
        const cooldownMs = randomBetween(this.minJitterMs, this.maxJitterMs);
        await this.sleepFn(cooldownMs);
      }
    }
    return processed;
  }

  private async resolveMessageText(job: OutboundEventJob): Promise<string> {
    if (job.renderedMessage?.trim()) return job.renderedMessage.trim();
    const endpoint = this.deps.store.getEndpointById(job.endpointId);
    const rule = endpoint?.eventRules[job.eventType] ?? DEFAULT_EVENT_RULES[job.eventType];
    const fallbackTemplate = rule
      ? selectTemplateForEvent(rule, job.normalizedPayload, 'ar')
      : 'Order update {{referenceNumber}}';
    const fallbackText = renderWebhookTemplate(fallbackTemplate, job.normalizedPayload);
    if (rule?.mode === 'ai_draft' && this.deps.generateAiDraft) {
      try {
        const draft = await this.deps.generateAiDraft({
          event: job.normalizedPayload,
          rule,
          fallbackText,
        });
        if (draft?.trim()) return draft.trim();
      } catch (err) {
        logEvent('warn', 'webhook_ai_draft_failed', {
          jobId: job.id,
          eventType: job.eventType,
          error: describeError(err),
        });
      }
    }
    return fallbackText;
  }

  private async verifyRecipientExists(job: OutboundEventJob): Promise<boolean> {
    const verifier = this.deps.whatsappClient?.verifyOnWhatsApp;
    if (!verifier) return true;
    try {
      const results = await verifier.call(this.deps.whatsappClient, [job.phoneE164]);
      const entry = results.get(job.phoneE164);
      if (entry?.exists === true) return true;
      return false;
    } catch (err) {
      logEvent('warn', 'webhook_recipient_check_failed', {
        jobId: job.id,
        error: describeError(err),
      });
      return true;
    }
  }

  private handleFailure(job: OutboundEventJob, reason: string): void {
    if (job.attempts < MAX_ATTEMPTS) {
      const backoffMs = (2 ** job.attempts) * 15_000 + randomBetween(0, 3_000);
      this.deps.store.markRetry(job.id, this.nowFn() + backoffMs, reason);
      logEvent('warn', 'webhook_job_retry_scheduled', {
        jobId: job.id,
        eventType: job.eventType,
        attempts: job.attempts,
        reason: reason.slice(0, 120),
      });
    } else {
      this.deps.store.markFailed(job.id, reason);
      logEvent('warn', 'webhook_job_failed', {
        jobId: job.id,
        eventType: job.eventType,
        attempts: job.attempts,
        reason: reason.slice(0, 120),
      });
    }
    this.deps.sse?.broadcast('webhook_queue_updated', { jobId: job.id });
  }

  private async processJob(job: OutboundEventJob): Promise<void> {
    const chatId = `${job.phoneE164}@s.whatsapp.net`;
    const exists = await this.verifyRecipientExists(job);
    if (!exists) {
      this.deps.store.markFailed(job.id, 'recipient_not_on_whatsapp');
      logEvent('warn', 'webhook_recipient_not_registered', {
        jobId: job.id,
        chat: hashChatId(chatId),
      });
      this.deps.sse?.broadcast('webhook_queue_updated', { jobId: job.id });
      return;
    }

    const text = await this.resolveMessageText(job);
    if (!text) {
      this.deps.store.markFailed(job.id, 'empty_rendered_message');
      this.deps.sse?.broadcast('webhook_queue_updated', { jobId: job.id });
      return;
    }

    try {
      const result = await this.deps.getDelivery().sendSystemText({
        sourceKind: 'autopilot',
        sourceId: `webhook:${job.idempotencyKey}`,
        sourceRevision: 1,
        actionKind: 'text',
        chatId,
        text,
        sendClass: 'initiated',
        policyRevision: this.deps.getPolicyVersion?.() ?? 1,
        simulatedDelayMs: randomBetween(this.typingMinMs, this.typingMaxMs),
      });
      if (!ACCEPTED_STATES.has(result.intent.state)) {
        this.handleFailure(job, `send_state_${result.intent.state}`);
        return;
      }
      const sentAt = this.nowFn();
      const contextNote = buildActiveOrderContextNote(job.normalizedPayload, text);
      this.deps.memoryStore.saveContactMemory('default', chatId, contextNote, sentAt);
      this.deps.store.markSent(job.id, text, sentAt);
      logEvent('info', 'webhook_job_sent', {
        jobId: job.id,
        eventType: job.eventType,
        chat: hashChatId(chatId),
      });
      this.deps.sse?.broadcast('webhook_queue_updated', { jobId: job.id, status: 'sent' });
    } catch (err) {
      this.handleFailure(job, describeError(err));
    }
  }
}
