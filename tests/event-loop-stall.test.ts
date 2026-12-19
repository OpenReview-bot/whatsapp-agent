import { describe, expect, it } from 'bun:test';
import {
  classifyEventLoopStallCause,
  EventLoopStallMonitor,
  type EventLoopStallEvent,
} from '../src/observability/event-loop-stall';

describe('EventLoopStallMonitor & cause classification', () => {
  it('classifies host_suspended when wall clock jumps far past monotonic time', () => {
    expect(
      classifyEventLoopStallCause({
        stallMs: 500,
        monotonicElapsedMs: 1_000,
        wallElapsedMs: 5_000,
        cpuUserMs: 5,
        cpuSystemMs: 2,
        gcPauseMs: 0,
        majorPageFaults: 0,
      }),
    ).toBe('host_suspended');
  });

  it('classifies gc when gcPauseMs dominates stall', () => {
    expect(
      classifyEventLoopStallCause({
        stallMs: 400,
        monotonicElapsedMs: 900,
        wallElapsedMs: 905,
        cpuUserMs: 50,
        cpuSystemMs: 10,
        gcPauseMs: 220,
        majorPageFaults: 0,
      }),
    ).toBe('gc');
  });

  it('classifies memory_paging when majorPageFaults spike', () => {
    expect(
      classifyEventLoopStallCause({
        stallMs: 400,
        monotonicElapsedMs: 900,
        wallElapsedMs: 905,
        cpuUserMs: 20,
        cpuSystemMs: 10,
        gcPauseMs: 0,
        majorPageFaults: 15,
      }),
    ).toBe('memory_paging');
  });

  it('classifies main_thread_cpu when user+system CPU covers >= 50% of stall', () => {
    expect(
      classifyEventLoopStallCause({
        stallMs: 400,
        monotonicElapsedMs: 900,
        wallElapsedMs: 902,
        cpuUserMs: 220,
        cpuSystemMs: 30,
        gcPauseMs: 0,
        majorPageFaults: 0,
      }),
    ).toBe('main_thread_cpu');
  });

  it('falls back to blocked_off_cpu when no CPU, GC, paging, or suspend occurred', () => {
    expect(
      classifyEventLoopStallCause({
        stallMs: 400,
        monotonicElapsedMs: 900,
        wallElapsedMs: 902,
        cpuUserMs: 10,
        cpuSystemMs: 5,
        gcPauseMs: 0,
        majorPageFaults: 0,
      }),
    ).toBe('blocked_off_cpu');
  });

  it('starts idempotently and stops cleanly without leaking timers', () => {
    const events: EventLoopStallEvent[] = [];
    const monitor = new EventLoopStallMonitor({
      intervalMs: 100,
      thresholdMs: 500,
      onStall: (ev) => events.push(ev),
    });

    expect(monitor.running).toBe(false);
    monitor.start();
    monitor.start();
    expect(monitor.running).toBe(true);
    monitor.stop();
    monitor.stop();
    expect(monitor.running).toBe(false);
  });
});
