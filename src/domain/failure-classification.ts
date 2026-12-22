/**
 * Shared permanent-vs-transient failure classification for inbound durability
 * (webhook archive replay and inbound job retries). Inspired by DeskcommCRM
 * `lib/waha/falha-transitoria.ts`: permanent = schema/validation/identity
 * failures that no retry can fix; transient = DB contention, timeouts,
 * network and provider 5xx/429. In doubt, transient — a retryable failure
 * must never be dead-lettered on a guess.
 */

export type FailureClass = 'permanent' | 'transient';

/** Archive replay ladder: 1m / 5m / 15m / 1h, then dead (max 5 attempts). */
export const ARCHIVE_RETRY_LADDER_MS: readonly number[] = [60_000, 300_000, 900_000, 3_600_000];

/** Inbound job retry ladder: 30s / 2m / 10m / 30m, then dead (max 5 attempts). */
export const INBOUND_JOB_RETRY_LADDER_MS: readonly number[] = [30_000, 120_000, 600_000, 1_800_000];

export const MAX_ARCHIVE_ATTEMPTS = 5;
export const MAX_INBOUND_JOB_ATTEMPTS = 5;

/** Accepted rows older than this are dead-lettered instead of replayed. */
export const ARCHIVE_INGESTION_WINDOW_MS = 6 * 3_600_000;

/**
 * Delay before the next attempt, or undefined when the ladder is exhausted.
 * `attemptsSoFar` is the number of attempts already made (>= 1 after a failure).
 */
export function nextRetryDelayMs(ladder: readonly number[], attemptsSoFar: number): number | undefined {
  if (!Number.isSafeInteger(attemptsSoFar) || attemptsSoFar < 1) return ladder[0];
  return ladder[attemptsSoFar - 1];
}

const PERMANENT_CODES = new Set([
  'signature_invalid',
  'signature_missing',
  'identity_mismatch',
  'invalid_envelope',
  'invalid_entry',
  'invalid_change',
  'malformed_json',
  'unsupported_message_type',
  'unsupported_status_type',
  'invalid_message_id',
  'invalid_sender',
  'invalid_timestamp',
  'empty_message_body',
  'payload_too_large',
  'too_many_events',
  'validation_error',
  'schema_error',
  'identity_error',
  // #493: a proven not-on-WhatsApp verdict; retrying cannot register the number.
  'not_on_whatsapp',
]);

const TRANSIENT_CODES = new Set([
  'sqlite_busy',
  'sqlite_locked',
  'database_busy',
  'handler_unavailable',
  'processing_unavailable',
  'unresolved_lid',
  'missing_message_body',
  'message_stub',
  'parse_exception',
  'timeout',
  'network_error',
  'provider_unavailable',
]);

const PERMANENT_PATTERNS: readonly RegExp[] = [
  /not on whatsapp/i,
  /invalid webhook/i,
  /malformed json/i,
  /signature/i,
  /identity mismatch/i,
  /unsupported/i,
  /validation/i,
  /schema/i,
  /payload too large/i,
  /too many webhook events/i,
];

const TRANSIENT_PATTERNS: readonly RegExp[] = [
  /database is locked/i,
  /sqlite_busy/i,
  /busy/i,
  /timeout|timed out/i,
  /fetch failed/i,
  /network/i,
  /econnreset|econnrefused|enotfound|socket/i,
  /unavailable/i,
  /temporarily/i,
];

function codeOf(error: unknown): string | undefined {
  if (error !== null && typeof error === 'object') {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && code) return code.toLowerCase();
  }
  return undefined;
}

function statusOf(error: unknown): number | undefined {
  if (error !== null && typeof error === 'object') {
    const status = (error as { status?: unknown }).status;
    if (typeof status === 'number' && Number.isSafeInteger(status)) return status;
  }
  return undefined;
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  return '';
}

/**
 * Classify a failure for retry decisions. Structured codes win over HTTP
 * status, which wins over message heuristics. Unknown failures are
 * transient ("in doubt, transient").
 */
export function classifyFailure(error: unknown): FailureClass {
  const code = codeOf(error);
  if (code) {
    if (PERMANENT_CODES.has(code) || code.startsWith('parser_drop')) return 'permanent';
    if (TRANSIENT_CODES.has(code)) return 'transient';
  }
  const status = statusOf(error);
  if (status !== undefined) {
    if (status === 429 || status >= 500) return 'transient';
    if (status >= 400) return 'permanent';
  }
  const message = messageOf(error);
  if (message) {
    if (TRANSIENT_PATTERNS.some(pattern => pattern.test(message))) return 'transient';
    if (PERMANENT_PATTERNS.some(pattern => pattern.test(message))) return 'permanent';
  }
  return 'transient';
}

/**
 * Outbound CRM webhook delivery (#453): the receiver rejected this delivery
 * in a way no retry can fix (bad request, auth, gone, unprocessable).
 * Deliberately narrower than `classifyFailure`'s generic 4xx rule — a
 * webhook receiver answering 402/405/409/425 may accept the same delivery
 * later, so those stay transient ("in doubt, retry").
 */
export const WEBHOOK_PERMANENT_HTTP_STATUSES: ReadonlySet<number> = new Set([400, 401, 403, 404, 410, 422]);

/** Classify an outbound webhook HTTP status for the delivery retry ladder. */
export function classifyWebhookHttpStatus(statusCode?: number): FailureClass {
  return statusCode !== undefined && WEBHOOK_PERMANENT_HTTP_STATUSES.has(statusCode)
    ? 'permanent'
    : 'transient';
}

/** Reason-code helper: `parser_drop:<code>` classifies permanent but stays manually replayable. */
export function isParserDropReason(reasonCode: string | undefined): boolean {
  return typeof reasonCode === 'string' && reasonCode.startsWith('parser_drop');
}
