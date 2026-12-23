import { createHash } from 'node:crypto';
import { classifyFailure } from '../domain/failure-classification';

export type {
  MetaErrorExplanation, MetaHealthTransition, MetaNextAction, MetaPhoneHealth, MetaRetryDecision
} from './meta-error';
export { diffPhoneHealth, metaNextActionText, metaRetryDecision } from './meta-error';
import { ChatLaneScheduler } from './chat-lanes';
import { MetaCloudApiCore } from './meta-cloud-core';
import type { MetaCloudDeliverySource, MetaCloudWebhookEvent } from './meta-cloud-types';
import {
  MAX_RECENT_EVENTS,
  MAX_WEBHOOK_BYTES,
  type MetaWebhookDrop,
  metaWebhookChallengeResponse,
  parseMetaWebhookEvents,
  signedEventKey,
  verifyMetaWebhookSignature,
} from './meta-cloud-webhook';
export {
  metaWebhookChallengeResponse,
  parseMetaWebhookEvents,
  verifyMetaWebhookSignature,
} from './meta-cloud-webhook';
export type { MetaWebhookDrop, MetaWebhookParseResult } from './meta-cloud-webhook';
export {
  MetaCloudMediaError,
  MetaCloudNotSentError,
  MetaCloudTemplateSyncError,
  MetaCloudTransportError,
} from './meta-cloud-errors';
export type {
  MetaCloudApiConfig,
  MetaCloudDeliverySource,
  MetaCloudDownloadedMedia,
  MetaCloudInboundMedia,
  MetaCloudInboundMediaKind,
  MetaCloudMediaSource,
  MetaCloudMediaUploadRequest,
  MetaCloudReactionRequest,
  MetaCloudRichMediaRequest,
  MetaCloudSendAccepted,
  MetaCloudTemplateComponent,
  MetaCloudTemplateListPage,
  MetaCloudTemplateParameter,
  MetaCloudTemplateRequest,
  MetaCloudTextRequest,
  MetaCloudVoiceNoteRequest,
  MetaCloudWebhookEvent,
} from './meta-cloud-types';

/**
 * Official Meta Cloud API transport: the sending and Graph calls of
 * MetaCloudApiCore plus webhook intake, dedupe and archive replay.
 */
export class MetaCloudApi extends MetaCloudApiCore {
  private readonly recentlyHandled = new Map<string, true>();
  private readonly dispatchLanes = new ChatLaneScheduler();

  handleWebhookGet(request: Request): Response {
    return metaWebhookChallengeResponse(request.url, this.options.config.webhookVerifyToken);
  }

  private verifySignature(bytes: Buffer, provided: string | null): 'ok' | 'missing' | 'invalid' {
    return verifyMetaWebhookSignature(bytes, provided, this.options.config.appSecret);
  }

  /**
   * #448 L7: events for one chat run in order through that chat's lane, so a
   * redelivered event meets the dedupe set only after the first copy
   * finished; different chats run in parallel up to the lane cap. Account
   * events (templates) share one lane. After every lane settles, a transient
   * failure is rethrown in preference to a permanent one, so the archive
   * retry ladder keeps the row for the lane that can still recover.
   */
  private async dispatchEvents(events: MetaCloudWebhookEvent[], source: MetaCloudDeliverySource): Promise<void> {
    const lanes = new Map<string, MetaCloudWebhookEvent[]>();
    for (const event of events) {
      const lane = 'chatId' in event ? `chat:${event.chatId}` : 'account';
      const queued = lanes.get(lane);
      if (queued) queued.push(event);
      else lanes.set(lane, [event]);
    }
    const settled = await Promise.allSettled([...lanes].map(([lane, laneEvents]) =>
      this.dispatchLanes.run(lane, async () => {
        for (const event of laneEvents) {
          const key = signedEventKey(event);
          if (this.recentlyHandled.has(key)) continue;
          await this.options.onEvent?.(event, source);
          this.recentlyHandled.set(key, true);
          if (this.recentlyHandled.size > MAX_RECENT_EVENTS) {
            const oldestKey = this.recentlyHandled.keys().next().value;
            if (oldestKey) this.recentlyHandled.delete(oldestKey);
          }
        }
      })));
    // A transient failure in any lane wins over a permanent one elsewhere, so
    // the archive row stays on the retry ladder for the lane that can recover.
    // Pick the rejected outcome first, then read its reason: a lane that
    // rejects with null or undefined is still a (transient) failure.
    const rejected = settled.filter((outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected');
    const chosen = rejected.find((outcome) => classifyFailure(outcome.reason) !== 'permanent') ?? rejected[0];
    if (chosen) throw chosen.reason;
  }

  private dropReasonCode(drops: MetaWebhookDrop[]): string {
    return `parser_drop:${[...new Set(drops.map(d => d.code))].join(',')}`.slice(0, 200);
  }

  /**
   * Process one archived row through the same parser + dispatch as live
   * intake. The stored signature is re-verified against the raw bytes
   * before anything is dispatched.
   */
  async replayArchived(id: string): Promise<'processed' | 'error' | 'dead' | 'skipped'> {
    const archive = this.options.archive;
    if (!archive) return 'skipped';
    const row = archive.get(id);
    if (!row || row.provider !== 'meta-cloud' || row.status === 'processed' || row.truncated || !row.rawBody) return 'skipped';
    const configuredWaba = this.options.config.businessAccountId;
    if (!configuredWaba) return 'skipped';
    const now = this.now();
    archive.noteReplay(id, now);
    const signature = this.verifySignature(
      Buffer.from(row.rawBody, 'utf8'),
      row.headers['x-hub-signature-256'] ?? null,
    );
    if (signature !== 'ok') {
      archive.markError(id, signature === 'missing' ? 'signature_missing' : 'signature_invalid', now, false);
      return 'error';
    }
    let payload: unknown;
    try {
      payload = JSON.parse(row.rawBody);
    } catch {
      archive.markError(id, 'malformed_json', now, true);
      return 'error';
    }
    const parsed = parseMetaWebhookEvents(payload, {
      businessAccountId: configuredWaba,
      phoneNumberId: this.options.config.phoneNumberId,
    });
    if (!parsed.ok) {
      archive.markError(id, parsed.reasonCode, now, true);
      return 'error';
    }
    archive.linkContacts(id, parsed.events.flatMap(event => 'chatId' in event ? [event.chatId] : []));
    if (parsed.events.length && !this.options.onEvent) {
      const updated = archive.markAttemptFailed(id, 'handler_unavailable', 'transient', now, 'handler_unavailable');
      return updated?.status === 'dead' ? 'dead' : 'error';
    }
    try {
      await this.dispatchEvents(parsed.events, 'archive');
    } catch (error) {
      const updated = archive.markAttemptFailed(
        id,
        error instanceof Error ? String(error) : 'processing_unavailable',
        classifyFailure(error),
        now,
      );
      return updated?.status === 'dead' ? 'dead' : 'error';
    }
    archive.markProcessed(id, now, {
      droppedCount: parsed.drops.length,
      reasonCode: parsed.drops.length ? this.dropReasonCode(parsed.drops) : undefined,
    });
    return parsed.drops.length ? 'error' : 'processed';
  }

  async handleWebhookPost(request: Request): Promise<Response> {
    const configuredWaba = this.options.config.businessAccountId;
    // The webhook may contain multiple phone numbers under one WABA.
    // Without both identifiers we cannot safely route a multi-brand event.
    if (!configuredWaba) return new Response('Webhook identity is not configured', { status: 503 });

    const length = request.headers.get('content-length');
    if (length !== null && /^\d+$/.test(length) && Number(length) > MAX_WEBHOOK_BYTES) {
      return new Response('Payload too large', { status: 413 });
    }
    if (!request.body) return new Response('Empty webhook', { status: 400 });
    const reader = request.body.getReader();
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let oversize = false;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        const remaining = MAX_WEBHOOK_BYTES - totalBytes;
        totalBytes += value.byteLength;
        if (totalBytes > MAX_WEBHOOK_BYTES) {
          oversize = true;
          chunks.push(Buffer.from(value.subarray(0, remaining)));
          await reader.cancel();
          break;
        }
        chunks.push(Buffer.from(value));
      }
    } catch {
      return new Response('Unable to read webhook', { status: 400 });
    } finally {
      reader.releaseLock();
    }
    const bytes = Buffer.concat(chunks).subarray(0, MAX_WEBHOOK_BYTES);

    // Authenticate exact bytes before selecting a dedupe namespace. Invalid
    // or incomplete attempts must never mutate an authenticated archive row.
    const signature = oversize ? 'oversize' : this.verifySignature(bytes, request.headers.get('x-hub-signature-256'));
    const archive = this.options.archive;
    const now = this.now();
    let archiveId: string | undefined;
    if (archive) {
      try {
        const recorded = archive.record({
          provider: 'meta-cloud',
          rawBody: bytes.toString('utf8'),
          headers: Object.fromEntries(request.headers.entries()),
          receivedAt: now,
          signatureValid: oversize ? null : signature === 'ok',
          truncated: oversize,
          dedupeKey: `meta-cloud:${signature}:${createHash('sha256').update(bytes).digest('hex')}`,
        });
        archiveId = recorded.row.id;
        // Persist before processing, including rejected forensic attempts.
      } catch {
        // Accept-before-ack fails closed: without a durable record the
        // provider must redeliver.
        return new Response('Webhook archive unavailable', { status: 503 });
      }
    }
    if (oversize) {
      if (archive && archiveId) archive.markError(archiveId, 'payload_too_large', now);
      return new Response('Payload too large', { status: 413 });
    }

    if (signature !== 'ok') {
      if (archive && archiveId) {
        // A forged redelivery must not downgrade an already-processed row.
        const row = archive.get(archiveId);
        if (row && row.status !== 'processed') {
          archive.markError(archiveId, signature === 'missing' ? 'signature_missing' : 'signature_invalid', now, false);
        }
      }
      return new Response('Unauthorized', { status: 401 });
    }
    if (archive && archiveId) {
      // Durable dedupe: an identical, validly signed redelivery of a
      // processed body is already done, across restarts.
      const row = archive.get(archiveId);
      if (row?.status === 'processed') return new Response('OK', { status: 200 });
    }

    if (archive && archiveId) {
      try {
        const row = archive.get(archiveId);
        // Only a previously authenticated row can re-enter this namespace.
        if (row && (row.status === 'error' || row.status === 'dead')) archive.requeue(archiveId, now);
        archive.markAccepted(archiveId, true, now);
      } catch {
        return new Response('Webhook archive unavailable', { status: 503 });
      }
    }

    let payload: unknown;
    try {
      payload = JSON.parse(bytes.toString('utf8'));
    } catch {
      if (archive && archiveId) archive.markError(archiveId, 'malformed_json', now, true);
      return new Response('Malformed JSON', { status: 400 });
    }
    const parsed = parseMetaWebhookEvents(payload, {
      businessAccountId: configuredWaba,
      phoneNumberId: this.options.config.phoneNumberId,
    });
    if (!parsed.ok) {
      if (archive && archiveId) archive.markError(archiveId, parsed.reasonCode, now, true);
      return new Response(parsed.message, { status: parsed.httpStatus });
    }

    if (archive && archiveId) {
      archive.linkContacts(archiveId, parsed.events.flatMap(event => 'chatId' in event ? [event.chatId] : []));
    }
    if (parsed.events.length && !this.options.onEvent) {
      // Do not ACK messages that nobody will persist: Meta should retry.
      if (archive && archiveId) {
        archive.markAttemptFailed(archiveId, 'handler_unavailable', 'transient', now, 'handler_unavailable');
      }
      return new Response('Webhook handler unavailable', { status: 503 });
    }

    try {
      await this.dispatchEvents(parsed.events, 'live');
    } catch (error) {
      if (archive && archiveId) {
        // Accepted durably before the ACK: the replay ladder owns retries
        // now, so the provider is ACKed instead of asked to redeliver.
        archive.markAttemptFailed(
          archiveId,
          error instanceof Error ? String(error) : 'processing_unavailable',
          classifyFailure(error),
          now,
        );
        return new Response('OK', { status: 200 });
      }
      // Callback failure must not mark the event handled.
      return new Response('Webhook processing unavailable', { status: 503 });
    }
    if (archive && archiveId) {
      archive.markProcessed(archiveId, now, {
        droppedCount: parsed.drops.length,
        reasonCode: parsed.drops.length ? this.dropReasonCode(parsed.drops) : undefined,
      });
    }
    return new Response('OK', { status: 200 });
  }
}
