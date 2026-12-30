import { describe, expect, it } from 'bun:test';
import { replyDelayOrigin } from '../src/domain/reply-delay-origin';

const MAX = 120_000;
const delayed = (burstCloseAt: number, sampledDelayMs = 90_000) => ({ sourceKind: 'autopilot', pacing: { burstCloseAt, sampledDelayMs } });

describe('reply delay origin (#1040)', () => {
  it('keeps the clock of a delayed reply that a new message withdrew', () => {
    expect(replyDelayOrigin(1_060_000, [delayed(1_000_000)], MAX)).toBe(1_000_000);
  });

  it('keeps the earliest clock across several withdrawals', () => {
    expect(replyDelayOrigin(1_100_000, [delayed(1_050_000), delayed(1_000_000)], MAX)).toBe(1_000_000);
  });

  it('starts a fresh clock when nothing was withdrawn', () => {
    expect(replyDelayOrigin(1_000_000, [], MAX)).toBe(1_000_000);
  });

  it('ignores a clock older than the range', () => {
    expect(replyDelayOrigin(1_000_000, [delayed(1_000_000 - MAX - 1)], MAX)).toBe(1_000_000);
  });

  it('ignores replies that were not delayed or not automatic', () => {
    expect(replyDelayOrigin(1_060_000, [delayed(1_000_000, 0), { sourceKind: 'ui', pacing: { burstCloseAt: 1_000_000, sampledDelayMs: 90_000 } }, { sourceKind: 'autopilot' }], MAX)).toBe(1_060_000);
  });

  it('changes nothing when the owner delay is off', () => {
    expect(replyDelayOrigin(1_060_000, [delayed(1_000_000)], 0)).toBe(1_060_000);
  });
});
