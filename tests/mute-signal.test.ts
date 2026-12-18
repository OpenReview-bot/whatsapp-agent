import { describe, expect, it } from 'bun:test';
import {
  MUTE_ACK_DEADLINE_MS,
  MUTE_WINDOW_MS,
  STUCK_CONNECTING_MS,
  evaluateMuteSignal,
  evaluateStuckConnecting,
  isTransportClassFailureCode,
  planRecycle,
  type MuteFacts,
} from '../src/transport/mute-signal';

const NOW = 1_800_000_000_000;
const MIN = 60_000;

function baileys(overrides: Partial<MuteFacts> = {}): MuteFacts {
  return {
    now: NOW,
    mode: 'baileys',
    state: 'connected',
    connectedSince: NOW - 3 * 60 * MIN,
    lastInboundAt: NOW - 3 * 60 * MIN,
    lastReceiptAt: null,
    sends: [],
    transportFailures: [],
    ...overrides,
  };
}

describe('#451 mute signal (Baileys, ack-based)', () => {
  it('two sends stuck below server ack with an hour of silence is mute', () => {
    const result = evaluateMuteSignal(baileys({
      sends: [
        { sentAt: NOW - 30 * MIN, ackLevel: 0 },
        { sentAt: NOW - 20 * MIN, ackLevel: 0 },
      ],
    }));
    expect(result.mute).toBe(true);
    expect(result.unackedCount).toBe(2);
    expect(result.episodeAgeMs).toBe(3 * 60 * MIN);
    expect(result.capability).toBe('ack');
  });

  it('a send with server ack (ack>=1) never counts — recipient phone off is not mute', () => {
    const result = evaluateMuteSignal(baileys({
      sends: [
        { sentAt: NOW - 30 * MIN, ackLevel: 1 },
        { sentAt: NOW - 20 * MIN, ackLevel: 1 },
        { sentAt: NOW - 15 * MIN, ackLevel: 1 },
      ],
    }));
    expect(result.mute).toBe(false);
    expect(result.unackedCount).toBe(0);
  });

  it('one unacked send is below the minimum-traffic guard', () => {
    const result = evaluateMuteSignal(baileys({
      sends: [{ sentAt: NOW - 30 * MIN, ackLevel: 0 }],
    }));
    expect(result.mute).toBe(false);
    expect(result.reason).toBe('insufficient-traffic');
  });

  it('a quiet socket with no sends is never mute', () => {
    expect(evaluateMuteSignal(baileys()).mute).toBe(false);
  });

  it('unacked sends younger than the ack deadline do not count yet', () => {
    const result = evaluateMuteSignal(baileys({
      sends: [
        { sentAt: NOW - (MUTE_ACK_DEADLINE_MS - MIN), ackLevel: 0 },
        { sentAt: NOW - (MUTE_ACK_DEADLINE_MS - MIN), ackLevel: 0 },
      ],
    }));
    expect(result.mute).toBe(false);
    expect(result.unackedCount).toBe(0);
  });

  it('silence shorter than the mute window is not mute even with unacked sends', () => {
    const result = evaluateMuteSignal(baileys({
      lastInboundAt: NOW - (MUTE_WINDOW_MS - MIN),
      sends: [
        { sentAt: NOW - 30 * MIN, ackLevel: 0 },
        { sentAt: NOW - 20 * MIN, ackLevel: 0 },
      ],
    }));
    expect(result.mute).toBe(false);
    expect(result.reason).toBe('confirmed-recently');
  });

  it('a receipt after the sends resets the episode', () => {
    const result = evaluateMuteSignal(baileys({
      lastReceiptAt: NOW - 5 * MIN,
      sends: [
        { sentAt: NOW - 30 * MIN, ackLevel: 0 },
        { sentAt: NOW - 20 * MIN, ackLevel: 0 },
      ],
    }));
    expect(result.mute).toBe(false);
    expect(result.unackedCount).toBe(0);
  });

  it('an inbound message after the sends resets the episode', () => {
    const result = evaluateMuteSignal(baileys({
      lastInboundAt: NOW - 2 * MIN,
      sends: [
        { sentAt: NOW - 30 * MIN, ackLevel: 0 },
        { sentAt: NOW - 20 * MIN, ackLevel: 0 },
      ],
    }));
    expect(result.mute).toBe(false);
  });

  it('sends from before the last confirmation belong to a closed episode', () => {
    const result = evaluateMuteSignal(baileys({
      lastInboundAt: NOW - 70 * MIN,
      sends: [
        { sentAt: NOW - 90 * MIN, ackLevel: 0 },
        { sentAt: NOW - 80 * MIN, ackLevel: 0 },
      ],
    }));
    expect(result.mute).toBe(false);
    expect(result.unackedCount).toBe(0);
  });

  it('a socket that is not connected cannot be mute', () => {
    for (const state of ['disconnected', 'connecting', 'qr_ready', 'pairing_code_ready', 'failed']) {
      const result = evaluateMuteSignal(baileys({
        state,
        sends: [
          { sentAt: NOW - 30 * MIN, ackLevel: 0 },
          { sentAt: NOW - 20 * MIN, ackLevel: 0 },
        ],
      }));
      expect(result.mute).toBe(false);
      expect(result.reason).toBe('not-connected');
    }
  });

  it('connection open is the baseline when nothing was ever received', () => {
    const result = evaluateMuteSignal(baileys({
      connectedSince: NOW - 90 * MIN,
      lastInboundAt: null,
      sends: [
        { sentAt: NOW - 30 * MIN, ackLevel: 0 },
        { sentAt: NOW - 20 * MIN, ackLevel: 0 },
      ],
    }));
    expect(result.mute).toBe(true);
    expect(result.episodeAgeMs).toBe(90 * MIN);
  });

  it('without any baseline the signal stays silent instead of guessing', () => {
    const result = evaluateMuteSignal(baileys({
      connectedSince: null,
      lastInboundAt: null,
      sends: [
        { sentAt: NOW - 30 * MIN, ackLevel: 0 },
        { sentAt: NOW - 20 * MIN, ackLevel: 0 },
      ],
    }));
    expect(result.mute).toBe(false);
    expect(result.reason).toBe('no-baseline');
  });
});

function meta(overrides: Partial<MuteFacts> = {}): MuteFacts {
  return {
    now: NOW,
    mode: 'meta-cloud',
    state: 'meta-cloud',
    connectedSince: NOW - 3 * 60 * MIN,
    lastInboundAt: NOW - 3 * 60 * MIN,
    lastReceiptAt: null,
    sends: [],
    transportFailures: [],
    ...overrides,
  };
}

describe('#451 mute signal (Meta, webhook silence + transport failures)', () => {

  it('webhook silence plus two transport-class failures is mute', () => {
    const result = evaluateMuteSignal(meta({
      transportFailures: [{ failedAt: NOW - 30 * MIN }, { failedAt: NOW - 10 * MIN }],
    }));
    expect(result.mute).toBe(true);
    expect(result.capability).toBe('webhook-silence');
    expect(result.transportFailureCount).toBe(2);
  });

  it('webhook silence alone (a quiet number) is not mute', () => {
    expect(evaluateMuteSignal(meta()).mute).toBe(false);
  });

  it('one transport failure is below the guard', () => {
    const result = evaluateMuteSignal(meta({ transportFailures: [{ failedAt: NOW - 10 * MIN }] }));
    expect(result.mute).toBe(false);
    expect(result.reason).toBe('insufficient-traffic');
  });

  it('a recent webhook resets the episode', () => {
    const result = evaluateMuteSignal(meta({
      lastInboundAt: NOW - 5 * MIN,
      transportFailures: [{ failedAt: NOW - 30 * MIN }, { failedAt: NOW - 10 * MIN }],
    }));
    expect(result.mute).toBe(false);
  });

  it('classifies only transport/meta-side failure codes as transport-class', () => {
    expect(isTransportClassFailureCode('meta_retryable_131056')).toBe(true);
    expect(isTransportClassFailureCode('meta_meta_side_500')).toBe(true);
    expect(isTransportClassFailureCode('meta_fix_config_190')).toBe(false);
    expect(isTransportClassFailureCode('meta_recipient_131030')).toBe(false);
    expect(isTransportClassFailureCode('contact_erased')).toBe(false);
    expect(isTransportClassFailureCode(undefined)).toBe(false);
  });
});

describe('#451 stuck-connecting and recycle planning', () => {
  it('connecting past the shared deadline is stuck', () => {
    expect(evaluateStuckConnecting({ now: NOW, state: 'connecting', stateChangedAt: NOW - STUCK_CONNECTING_MS - 1 }).stuck).toBe(true);
    expect(evaluateStuckConnecting({ now: NOW, state: 'connecting', stateChangedAt: NOW - STUCK_CONNECTING_MS + MIN }).stuck).toBe(false);
    expect(evaluateStuckConnecting({ now: NOW, state: 'connected', stateChangedAt: NOW - 10 * STUCK_CONNECTING_MS }).stuck).toBe(false);
  });

  it('allows a first recycle of a connected socket', () => {
    const plan = planRecycle({ now: NOW, state: 'connected', attempts: [] });
    expect(plan.allowed).toBe(true);
    expect(plan.reason).toBe('ok');
  });

  it('enforces the minimum gap between recycles', () => {
    const plan = planRecycle({ now: NOW, state: 'connected', attempts: [NOW - 2 * MIN] });
    expect(plan.allowed).toBe(false);
    expect(plan.reason).toBe('too-soon');
    expect(plan.nextAllowedAt).toBe(NOW + 3 * MIN);
  });

  it('caps recycles at two per rolling hour', () => {
    const plan = planRecycle({ now: NOW, state: 'connected', attempts: [NOW - 50 * MIN, NOW - 10 * MIN] });
    expect(plan.allowed).toBe(false);
    expect(plan.reason).toBe('cap-exhausted');
    expect(plan.attemptsInWindow).toBe(2);
  });

  it('attempts older than the window no longer count against the cap', () => {
    const plan = planRecycle({ now: NOW, state: 'connected', attempts: [NOW - 61 * MIN, NOW - 62 * MIN] });
    expect(plan.allowed).toBe(true);
    expect(plan.attemptsInWindow).toBe(0);
  });

  it('never recycles QR, pairing, failed or disconnected states', () => {
    for (const state of ['qr_ready', 'pairing_code_ready', 'failed', 'disconnected']) {
      const plan = planRecycle({ now: NOW, state, attempts: [] });
      expect(plan.allowed).toBe(false);
      expect(plan.reason).toBe('state-excluded');
    }
  });

  it('recycles a connecting socket only when it is stuck', () => {
    expect(planRecycle({ now: NOW, state: 'connecting', attempts: [] }).allowed).toBe(false);
    expect(planRecycle({ now: NOW, state: 'connecting', stuckConnecting: true, attempts: [] }).allowed).toBe(true);
  });
});
