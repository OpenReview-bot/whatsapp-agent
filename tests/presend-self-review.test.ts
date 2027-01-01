import { describe, expect, it } from 'bun:test';
import { computePresendTimeoutBudgetMs, runPresendSelfReview } from '../src/agent/presend-self-review';
import { decodeAssistantSettings } from '../src/domain/assistant-settings';

describe('pre-send self-review (#1040 item 8)', () => {
  it('computes timeout budget strictly inside remaining wait headroom', () => {
    expect(computePresendTimeoutBudgetMs(3_000)).toBe(0);
    expect(computePresendTimeoutBudgetMs(6_000)).toBe(4_500);
    expect(computePresendTimeoutBudgetMs(60_000)).toBe(5_000);
  });

  it('skips when disabled or headroom is insufficient without calling reviewer', async () => {
    let called = false;
    const reviewer = async () => {
      called = true;
      return 'rewritten';
    };

    const disabled = await runPresendSelfReview({
      enabled: false,
      draftText: 'original draft',
      remainingWaitMs: 30_000,
      reviewer,
    });
    expect(disabled).toEqual({ text: 'original draft', outcome: 'skipped_disabled', timeoutBudgetMs: 0 });

    const tight = await runPresendSelfReview({
      enabled: true,
      draftText: 'original draft',
      remainingWaitMs: 2_000,
      reviewer,
    });
    expect(tight).toEqual({ text: 'original draft', outcome: 'skipped_no_headroom', timeoutBudgetMs: 0 });
    expect(called).toBe(false);
  });

  it('applies non-empty reviewer output within timeout budget', async () => {
    const result = await runPresendSelfReview({
      enabled: true,
      draftText: 'raw draft',
      remainingWaitMs: 12_000,
      reviewer: async () => '  polished draft  ',
    });
    expect(result).toEqual({ text: 'polished draft', outcome: 'applied', timeoutBudgetMs: 5_000 });
  });

  it('fails open to original draft on timeout, error, or empty output', async () => {
    const timedOut = await runPresendSelfReview({
      enabled: true,
      draftText: 'original draft',
      remainingWaitMs: 100,
      minHeadroomMs: 50,
      maxTimeoutMs: 40,
      safetyBufferMs: 10,
      reviewer: async (_text, signal) =>
        new Promise<string>((resolve, reject) => {
          const timer = setTimeout(() => resolve('late rewrite'), 500);
          signal.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(new Error('aborted'));
          });
        }),
    });
    expect(timedOut.text).toBe('original draft');
    expect(timedOut.outcome).toBe('fallback_timeout');

    const errored = await runPresendSelfReview({
      enabled: true,
      draftText: 'original draft',
      remainingWaitMs: 10_000,
      reviewer: async () => {
        throw new Error('provider down');
      },
    });
    expect(errored.text).toBe('original draft');
    expect(errored.outcome).toBe('fallback_error');

    const empty = await runPresendSelfReview({
      enabled: true,
      draftText: 'original draft',
      remainingWaitMs: 10_000,
      reviewer: async () => '   ',
    });
    expect(empty.text).toBe('original draft');
    expect(empty.outcome).toBe('fallback_empty');
  });

  it('validates presendSelfReviewEnabled boolean in decodeAssistantSettings', () => {
    expect(decodeAssistantSettings({ persona: { presendSelfReviewEnabled: true } })).toEqual({
      persona: { presendSelfReviewEnabled: true },
    });
    expect(decodeAssistantSettings({ persona: { presendSelfReviewEnabled: 'on' } })).toBeNull();
  });
});
