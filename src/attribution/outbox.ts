import type { AttributionStore } from './store';
import type { PlannedConversion } from './conversions';
import type { SuppressionChecker } from './suppression';
import { PLATFORM_WINDOW_MAXIMA, type AttributionWindows } from './sender-config';

/**
 * #463: the delivery ledger. A conversion is written down before anything is sent, so a
 * restart cannot lose it and a repeat sync cannot send it twice. The sender is a seam:
 * nothing here knows how to reach Meta or Google, and with no sender configured the
 * ledger simply holds the conversions as pending.
 */
export interface ConversionSender {
  send(conversion: PlannedConversion): Promise<
    | { ok: true }
    | { ok: false; retryable: boolean; error: string; defer?: true }
  >;
}

/** Retry ladder for a failed conversion, in milliseconds. */
export const CONVERSION_RETRY_LADDER_MS = [60_000, 5 * 60_000, 30 * 60_000, 2 * 60 * 60_000] as const;
export const MAX_CONVERSION_ATTEMPTS = CONVERSION_RETRY_LADDER_MS.length + 1;

export function nextConversionRetryAt(attempts: number, now: number): number {
  const step = CONVERSION_RETRY_LADDER_MS[Math.min(attempts - 1, CONVERSION_RETRY_LADDER_MS.length - 1)];
  return now + (step ?? CONVERSION_RETRY_LADDER_MS[CONVERSION_RETRY_LADDER_MS.length - 1] ?? 60_000);
}

/**
 * A due conversion carries the time it was written down. That is the closest honest
 * conversion time the ledger holds: the event is recorded when the deal reached the stage,
 * so a retry an hour later still reports when the conversion happened, not when it was sent.
 * Its click time may be absent on rows written before the ledger stored one; the gate below
 * falls back to the origin's capture time for those.
 */
export type DueConversion = Omit<PlannedConversion, 'clickCapturedAt'> & {
  clickCapturedAt?: number;
  attempts: number;
  enqueuedAt: number;
};

export interface FlushResult {
  sent: number;
  failed: number;
  dead: number;
  /** Held back for good because the contact opted out. */
  suppressed: number;
  /** Held back for good because the click outlived its platform window, or its age is unprovable. */
  expired: number;
  /** Put back without spending an attempt because the opt-out verdict was unknown. */
  deferred: number;
}

/** How long a conversion waits when the opt-out records cannot answer: one sync interval. */
export const SUPPRESSION_DEFER_MS = 15 * 60_000;

/** The send-time gate: who may not be reported, and how old a click may be. */
export interface ConversionGate {
  suppression?: SuppressionChecker;
  windows?: AttributionWindows;
}

/**
 * Delivers the conversions that are due. A retryable failure backs off along the ladder;
 * a permanent one (a 4xx from the platform, for instance) is dead immediately, because
 * retrying a rejected payload only wastes the retry budget. Nothing is deleted: a dead
 * conversion stays in the ledger for the owner to see.
 *
 * Before anything is sent, each conversion passes the gate. This is the authoritative check,
 * run at the last moment that can still stop a send: a contact may have opted out after the
 * conversion was queued, and a click that was fresh when queued may have outlived its
 * platform window while waiting out a retry ladder. An opted-out or expired conversion is
 * suppressed for good with its reason on the row; an unknown opt-out verdict defers the
 * conversion without spending an attempt, because the records failing to answer is not the
 * contact's fault and not a licence to send.
 */
export async function flushConversions(
  store: AttributionStore,
  sender: ConversionSender,
  now = Date.now(),
  limit = 25,
  gate: ConversionGate = {}
): Promise<FlushResult> {
  const result: FlushResult = { sent: 0, failed: 0, dead: 0, suppressed: 0, expired: 0, deferred: 0 };
  const windows = gate.windows ?? PLATFORM_WINDOW_MAXIMA;
  for (const conversion of store.dueConversions(now, limit)) {
    const platformWindows = windows[conversion.platform];
    const clickCapturedAt = conversion.clickCapturedAt
      ?? store.getOrigin(conversion.brandId, conversion.chatId)?.capturedAt;
    if (clickCapturedAt === undefined) {
      // No stored click time and no origin left to fall back to: the click's age cannot be
      // proven inside any window, so the conversion does not go out on a guess.
      store.markConversionSuppressed(conversion.idempotencyKey, 'click_age_unknown', now);
      result.expired += 1;
      continue;
    }
    if (conversion.enqueuedAt - clickCapturedAt > platformWindows.clickWindowMs
        || now - clickCapturedAt > platformWindows.sendWindowMs) {
      store.markConversionSuppressed(conversion.idempotencyKey, 'click_expired', now);
      result.expired += 1;
      continue;
    }
    const verdict = gate.suppression?.(conversion.brandId, conversion.chatId);
    if (verdict === 'suppressed') {
      store.markConversionSuppressed(conversion.idempotencyKey, 'opted_out', now);
      result.suppressed += 1;
      continue;
    }
    if (verdict === 'unknown') {
      store.deferConversion(conversion.idempotencyKey, now + SUPPRESSION_DEFER_MS);
      result.deferred += 1;
      continue;
    }
    const outcome = await sender.send({ ...conversion, clickCapturedAt });
    if (outcome.ok) {
      store.markConversionSent(conversion.idempotencyKey, now);
      result.sent += 1;
      continue;
    }
    if (outcome.defer) {
      // The platform's sender is unconfigured or owner-disabled: the
      // conversion waits for configuration, it does not burn its retry
      // budget on a delivery nobody attempted.
      store.deferConversion(conversion.idempotencyKey, now + SUPPRESSION_DEFER_MS);
      result.deferred += 1;
      continue;
    }
    const dead = !outcome.retryable || conversion.attempts + 1 >= MAX_CONVERSION_ATTEMPTS;
    store.markConversionFailed(conversion.idempotencyKey, {
      attempts: conversion.attempts + 1,
      nextAttemptAt: dead ? now : nextConversionRetryAt(conversion.attempts + 1, now),
      dead,
      error: outcome.error,
    });
    if (dead) result.dead += 1;
    else result.failed += 1;
  }
  return result;
}
