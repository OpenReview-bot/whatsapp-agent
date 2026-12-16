import type { Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import {
  hashIdempotentIdentity,
  type IdempotencyReceiptStore,
} from '../domain/idempotency-receipts';
import { describeErrorDetail, logEvent } from '../observability/safe-log';

/**
 * #454: the route-level half of idempotency receipts. `runIdempotent`
 * wraps one write handler: reserve the key, execute at most once, store
 * the response for replay. Side effects (sends, webhook dispatches, SSE
 * broadcasts) belong inside `execute`, so a replay never re-fires them.
 *
 * Failure semantics mirror DeskcommCRM's helper:
 * - the effect throws → the reservation is released and the error
 *   propagates; the retry executes instead of replaying a failure;
 * - the effect returns a 5xx → same release, nothing is stored;
 * - storing the receipt fails after a successful effect → the success is
 *   still returned (answering an error would make the client retry and
 *   duplicate the effect); the failure is logged;
 * - reserving fails for a reason other than contention → the write
 *   executes unprotected, exactly as it did before receipts existed,
 *   and the failure is logged. Receipts never make a write worse.
 */

export interface IdempotentExecuteResult {
  status: number;
  body: unknown;
  /**
   * Set false for outcomes that must not become the stored receipt: a
   * ledger-level conflict (the key definitively did not execute here) or
   * a transient refusal like 429. The reservation is released instead.
   */
  store?: boolean;
}

export type IdempotentOutcome =
  | { kind: 'executed'; status: number; bodyText: string }
  | { kind: 'replayed'; status: number; bodyText: string }
  | { kind: 'conflict' }
  | { kind: 'in_progress'; retryAfterSeconds: number }
  | { kind: 'invalid_key' };

export interface RunIdempotentOptions {
  /** Receipt scope: who is writing, on which route (API key id or owner session + route). */
  scope: string;
  /** Normalized Idempotency-Key; undefined executes without a receipt. */
  key?: string;
  /** True when a key was sent but normalizeIdempotencyKey rejected it. */
  invalidKey?: boolean;
  /** The validated request identity the hash is taken over (body + defining params). */
  identity: unknown;
  /** Contact this write is about, when the route knows it (data-subject inventory). */
  chatId?: string;
  /** Route label for logs, e.g. 'POST /api/v1/messages'. Never the key or body. */
  route: string;
}

export async function runIdempotent(
  store: IdempotencyReceiptStore,
  options: RunIdempotentOptions,
  execute: () => Promise<IdempotentExecuteResult>,
): Promise<IdempotentOutcome> {
  if (options.invalidKey) return { kind: 'invalid_key' };
  if (!options.key) {
    const result = await execute();
    return { kind: 'executed', status: result.status, bodyText: JSON.stringify(result.body) };
  }
  const key = options.key;
  const requestHash = hashIdempotentIdentity(options.identity);

  let reservation: { reservedAt: number; takeover: boolean };
  try {
    const outcome = store.reserve({
      scope: options.scope,
      key,
      requestHash,
      chatId: options.chatId,
    });
    switch (outcome.kind) {
      case 'replay':
        logEvent('info', 'idempotency_replay', { route: options.route, status: outcome.statusCode });
        return { kind: 'replayed', status: outcome.statusCode, bodyText: outcome.responseJson };
      case 'conflict':
        logEvent('warn', 'idempotency_conflict', { route: options.route });
        return { kind: 'conflict' };
      case 'in_progress':
        logEvent('info', 'idempotency_in_progress', {
          route: options.route,
          retry_after_seconds: outcome.retryAfterSeconds,
        });
        return { kind: 'in_progress', retryAfterSeconds: outcome.retryAfterSeconds };
      case 'reserved':
        reservation = outcome;
        if (outcome.takeover) logEvent('warn', 'idempotency_reservation_takeover', { route: options.route });
        break;
    }
  } catch (error) {
    // A reservation failure that is not contention must not block the
    // effect: behavior falls back to what it was before receipts.
    logEvent('warn', 'idempotency_reserve_failed', { route: options.route, error: describeErrorDetail(error) });
    const result = await execute();
    return { kind: 'executed', status: result.status, bodyText: JSON.stringify(result.body) };
  }

  let result: IdempotentExecuteResult;
  try {
    result = await execute();
  } catch (error) {
    releaseQuietly(store, options, key, reservation.reservedAt);
    throw error;
  }
  const bodyText = JSON.stringify(result.body);
  if (result.store === false || result.status >= 500) {
    releaseQuietly(store, options, key, reservation.reservedAt);
    return { kind: 'executed', status: result.status, bodyText };
  }
  try {
    const stored = store.complete({
      scope: options.scope,
      key,
      reservedAt: reservation.reservedAt,
      statusCode: result.status,
      responseJson: bodyText,
    });
    if (!stored) {
      logEvent('warn', 'idempotency_receipt_superseded', { route: options.route, status: result.status });
    }
  } catch (error) {
    // The effect already happened; a failed receipt write must not turn
    // success into an error the client would retry into a duplicate.
    logEvent('warn', 'idempotency_receipt_write_failed', {
      route: options.route,
      status: result.status,
      error: describeErrorDetail(error),
    });
  }
  return { kind: 'executed', status: result.status, bodyText };
}

function releaseQuietly(
  store: IdempotencyReceiptStore,
  options: RunIdempotentOptions,
  key: string,
  reservedAt: number,
): void {
  try {
    store.release({ scope: options.scope, key, reservedAt });
  } catch (error) {
    logEvent('warn', 'idempotency_release_failed', { route: options.route, error: describeErrorDetail(error) });
  }
}

/** Hono's contentful status codes, for narrowing a stored numeric status without an assertion. */
const CONTENTFUL_STATUSES: ReadonlySet<number> = new Set([
  100, 102, 103,
  200, 201, 202, 203, 206, 207, 208, 226,
  300, 301, 302, 303, 305, 306, 307, 308,
  400, 401, 402, 403, 404, 405, 406, 407, 408, 409, 410, 411, 412, 413, 414, 415, 416, 417, 418,
  421, 422, 423, 424, 425, 426, 428, 429, 431, 451,
  500, 501, 502, 503, 504, 505, 506, 507, 508, 510, 511,
]);

function isContentfulStatus(status: number): status is ContentfulStatusCode {
  return CONTENTFUL_STATUSES.has(status);
}

const CONFLICT_MESSAGE = 'Idempotency-Key was already used with a different request';
const IN_PROGRESS_MESSAGE = 'A request with this Idempotency-Key is still in progress; retry with the same key';
const INVALID_KEY_MESSAGE = 'Idempotency-Key must be 1-255 printable characters';

/**
 * Renders an outcome in the route family's error shape: the public API
 * nests { error: { code, message } }, the dashboard answers a flat
 * { error, code }. Executed and replayed outcomes return the stored body
 * byte for byte; replays carry Idempotency-Replayed: true.
 */
export function respondIdempotent(
  c: Context,
  outcome: IdempotentOutcome,
  shape: 'v1' | 'dashboard',
): Response {
  switch (outcome.kind) {
    case 'executed':
    case 'replayed': {
      c.header('Content-Type', 'application/json');
      if (outcome.kind === 'replayed') c.header('Idempotency-Replayed', 'true');
      // Stored statuses are handler-chosen HTTP codes; the guard covers
      // every one this app returns, and 200 is the unreachable fallback.
      return c.body(outcome.bodyText, isContentfulStatus(outcome.status) ? outcome.status : 200);
    }
    case 'conflict':
      return shape === 'v1'
        ? c.json({ error: { code: 'idempotency_conflict', message: CONFLICT_MESSAGE } }, 409)
        : c.json({ error: CONFLICT_MESSAGE, code: 'idempotency_conflict' }, 409);
    case 'in_progress': {
      c.header('Retry-After', String(outcome.retryAfterSeconds));
      return shape === 'v1'
        ? c.json({ error: { code: 'idempotency_in_progress', message: IN_PROGRESS_MESSAGE } }, 409)
        : c.json({ error: IN_PROGRESS_MESSAGE, code: 'idempotency_in_progress' }, 409);
    }
    case 'invalid_key':
      return shape === 'v1'
        ? c.json({ error: { code: 'idempotency_key_invalid', message: INVALID_KEY_MESSAGE } }, 400)
        : c.json({ error: INVALID_KEY_MESSAGE, code: 'idempotency_key_invalid' }, 400);
    default:
      return c.json({ error: 'Unknown idempotency outcome' }, 500);
  }
}
