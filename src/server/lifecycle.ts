import { describeError, logEvent } from '../observability/safe-log';
import {
  EventLoopStallMonitor,
  type EventLoopStallMonitorOptions,
} from '../observability/event-loop-stall';

export type ShutdownPhase = 'stop_ingestion' | 'drain_queues' | 'disconnect_transport' | 'close_datastores';

export interface TeardownTask {
  name: string;
  phase: ShutdownPhase;
  action: () => Promise<void> | void;
}

const PHASE_ORDER: ShutdownPhase[] = [
  'stop_ingestion',
  'drain_queues',
  'disconnect_transport',
  'close_datastores'
];

export class ProcessLifecycleCoordinator {
  private tasks: TeardownTask[] = [];
  private isShuttingDown = false;
  private signalAttached = false;
  private timeoutMs: number;
  // WA-006: concurrent shutdown calls share one in-flight run instead of
  // returning a premature success while resources are still open.
  private shutdownPromise: Promise<number> | null = null;

  constructor(options: { timeoutMs?: number } = {}) {
    this.timeoutMs = options.timeoutMs ?? 10_000;
  }

  register(name: string, phase: ShutdownPhase, action: () => Promise<void> | void): () => void {
    const task: TeardownTask = { name, phase, action };
    this.tasks.push(task);
    return () => {
      const idx = this.tasks.indexOf(task);
      if (idx !== -1) this.tasks.splice(idx, 1);
    };
  }

  registerHttpServer(server: { stop(closeActiveConnections?: boolean): Promise<void> }): () => void {
    return this.register('http_server', 'stop_ingestion', () => server.stop(true));
  }

  registerEventLoopStallMonitor(options?: EventLoopStallMonitorOptions): () => void {
    const monitor = new EventLoopStallMonitor(options);
    monitor.start();
    return this.register('event_loop_stall_monitor', 'close_datastores', () => monitor.stop());
  }

  attachSignalHandlers(): void {
    if (this.signalAttached) return;
    this.signalAttached = true;

    const handleSignal = (signal: string) => {
      logEvent('info', 'shutdown_started', { signal });
      void this.shutdown(signal).then((exitCode) => {
        process.exit(exitCode);
      });
    };

    process.once('SIGINT', () => handleSignal('SIGINT'));
    process.once('SIGTERM', () => handleSignal('SIGTERM'));
  }

  async shutdown(signal = 'MANUAL'): Promise<number> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.isShuttingDown = true;
    this.shutdownPromise = this.executeShutdown(signal);
    return this.shutdownPromise;
  }

  private async executeShutdown(signal: string): Promise<number> {
    logEvent('info', 'process_shutdown_started', { signal });

    // Hard emergency exit timeout in case an uncooperative connection hangs
    const forceExitTimer = setTimeout(() => {
      logEvent('error', 'shutdown_timed_out');
      process.exit(1);
    }, this.timeoutMs);
    if (typeof forceExitTimer === 'object' && 'unref' in forceExitTimer) {
      forceExitTimer.unref();
    }

    let failedTasks = 0;
    try {
      for (const phase of PHASE_ORDER) {
        const phaseTasks = this.tasks.filter((t) => t.phase === phase);
        if (phaseTasks.length === 0) continue;

        logEvent('info', 'shutdown_phase', { phase, tasks: phaseTasks.length });
        await Promise.all(
          phaseTasks.map(async (task) => {
            try {
              await task.action();
            } catch (err) {
              // WA-006: a failed teardown task must fail the exit code; the
              // remaining phases still run so other resources close.
              failedTasks += 1;
              logEvent('warn', 'shutdown_task_failed', { task: task.name, phase, error: describeError(err) });
            }
          })
        );
      }
      clearTimeout(forceExitTimer);
      if (failedTasks > 0) {
        logEvent('error', 'shutdown_completed', { failedTasks });
        return 1;
      }
      logEvent('info', 'shutdown_completed', { failedTasks: 0 });
      return 0;
    } catch (err) {
      clearTimeout(forceExitTimer);
      logEvent('error', 'shutdown_failed', { error: describeError(err) });
      return 1;
    }
  }

  get inShutdown(): boolean {
    return this.isShuttingDown;
  }
}

export const defaultLifecycle = new ProcessLifecycleCoordinator();
