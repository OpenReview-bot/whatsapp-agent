/**
 * #504 remainder: owner-initiated live-location share sessions.
 *
 * One active session per chat. The cockpit (or MCP) streams GPS ticks;
 * the service enforces the same discipline the inbound side proved:
 * client sequences order the ticks (replays drop as stale), wire sends
 * are bounded (≥25 m after ≥60 s, 5-minute heartbeat — GPS ticks
 * inside the bound coalesce into session state), and every wire send
 * is a send-ledger intent so budget, fencing, and dedupe apply.
 * Sessions settle honestly: owner stop, window expiry, client
 * inactivity, or supersession by a new share — each sends a final
 * update best-effort and folds the anchor pin to ended locally even
 * when the wire send fails, so the cockpit never shows a dead share
 * as live.
 */
import { randomUUID } from 'node:crypto';
import type { LiveShareSession } from './db';
import {
  LIVE_SHARE_INACTIVITY_END_MS,
  liveSendDecision,
  renderLiveLocationSummary,
  validateLiveShareStart,
  validateLiveShareUpdate,
  type LiveLocationUpdate,
  type LiveShareClientUpdate,
  type LiveShareStartInput,
} from './location-contact-message';
import type { SendIntentService } from './send-intent-service';
import type { ChatMessage } from './types';

export type { LiveShareSession } from './db';
export type LiveShareEndReason = NonNullable<LiveShareSession['endReason']>;

export interface LiveShareStore {
  createLiveShareSession(session: LiveShareSession): LiveShareSession;
  updateLiveShareSession(session: LiveShareSession): LiveShareSession;
  getLiveShareSession(id: string): LiveShareSession | undefined;
  getActiveLiveShareSession(chatId: string): LiveShareSession | undefined;
  listActiveLiveShareSessions(limit?: number): LiveShareSession[];
  applyLiveLocationUpdate(msg: ChatMessage): {
    outcome: 'start' | 'update' | 'stale' | 'end';
    anchorId?: string;
    message?: ChatMessage;
  };
}

export type LiveShareUpdateOutcome =
  | 'sent' | 'coalesced' | 'stale' | 'no_active_session' | 'expired' | 'send_failed' | 'uncertain';

const SENT_STATES = new Set(['accepted', 'delivered', 'read']);

export class LiveShareService {
  constructor(private readonly deps: {
    store: LiveShareStore;
    delivery: SendIntentService;
    now?: () => number;
    newId?: () => string;
  }) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  get available(): boolean {
    return this.deps.delivery.liveLocationAvailable;
  }

  getActive(chatId: string): LiveShareSession | undefined {
    return this.deps.store.getActiveLiveShareSession(chatId);
  }

  async start(
    chatId: string,
    input: LiveShareStartInput,
    source: { sourceKind: 'ui' | 'mcp'; sourceId: string },
  ): Promise<{ session: LiveShareSession; superseded?: LiveShareSession }> {
    const validated = validateLiveShareStart(input);
    if (!validated.ok) throw new Error(`Invalid live-share start: ${validated.errors.map((e) => `${e.field}: ${e.message}`).join('; ')}`);
    if (!this.available) throw new Error('Live-location delivery unavailable on this transport');
    const value = validated.value;
    const now = this.now();

    let superseded: LiveShareSession | undefined;
    const existing = this.deps.store.getActiveLiveShareSession(chatId);
    if (existing) {
      superseded = (await this.endSession(existing, 'superseded', now)) ?? existing;
    }

    const id = this.deps.newId?.() ?? randomUUID();
    const session: LiveShareSession = {
      id, chatId, state: 'active',
      ...(value.caption ? { caption: value.caption } : {}),
      durationSeconds: value.durationSeconds,
      startedAt: now, expiresAt: now + value.durationSeconds * 1000,
      lastSequence: 0,
      lastClientSequence: value.clientSequence ?? 0,
      lastLatitude: value.latitude, lastLongitude: value.longitude,
      lastSentLatitude: value.latitude, lastSentLongitude: value.longitude,
      lastSentAt: now, lastUpdateAt: now,
      sourceKind: source.sourceKind, sourceId: source.sourceId,
      createdAt: now, updatedAt: now,
    };
    this.deps.store.createLiveShareSession(session);

    const update: LiveLocationUpdate = {
      latitude: value.latitude, longitude: value.longitude,
      ...(value.caption ? { caption: value.caption } : {}),
      ...(value.accuracyInMeters !== undefined ? { accuracyInMeters: value.accuracyInMeters } : {}),
      ...(value.speedInMps !== undefined ? { speedInMps: value.speedInMps } : {}),
      sequenceNumber: 0, timeOffsetSeconds: 0, durationSeconds: value.durationSeconds,
    };
    const result = await this.deps.delivery.sendLiveLocation({
      sourceKind: source.sourceKind, sourceId: `live:${id}:0`, sourceRevision: 1,
      actionKind: 'live-location', chatId, text: renderLiveLocationSummary(update),
      live: update, policyRevision: 1,
    });
    if (!SENT_STATES.has(result.intent.state)) {
      // The share never reached WhatsApp: end the session locally so a
      // later update cannot resurrect a share nobody saw start.
      const ended = { ...session, state: 'ended' as const, endedAt: now, endReason: 'owner' as const, updatedAt: now };
      this.deps.store.updateLiveShareSession(ended);
      throw new Error(`Live-location start was not accepted (${result.intent.state})`);
    }
    const anchored: LiveShareSession = {
      ...session,
      ...(result.intent.nativeMessageId ? { anchorMessageId: result.intent.nativeMessageId } : {}),
      updatedAt: now,
    };
    this.deps.store.updateLiveShareSession(anchored);
    return { session: anchored, ...(superseded ? { superseded } : {}) };
  }

  async update(
    chatId: string,
    input: LiveShareClientUpdate,
  ): Promise<{ outcome: LiveShareUpdateOutcome; session?: LiveShareSession }> {
    const validated = validateLiveShareUpdate(input);
    if (!validated.ok) throw new Error(`Invalid live-share update: ${validated.errors.map((e) => `${e.field}: ${e.message}`).join('; ')}`);
    const value = validated.value;
    const now = this.now();
    const session = this.deps.store.getActiveLiveShareSession(chatId);
    if (!session) return { outcome: 'no_active_session' };

    if (now >= session.expiresAt) {
      const ended = await this.endSession(session, 'expired', now);
      return { outcome: 'expired', ...(ended ? { session: ended } : {}) };
    }
    if (value.clientSequence <= session.lastClientSequence) {
      return { outcome: 'stale', session };
    }

    const tracked: LiveShareSession = {
      ...session,
      lastClientSequence: value.clientSequence,
      lastLatitude: value.latitude, lastLongitude: value.longitude,
      lastUpdateAt: now, updatedAt: now,
    };
    const decision = liveSendDecision({
      lastSentAt: session.lastSentAt,
      lastSentLatitude: session.lastSentLatitude, lastSentLongitude: session.lastSentLongitude,
      now, latitude: value.latitude, longitude: value.longitude,
    });
    if (decision === 'coalesce') {
      this.deps.store.updateLiveShareSession(tracked);
      return { outcome: 'coalesced', session: tracked };
    }

    const sequenceNumber = session.lastSequence + 1;
    const update: LiveLocationUpdate = {
      latitude: value.latitude, longitude: value.longitude,
      ...(session.caption ? { caption: session.caption } : {}),
      ...(value.accuracyInMeters !== undefined ? { accuracyInMeters: value.accuracyInMeters } : {}),
      ...(value.speedInMps !== undefined ? { speedInMps: value.speedInMps } : {}),
      sequenceNumber,
      timeOffsetSeconds: Math.max(0, Math.floor((now - session.startedAt) / 1000)),
      durationSeconds: session.durationSeconds,
    };
    const result = await this.deps.delivery.sendLiveLocation({
      sourceKind: session.sourceKind, sourceId: `live:${session.id}:${sequenceNumber}`, sourceRevision: 1,
      actionKind: 'live-location', chatId, text: renderLiveLocationSummary(update),
      live: update, policyRevision: 1,
    });
    if (SENT_STATES.has(result.intent.state)) {
      const sentSession: LiveShareSession = {
        ...tracked, lastSequence: sequenceNumber,
        lastSentLatitude: value.latitude, lastSentLongitude: value.longitude,
        lastSentAt: now, updatedAt: now,
      };
      this.deps.store.updateLiveShareSession(sentSession);
      return { outcome: 'sent', session: sentSession };
    }
    if (result.intent.state === 'uncertain') {
      // The update may have landed: consume the sequence (folds tolerate
      // gaps) so the next tick cannot replay it with different
      // coordinates — but keep the sent baseline where it was, so the
      // next tick resends promptly instead of coalescing against a
      // position WhatsApp may never have received.
      const consumed: LiveShareSession = {
        ...tracked, lastSequence: sequenceNumber, updatedAt: now,
      };
      this.deps.store.updateLiveShareSession(consumed);
      return { outcome: 'uncertain', session: consumed };
    }
    this.deps.store.updateLiveShareSession(tracked);
    return { outcome: 'send_failed', session: tracked };
  }

  async stop(
    chatId: string,
    reason: LiveShareEndReason = 'owner',
  ): Promise<{ outcome: 'ended' | 'no_active_session'; session?: LiveShareSession }> {
    const session = this.deps.store.getActiveLiveShareSession(chatId);
    if (!session) return { outcome: 'no_active_session' };
    const ended = await this.endSession(session, reason, this.now());
    return { outcome: 'ended', ...(ended ? { session: ended } : {}) };
  }

  /** Settle sessions whose window elapsed or whose client went silent. */
  async sweep(now = this.now()): Promise<number> {
    let ended = 0;
    for (const session of this.deps.store.listActiveLiveShareSessions()) {
      if (now >= session.expiresAt) {
        await this.endSession(session, 'expired', now);
        ended++;
      } else if (now - session.lastUpdateAt >= LIVE_SHARE_INACTIVITY_END_MS) {
        await this.endSession(session, 'inactive', now);
        ended++;
      }
    }
    return ended;
  }

  private async endSession(
    session: LiveShareSession,
    reason: LiveShareEndReason,
    now: number,
  ): Promise<LiveShareSession | undefined> {
    const sequenceNumber = session.lastSequence + 1;
    const final: LiveLocationUpdate = {
      latitude: session.lastLatitude, longitude: session.lastLongitude,
      ...(session.caption ? { caption: session.caption } : {}),
      sequenceNumber,
      timeOffsetSeconds: Math.max(0, Math.floor((now - session.startedAt) / 1000)),
      durationSeconds: session.durationSeconds,
      final: true,
    };
    let wireSettled = false;
    try {
      const result = await this.deps.delivery.sendLiveLocation({
        sourceKind: session.sourceKind, sourceId: `live:${session.id}:end:${sequenceNumber}`, sourceRevision: 1,
        actionKind: 'live-location', chatId: session.chatId, text: renderLiveLocationSummary(final),
        live: final, policyRevision: 1,
      });
      wireSettled = SENT_STATES.has(result.intent.state);
    } catch {
      wireSettled = false;
    }
    if (!wireSettled) {
      // The final update did not provably reach WhatsApp (transport
      // down, refused, uncertain): settle the cockpit anchor locally
      // with the same sequence so the pin stops reading as live. The
      // Chatwoot mirror settles through its own expiry/inactivity
      // sweep, which labels the position age honestly.
      this.deps.store.applyLiveLocationUpdate({
        id: session.anchorMessageId ?? `live-local-end:${session.id}`,
        chatId: session.chatId, sender: 'me',
        text: renderLiveLocationSummary(final), timestamp: now, isFromMe: true,
        type: 'live-location',
        liveLocation: {
          latitude: final.latitude, longitude: final.longitude,
          ...(final.caption ? { caption: final.caption } : {}),
          sequenceNumber, durationSeconds: session.durationSeconds,
          startedAt: session.startedAt, updatedAt: now, endedAt: now,
        },
      });
    }
    const ended: LiveShareSession = {
      ...session, state: 'ended', endedAt: now, endReason: reason,
      lastSequence: sequenceNumber, updatedAt: now,
    };
    this.deps.store.updateLiveShareSession(ended);
    return ended;
  }
}
