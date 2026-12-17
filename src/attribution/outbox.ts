import type { AttributionStore } from './store';
import type { PlannedConversion } from './conversions';

/**
 * #463: the delivery ledger. A conversion is written down before anything is sent, so a
 * restart cannot lose it and a repeat sync cannot send it twice. The sender is a seam:
 * nothing here knows how to reach Meta or Google, and with no sender configured the
 * ledger simply holds the conversions as pending.
 */
export interface ConversionSender {
  send(conversion: PlannedConversion): Promise<{ ok: true } | { ok: false; retryable: boolean; error: string }>;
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
 */
export type DueConversion = PlannedConversion & { attempts: number; enqueuedAt: number };

export interface FlushResult {
  sent: number;
  failed: number;
  dead: number;
}

/**
 * Delivers the conversions that are due. A retryable failure backs off along the ladder;
 * a permanent one (a 4xx from the platform, for instance) is dead immediately, because
 * retrying a rejected payload only wastes the retry budget. Nothing is deleted: a dead
 * conversion stays in the ledger for the owner to see.
 */
export async function flushConversions(
  store: AttributionStore,
  sender: ConversionSender,
  now = Date.now(),
  limit = 25
): Promise<FlushResult> {
  const result: FlushResult = { sent: 0, failed: 0, dead: 0 };
  for (const conversion of store.dueConversions(now, limit)) {
    const outcome = await sender.send(conversion);
    if (outcome.ok) {
      store.markConversionSent(conversion.idempotencyKey, now);
      result.sent += 1;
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
