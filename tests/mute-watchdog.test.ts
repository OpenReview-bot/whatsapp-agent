import { describe, expect, it } from 'bun:test';
import { MemoryStore } from '../src/domain/memory-store';
import { MuteWatchdog, type WatchdogAlert } from '../src/transport/mute-watchdog';
import type { MuteSendEvidence } from '../src/transport/mute-signal';
import { testDataDir } from './helpers/test-data-dir';

const MIN = 60_000;
const T0 = 1_800_000_000_000;

function harness(options: {
  mode?: 'baileys' | 'meta-cloud';
  dataDir?: string;
  sends?: MuteSendEvidence[];
  transportFailures?: { failedAt: number }[];
  recycleResult?: boolean;
} = {}) {
  const memoryStore = new MemoryStore({ dataDir: options.dataDir ?? ':memory:' });
  const store = memoryStore.getTransportHealthStore();
  const alerts: WatchdogAlert[] = [];
  let resolved = 0;
  let recycles = 0;
  let now = T0;
  const watchdog = new MuteWatchdog({
    mode: options.mode ?? 'baileys',
    store,
    getEvidence: () => ({
      sends: options.sends ?? [],
      transportFailures: options.transportFailures ?? [],
    }),
    recycle: async () => {
      recycles++;
      return options.recycleResult ?? true;
    },
    onAlert: (alert) => alerts.push(alert),
    onAlertResolved: () => { resolved++; },
    now: () => now,
  });
  return {
    memoryStore, store, watchdog, alerts,
    get resolved() { return resolved; },
    get recycles() { return recycles; },
    setNow(value: number) { now = value; },
    get now() { return now; },
  };
}

function muteSetup(h: ReturnType<typeof harness>) {
  h.store.recordState('connected', T0 - 3 * 60 * MIN);
  h.store.recordInbound(T0 - 3 * 60 * MIN);
}

const unacked: MuteSendEvidence[] = [
  { sentAt: T0 - 30 * MIN, ackLevel: 0 },
  { sentAt: T0 - 20 * MIN, ackLevel: 0 },
];

describe('#451 transport health store durability', () => {
  it('persists timestamps, recycle attempts and alert state across a restart', () => {
    const dir = testDataDir('mute-store');
    const first = new MemoryStore({ dataDir: dir });
    const store = first.getTransportHealthStore();
    store.recordState('connected', T0);
    store.recordInbound(T0 + MIN);
    store.recordReceipt(T0 + 2 * MIN);
    store.recordRecycleAttempt(T0 + 3 * MIN, 'mute');
    store.recordRecycleAttempt(T0 + 4 * MIN, 'mute');
    expect(store.raiseAlert(T0, T0 + 5 * MIN)).toBe(true);
    first.close();

    const second = new MemoryStore({ dataDir: dir });
    const reopened = second.getTransportHealthStore();
    const snapshot = reopened.snapshot();
    expect(snapshot.state).toBe('connected');
    expect(snapshot.stateChangedAt).toBe(T0);
    expect(snapshot.lastInboundAt).toBe(T0 + MIN);
    expect(snapshot.lastReceiptAt).toBe(T0 + 2 * MIN);
    expect(snapshot.alertActiveSince).toBe(T0 + 5 * MIN);
    expect(reopened.recycleAttempts(T0)).toEqual([T0 + 3 * MIN, T0 + 4 * MIN]);
    second.close();
  });

  it('stateChangedAt only moves when the state value changes', () => {
    const h = harness();
    h.store.recordState('connecting', T0);
    h.store.recordState('connecting', T0 + MIN);
    expect(h.store.snapshot().stateChangedAt).toBe(T0);
    h.store.recordState('connected', T0 + 2 * MIN);
    expect(h.store.snapshot().stateChangedAt).toBe(T0 + 2 * MIN);
    h.memoryStore.close();
  });

  it('timestamps never move backwards', () => {
    const h = harness();
    h.store.recordInbound(T0 + 10 * MIN);
    h.store.recordInbound(T0);
    expect(h.store.snapshot().lastInboundAt).toBe(T0 + 10 * MIN);
    h.memoryStore.close();
  });
});

describe('#451 mute watchdog sweep', () => {
  it('recycles a mute connected socket once and records the attempt durably', async () => {
    const h = harness({ sends: unacked });
    muteSetup(h);
    const outcome = await h.watchdog.sweep();
    expect(outcome.action).toBe('recycled');
    expect(h.recycles).toBe(1);
    expect(h.store.recycleAttempts(T0 - 60 * MIN)).toEqual([T0]);
    h.memoryStore.close();
  });

  it('does nothing on a healthy socket', async () => {
    const h = harness({ sends: [{ sentAt: T0 - 30 * MIN, ackLevel: 2 }] });
    muteSetup(h);
    const outcome = await h.watchdog.sweep();
    expect(outcome.action).toBe('none');
    expect(h.recycles).toBe(0);
    h.memoryStore.close();
  });

  it('respects the minimum gap, then the cap, then alerts exactly once', async () => {
    const h = harness({ sends: unacked });
    muteSetup(h);
    expect((await h.watchdog.sweep()).action).toBe('recycled');

    h.setNow(T0 + 2 * MIN);
    expect((await h.watchdog.sweep()).action).toBe('none');
    expect(h.recycles).toBe(1);

    h.setNow(T0 + 6 * MIN);
    expect((await h.watchdog.sweep()).action).toBe('recycled');
    expect(h.recycles).toBe(2);

    h.setNow(T0 + 12 * MIN);
    const exhausted = await h.watchdog.sweep();
    expect(exhausted.action).toBe('alert-raised');
    expect(h.alerts).toHaveLength(1);
    expect(h.alerts[0]?.kind).toBe('mute');
    expect(h.store.snapshot().alertActiveSince).toBe(T0 + 12 * MIN);

    h.setNow(T0 + 20 * MIN);
    expect((await h.watchdog.sweep()).action).toBe('none');
    expect(h.alerts).toHaveLength(1);
    h.memoryStore.close();
  });

  it('the recycle cap survives a restart', async () => {
    const dir = testDataDir('mute-cap');
    const first = harness({ sends: unacked, dataDir: dir });
    muteSetup(first);
    await first.watchdog.sweep();
    first.setNow(T0 + 6 * MIN);
    await first.watchdog.sweep();
    expect(first.recycles).toBe(2);
    first.memoryStore.close();

    const second = harness({ sends: unacked, dataDir: dir });
    second.setNow(T0 + 12 * MIN);
    const outcome = await second.watchdog.sweep();
    expect(outcome.action).toBe('alert-raised');
    expect(second.recycles).toBe(0);
    second.memoryStore.close();
  });

  it('auto-resolves the alert when inbound traffic resumes', async () => {
    const h = harness({ sends: unacked });
    muteSetup(h);
    h.store.recordRecycleAttempt(T0 - 50 * MIN, 'mute');
    h.store.recordRecycleAttempt(T0 - 10 * MIN, 'mute');
    expect((await h.watchdog.sweep()).action).toBe('alert-raised');

    h.store.recordInbound(T0 + MIN);
    h.setNow(T0 + 2 * MIN);
    const outcome = await h.watchdog.sweep();
    expect(outcome.action).toBe('alert-resolved');
    expect(h.resolved).toBe(1);
    expect(h.store.snapshot().alertActiveSince).toBeNull();
    h.memoryStore.close();
  });

  it('a receipt also auto-resolves the alert', async () => {
    const h = harness({ sends: unacked });
    muteSetup(h);
    h.store.recordRecycleAttempt(T0 - 50 * MIN, 'mute');
    h.store.recordRecycleAttempt(T0 - 10 * MIN, 'mute');
    await h.watchdog.sweep();
    h.store.recordReceipt(T0 + MIN);
    h.setNow(T0 + 2 * MIN);
    expect((await h.watchdog.sweep()).action).toBe('alert-resolved');
    h.memoryStore.close();
  });

  it('never recycles QR, pairing, failed or disconnected states', async () => {
    for (const state of ['qr_ready', 'pairing_code_ready', 'failed', 'disconnected']) {
      const h = harness({ sends: unacked });
      h.store.recordState(state, T0 - 3 * 60 * MIN);
      h.store.recordInbound(T0 - 3 * 60 * MIN);
      const outcome = await h.watchdog.sweep();
      expect(outcome.action).toBe('none');
      expect(h.recycles).toBe(0);
      h.memoryStore.close();
    }
  });

  it('recycles a socket stuck in connecting past the deadline', async () => {
    const h = harness();
    h.store.recordState('connecting', T0 - 10 * MIN);
    const outcome = await h.watchdog.sweep();
    expect(outcome.action).toBe('recycled');
    expect(outcome.stuckConnecting).toBe(true);
    expect(h.store.recycleAttempts(T0 - 60 * MIN)).toEqual([T0]);
    h.memoryStore.close();
  });

  it('leaves a recently-connecting socket alone', async () => {
    const h = harness();
    h.store.recordState('connecting', T0 - MIN);
    expect((await h.watchdog.sweep()).action).toBe('none');
    expect(h.recycles).toBe(0);
    h.memoryStore.close();
  });

  it('Meta mode alerts without recycling (no socket to recycle)', async () => {
    const h = harness({
      mode: 'meta-cloud',
      transportFailures: [{ failedAt: T0 - 30 * MIN }, { failedAt: T0 - 10 * MIN }],
    });
    h.store.recordState('meta-cloud', T0 - 3 * 60 * MIN);
    h.store.recordInbound(T0 - 3 * 60 * MIN);
    const outcome = await h.watchdog.sweep();
    expect(outcome.action).toBe('alert-raised');
    expect(h.recycles).toBe(0);
    expect(h.alerts[0]?.kind).toBe('mute');
    h.memoryStore.close();
  });

  it('a failed recycle still consumes cap budget (attempt recorded first)', async () => {
    const h = harness({ sends: unacked, recycleResult: false });
    muteSetup(h);
    const outcome = await h.watchdog.sweep();
    expect(outcome.action).toBe('recycle-blocked');
    expect(h.store.recycleAttempts(T0 - 60 * MIN)).toEqual([T0]);
    h.memoryStore.close();
  });
});
