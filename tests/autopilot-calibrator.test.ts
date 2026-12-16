import { describe, expect, it } from 'bun:test';
import {
  calibrateAll,
  calibrateIntent,
  calibrateThreshold,
  editRatio,
  effectiveThreshold,
  outcomeFromDraft,
  wilsonLowerBound,
  type DraftOutcome
} from '../src/domain/autopilot-calibrator';

// #297: a threshold learned from the owner's own decisions, with a conservative bound and no opinion
// when the data is thin.

const options = { targetErrorRate: 0.05, minSamples: 20, minBinSamples: 5, hardFloor: 0.75 };
const row = (modelConfidence: number, outcome: DraftOutcome['outcome'], intent = 'general_faq'): DraftOutcome => ({ intent, modelConfidence, outcome });

describe('how far the owner moved a draft (#297)', () => {
  it('is zero for an untouched approval and one for a full rewrite', () => {
    expect(editRatio('الرد كما هو', 'الرد كما هو')).toBe(0);
    expect(editRatio('abc', 'xyz')).toBe(1);
  });

  it('is proportional for a partial edit', () => {
    expect(editRatio('hello world', 'hello there')).toBeCloseTo(5 / 11, 5);
  });

  it('treats two empty texts as identical and trims first', () => {
    expect(editRatio('', '')).toBe(0);
    expect(editRatio('  same  ', 'same')).toBe(0);
  });

  it('never exceeds one, even when the rewrite is much longer', () => {
    expect(editRatio('a', 'a'.repeat(50))).toBeLessThanOrEqual(1);
  });
});

describe('the Wilson lower bound (#297)', () => {
  it('is below the observed rate and rises with the sample', () => {
    expect(wilsonLowerBound(3, 3)).toBeLessThan(1);
    expect(wilsonLowerBound(300, 300)).toBeGreaterThan(wilsonLowerBound(3, 3));
  });

  it('is zero with no rows', () => {
    expect(wilsonLowerBound(0, 0)).toBe(0);
  });
});

describe('choosing a threshold from outcomes (#297)', () => {
  it('has no opinion below the sample minimum', () => {
    const thin = Array.from({ length: 5 }, () => row(0.95, 'accepted_as_is'));
    expect(calibrateThreshold(thin, options)).toBeUndefined();
  });

  it('raises the bar when low-confidence drafts were usually changed', () => {
    const outcomes: DraftOutcome[] = [
      ...Array.from({ length: 20 }, () => row(0.76, 'accepted_edited')),
      ...Array.from({ length: 20 }, () => row(0.96, 'accepted_as_is'))
    ];
    const threshold = calibrateThreshold(outcomes, options);
    expect(threshold).toBeDefined();
    expect(threshold).toBeGreaterThan(0.8);
  });

  it('keeps the configured floor when the owner is happy everywhere', () => {
    // The bound is conservative on purpose: a few dozen untouched approvals are not yet proof of a 5%
    // error rate, so the test uses a sample where they are.
    const outcomes = Array.from({ length: 200 }, () => row(0.8, 'accepted_as_is'));
    // The lowest confidence actually observed: the data says nothing about 0.75 to 0.8, so the bar sits
    // at the bottom of the bin that was observed, never under the configured floor.
    expect(calibrateThreshold(outcomes, options)).toBe(0.8);
    expect(calibrateThreshold(outcomes, options)).toBeGreaterThanOrEqual(options.hardFloor);
  });

  it('ignores rows below the floor, and never returns a threshold under it', () => {
    // Nothing at or above the floor was ever sent, so there is nothing to learn from.
    expect(calibrateThreshold(Array.from({ length: 40 }, () => row(0.4, 'accepted_as_is')), options)).toBeUndefined();
    const mixed = [
      ...Array.from({ length: 200 }, () => row(0.8, 'accepted_as_is')),
      ...Array.from({ length: 40 }, () => row(0.5, 'rejected'))
    ];
    expect(calibrateThreshold(mixed, options)).toBeGreaterThanOrEqual(options.hardFloor);
  });

  it('refuses to send at all when nothing clears the target', () => {
    const outcomes = Array.from({ length: 40 }, () => row(0.99, 'rejected'));
    expect(calibrateThreshold(outcomes, options)).toBe(1);
  });

  it('meets the target error rate on rows it did not choose from', () => {
    // A brand whose replies are changed half the time below 0.9 and almost never above it.
    const training: DraftOutcome[] = [];
    for (let index = 0; index < 400; index += 1) {
      training.push(row(0.8, index % 2 === 0 ? 'accepted_edited' : 'accepted_as_is'));
      training.push(row(0.95, index % 100 === 0 ? 'accepted_edited' : 'accepted_as_is'));
    }
    const threshold = calibrateThreshold(training, options);
    expect(threshold).toBeDefined();
    const heldOut: DraftOutcome[] = [];
    for (let index = 0; index < 600; index += 1) {
      heldOut.push(row(0.8, index % 2 === 0 ? 'accepted_edited' : 'accepted_as_is'));
      heldOut.push(row(0.95, index % 100 === 0 ? 'accepted_edited' : 'accepted_as_is'));
    }
    const sent = heldOut.filter((outcome) => outcome.modelConfidence >= (threshold ?? 1));
    const errorRate = sent.filter((outcome) => outcome.outcome !== 'accepted_as_is').length / sent.length;
    expect(errorRate).toBeLessThanOrEqual(options.targetErrorRate);
  });
});

describe('per-intent calibration (#297)', () => {
  it('reports the samples and the measured error at the chosen threshold', () => {
    const outcomes = Array.from({ length: 200 }, () => row(0.96, 'accepted_as_is'));
    const calibrated = calibrateIntent('general_faq', outcomes, options);
    expect(calibrated?.intent).toBe('general_faq');
    expect(calibrated?.samples).toBe(200);
    expect(calibrated?.measuredErrorRate).toBe(0);
  });

  it('leaves an intent out when its rows are too few, and keeps the others', () => {
    const outcomes: DraftOutcome[] = [
      ...Array.from({ length: 200 }, () => row(0.96, 'accepted_as_is', 'general_faq')),
      ...Array.from({ length: 3 }, () => row(0.96, 'accepted_as_is', 'sensitive_inquiry'))
    ];
    const calibrated = calibrateAll(outcomes, options);
    expect(calibrated.has('general_faq')).toBe(true);
    expect(calibrated.has('sensitive_inquiry')).toBe(false);
  });

  it('falls back to the configured floor for an intent with no calibration', () => {
    const calibrated = calibrateAll([], options);
    expect(effectiveThreshold(calibrated, 'general_faq', 0.75)).toBe(0.75);
  });

  it('uses the calibrated threshold when it is higher than the floor', () => {
    const calibrated = calibrateAll(
      [...Array.from({ length: 60 }, () => row(0.76, 'accepted_edited')), ...Array.from({ length: 200 }, () => row(0.96, 'accepted_as_is'))],
      options
    );
    expect(effectiveThreshold(calibrated, 'general_faq', 0.75)).toBeGreaterThan(0.75);
  });
});

describe('one row from one decided draft (#297)', () => {
  it('has no row while the draft is still pending', () => {
    expect(outcomeFromDraft('general_faq', 0.9, { proposedReply: 'a', status: 'pending' })).toBeUndefined();
  });

  it('counts an approval with the same text as untouched', () => {
    const decided = outcomeFromDraft('general_faq', 0.9, { proposedReply: 'الرد', finalText: 'الرد', status: 'approved' });
    expect(decided).toEqual({ intent: 'general_faq', modelConfidence: 0.9, outcome: 'accepted_as_is', editRatio: 0 });
  });

  it('counts an approval with different text as an edit, with how far it moved', () => {
    const decided = outcomeFromDraft('general_faq', 0.9, { proposedReply: 'hello world', finalText: 'hello there', status: 'approved' });
    expect(decided?.outcome).toBe('accepted_edited');
    expect(decided?.editRatio).toBeCloseTo(5 / 11, 5);
  });

  it('counts a rejection as a full rewrite', () => {
    const decided = outcomeFromDraft('general_faq', 0.9, { proposedReply: 'الرد', status: 'rejected' });
    expect(decided?.outcome).toBe('rejected');
    expect(decided?.editRatio).toBe(1);
  });

  it('treats a sent draft with no recorded final text as untouched', () => {
    const decided = outcomeFromDraft('general_faq', 0.9, { proposedReply: 'الرد', status: 'sent' });
    expect(decided?.outcome).toBe('accepted_as_is');
  });

  it('feeds the calibrator once there are enough decided drafts', () => {
    const rows = [
      ...Array.from({ length: 60 }, () => outcomeFromDraft('general_faq', 0.76, { proposedReply: 'a', finalText: 'b', status: 'approved' })),
      ...Array.from({ length: 200 }, () => outcomeFromDraft('general_faq', 0.96, { proposedReply: 'a', finalText: 'a', status: 'approved' }))
    ].filter((entry): entry is DraftOutcome => entry !== undefined);
    expect(calibrateThreshold(rows, options)).toBeGreaterThan(0.8);
  });
});
