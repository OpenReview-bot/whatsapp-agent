/**
 * #1040 item 8: bounded, fail-open pre-send self-review pass executed inside
 * remaining `replyDelay` headroom. Never extends the wait deadline and always
 * falls back to the original draft on timeout, error, or empty output.
 */
export const DEFAULT_PRESEND_MIN_HEADROOM_MS = 6_000;
export const DEFAULT_PRESEND_MAX_TIMEOUT_MS = 5_000;
export const DEFAULT_PRESEND_SAFETY_BUFFER_MS = 1_500;

export type PresendReviewOutcome =
  | 'applied'
  | 'skipped_disabled'
  | 'skipped_no_headroom'
  | 'fallback_timeout'
  | 'fallback_error'
  | 'fallback_empty';

export interface PresendSelfReviewInput {
  readonly enabled: boolean;
  readonly draftText: string;
  readonly remainingWaitMs: number;
  readonly minHeadroomMs?: number;
  readonly maxTimeoutMs?: number;
  readonly safetyBufferMs?: number;
  readonly reviewer: (draftText: string, signal: AbortSignal) => Promise<string | null | undefined>;
}

export interface PresendSelfReviewResult {
  readonly text: string;
  readonly outcome: PresendReviewOutcome;
  readonly timeoutBudgetMs: number;
}

export function computePresendTimeoutBudgetMs(
  remainingWaitMs: number,
  minHeadroomMs: number = DEFAULT_PRESEND_MIN_HEADROOM_MS,
  maxTimeoutMs: number = DEFAULT_PRESEND_MAX_TIMEOUT_MS,
  safetyBufferMs: number = DEFAULT_PRESEND_SAFETY_BUFFER_MS,
): number {
  if (!Number.isFinite(remainingWaitMs) || remainingWaitMs < minHeadroomMs) return 0;
  const available = Math.floor(remainingWaitMs - safetyBufferMs);
  if (available <= 0) return 0;
  return Math.min(Math.max(1, Math.floor(maxTimeoutMs)), available);
}

export async function runPresendSelfReview(input: PresendSelfReviewInput): Promise<PresendSelfReviewResult> {
  if (!input.enabled) {
    return { text: input.draftText, outcome: 'skipped_disabled', timeoutBudgetMs: 0 };
  }
  const budgetMs = computePresendTimeoutBudgetMs(
    input.remainingWaitMs,
    input.minHeadroomMs,
    input.maxTimeoutMs,
    input.safetyBufferMs,
  );
  if (budgetMs <= 0 || !input.draftText.trim()) {
    return { text: input.draftText, outcome: 'skipped_no_headroom', timeoutBudgetMs: 0 };
  }

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;

  const timeoutPromise = new Promise<'__timeout__'>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      resolve('__timeout__');
    }, budgetMs);
  });

  try {
    const candidate = await Promise.race([
      input.reviewer(input.draftText, controller.signal),
      timeoutPromise,
    ]);
    if (timedOut || candidate === '__timeout__') {
      return { text: input.draftText, outcome: 'fallback_timeout', timeoutBudgetMs: budgetMs };
    }
    const trimmed = typeof candidate === 'string' ? candidate.trim() : '';
    if (!trimmed) {
      return { text: input.draftText, outcome: 'fallback_empty', timeoutBudgetMs: budgetMs };
    }
    return { text: trimmed, outcome: 'applied', timeoutBudgetMs: budgetMs };
  } catch {
    return {
      text: input.draftText,
      outcome: timedOut ? 'fallback_timeout' : 'fallback_error',
      timeoutBudgetMs: budgetMs,
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
