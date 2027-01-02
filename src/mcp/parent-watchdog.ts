/**
 * #1199: parent watchdog for the stdio MCP server.
 *
 * When an intermediate wrapper keeps stdin open after the MCP client dies, the server never
 * sees EOF and leaks forever. Recording the parent pid at start and polling it catches the
 * reparent: once the recorded parent is gone the process has been adopted by init (or another
 * subreaper), and the entrypoint shuts down instead of leaking.
 *
 * POSIX only. Windows has no reparenting to observe — a dead parent's pid simply stays
 * recorded — so the watchdog is a documented no-op there rather than a guessed equivalent.
 * A process already parented to init (ppid <= 1) at start is likewise left alone: there is
 * no client parent to watch, and a process manager may have launched it that way on purpose.
 * `WA_MCP_PARENT_WATCHDOG_S=0` is the kill switch for setups where the parent legitimately
 * changes under a process manager.
 *
 * The watchdog never touches stdin and never exits the process itself: stdin EOF stays soft
 * (in-flight handlers finish through the transport close path), and only the entrypoint's
 * parent-death callback performs the hard shutdown.
 *
 * Inspired by verygoodplugins/whatsapp-mcp (MIT), `parent_watchdog.py`.
 */

export const PARENT_WATCHDOG_ENV = 'WA_MCP_PARENT_WATCHDOG_S';

const DEFAULT_INTERVAL_MS = 30_000;
const MIN_INTERVAL_MS = 1_000;
const MAX_INTERVAL_MS = 3_600_000;

/**
 * Poll interval in milliseconds; 0 means disabled. Unset, unparsable, or negative values fall
 * back to the 30s default — a typo must never silently disable the leak guard. Positive values
 * are floored at 1s so a tiny setting cannot busy-loop, and capped at 1h.
 */
export function resolveParentWatchdogIntervalMs(
  env: Readonly<Record<string, string | undefined>> = process.env,
): number {
  const raw = (env[PARENT_WATCHDOG_ENV] ?? '').trim();
  if (!raw) return DEFAULT_INTERVAL_MS;
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds < 0) return DEFAULT_INTERVAL_MS;
  if (seconds === 0) return 0;
  return Math.min(MAX_INTERVAL_MS, Math.max(MIN_INTERVAL_MS, Math.round(seconds * 1_000)));
}

export interface ParentWatchdogOptions {
  /** Called exactly once when the recorded parent is gone. The entrypoint owns the shutdown. */
  onParentDeath: () => void;
  env?: Readonly<Record<string, string | undefined>>;
  platform?: string;
  /** Current parent pid. Defaults to `process.ppid`, read fresh on every poll. */
  probeParentPid?: () => number;
  /** One line, no customer data. Defaults to stderr, keeping stdout pure MCP protocol. */
  log?: (line: string) => void;
  /** Schedules the poll and returns its cancel function. Injectable for tests. */
  schedule?: (callback: () => void, intervalMs: number) => () => void;
}

export interface ParentWatchdog {
  stop(): void;
}

/**
 * Starts polling, or returns undefined when the watchdog does not apply (disabled, Windows, or
 * no parent to watch). The timer is unref'd where supported so it never keeps the process
 * alive on its own after stdin closes.
 */
export function startParentWatchdog(options: ParentWatchdogOptions): ParentWatchdog | undefined {
  const intervalMs = resolveParentWatchdogIntervalMs(options.env ?? process.env);
  if (intervalMs === 0) return undefined;
  if ((options.platform ?? process.platform) === 'win32') return undefined;
  const probe = options.probeParentPid ?? (() => process.ppid);
  const initialPpid = probe();
  if (!Number.isFinite(initialPpid) || initialPpid <= 1) return undefined;

  const log = options.log ?? ((line: string) => { process.stderr.write(`${line}\n`); });
  const schedule = options.schedule ?? ((callback, ms) => {
    const timer = setInterval(callback, ms);
    timer.unref?.();
    return () => clearInterval(timer);
  });

  let stopped = false;
  const cancel = schedule(() => {
    if (stopped) return;
    const ppid = probe();
    // A failed probe must not cause a false exit; only a real, different parent counts.
    if (!Number.isFinite(ppid) || ppid <= 0 || ppid === initialPpid) return;
    stopped = true;
    cancel();
    log('[MCP parent watchdog] parent process gone; shutting down orphaned stdio server');
    options.onParentDeath();
  }, intervalMs);

  return {
    stop() {
      if (stopped) return;
      stopped = true;
      cancel();
    },
  };
}
