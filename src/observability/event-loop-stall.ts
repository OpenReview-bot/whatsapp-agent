import { performance } from 'node:perf_hooks';
import { logEvent } from './safe-log';

export type EventLoopStallCause =
  | 'host_suspended'
  | 'gc'
  | 'main_thread_cpu'
  | 'memory_paging'
  | 'blocked_off_cpu';

export interface EventLoopStallSample {
  stallMs: number;
  monotonicElapsedMs: number;
  wallElapsedMs: number;
  cpuUserMs: number;
  cpuSystemMs: number;
  gcPauseMs: number;
  majorPageFaults: number;
}

export interface EventLoopStallEvent extends EventLoopStallSample {
  likelyCause: EventLoopStallCause;
  rssBytes: number;
  heapUsedBytes: number;
  at: number;
}

export interface EventLoopStallMonitorOptions {
  intervalMs?: number;
  thresholdMs?: number;
  onStall?: (event: EventLoopStallEvent) => void;
}

export function classifyEventLoopStallCause(sample: EventLoopStallSample): EventLoopStallCause {
  const wallDriftMs = sample.wallElapsedMs - sample.monotonicElapsedMs;
  if (wallDriftMs >= Math.max(1_000, sample.stallMs * 0.5)) {
    return 'host_suspended';
  }
  if (sample.gcPauseMs >= sample.stallMs * 0.4) {
    return 'gc';
  }
  if (sample.majorPageFaults >= 10) {
    return 'memory_paging';
  }
  const cpuTotalMs = sample.cpuUserMs + sample.cpuSystemMs;
  if (cpuTotalMs >= sample.stallMs * 0.5) {
    return 'main_thread_cpu';
  }
  return 'blocked_off_cpu';
}

function readMajorPageFaults(): number {
  const usage = typeof process.resourceUsage === 'function' ? process.resourceUsage() : null;
  return usage ? usage.majorPageFault : 0;
}

export class EventLoopStallMonitor {
  private readonly intervalMs: number;
  private readonly thresholdMs: number;
  private readonly onStall: (event: EventLoopStallEvent) => void;
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastMonoMs = 0;
  private lastWallMs = 0;
  private lastCpu: NodeJS.CpuUsage | null = null;
  private lastMajorFaults = 0;

  constructor(options: EventLoopStallMonitorOptions = {}) {
    this.intervalMs = Math.max(50, options.intervalMs ?? 500);
    this.thresholdMs = Math.max(50, options.thresholdMs ?? 250);
    this.onStall =
      options.onStall ??
      ((event) => {
        logEvent('warn', 'event_loop_stall', {
          stallMs: Math.round(event.stallMs),
          likelyCause: event.likelyCause,
          cpuUserMs: Math.round(event.cpuUserMs),
          cpuSystemMs: Math.round(event.cpuSystemMs),
          majorPageFaults: event.majorPageFaults,
          rssBytes: event.rssBytes,
          heapUsedBytes: event.heapUsedBytes,
        });
      });
  }

  get running(): boolean {
    return this.timer !== null;
  }

  start(): void {
    if (this.timer) return;
    this.lastMonoMs = performance.now();
    this.lastWallMs = Date.now();
    this.lastCpu = process.cpuUsage();
    this.lastMajorFaults = readMajorPageFaults();

    this.timer = setInterval(() => {
      this.sample();
    }, this.intervalMs);

    if (typeof this.timer === 'object' && 'unref' in this.timer) {
      this.timer.unref();
    }
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  private sample(): void {
    const nowMonoMs = performance.now();
    const nowWallMs = Date.now();
    const monotonicElapsedMs = Math.max(0, nowMonoMs - this.lastMonoMs);
    const wallElapsedMs = Math.max(0, nowWallMs - this.lastWallMs);
    const cpuDelta = this.lastCpu ? process.cpuUsage(this.lastCpu) : { user: 0, system: 0 };
    const majorFaultsNow = readMajorPageFaults();
    const majorPageFaults = Math.max(0, majorFaultsNow - this.lastMajorFaults);

    this.lastMonoMs = nowMonoMs;
    this.lastWallMs = nowWallMs;
    this.lastCpu = process.cpuUsage();
    this.lastMajorFaults = majorFaultsNow;

    const stallMs = monotonicElapsedMs - this.intervalMs;
    if (stallMs < this.thresholdMs) return;

    const base: EventLoopStallSample = {
      stallMs,
      monotonicElapsedMs,
      wallElapsedMs,
      cpuUserMs: cpuDelta.user / 1_000,
      cpuSystemMs: cpuDelta.system / 1_000,
      gcPauseMs: 0,
      majorPageFaults,
    };
    const mem = process.memoryUsage();
    this.onStall({
      ...base,
      likelyCause: classifyEventLoopStallCause(base),
      rssBytes: mem.rss,
      heapUsedBytes: mem.heapUsed,
      at: nowWallMs,
    });
  }
}
