/**
 * #1055 Part 1: machine-readable CLI contract.
 *
 * Global `--json` mode and semantic exit codes so operators, scripts and
 * AI coding agents can drive the CLI without scraping human text.
 * Exit codes (documented in `--help`): 0 ok, 2 invalid input,
 * 3 agent unavailable, 4 auth/access refused, 5 pairing/login needed,
 * 6 human action required, 7 wait deadline, 8 uncertain outcome
 * (send state unknown — never auto-resend), 9 terminal failure.
 * Error payloads never carry raw customer text or phone numbers:
 * messages pass through the same redaction used for safe logging.
 */

export const CLI_EXIT = {
  ok: 0,
  invalidInput: 2,
  unavailable: 3,
  accessRefused: 4,
  loginNeeded: 5,
  humanAction: 6,
  waitDeadline: 7,
  uncertainOutcome: 8,
  terminalFailure: 9,
} as const;

export type CliExitCode = (typeof CLI_EXIT)[keyof typeof CLI_EXIT];

export interface CliErrorPayload {
  code: string;
  message: string;
}

export interface CliResult {
  ok: boolean;
  command: string;
  data?: unknown;
  error?: CliErrorPayload;
}

/** Split the global `--json` flag out of argv, wherever it appears. */
export function parseGlobalJsonFlag(argv: string[]): { json: boolean; rest: string[] } {
  const rest: string[] = [];
  let json = false;
  for (const arg of argv) {
    if (arg === '--json') json = true;
    else rest.push(arg);
  }
  return { json, rest };
}

const PHONE_LIKE = /\+?\d[\d\s()-]{7,}\d/g;

/** Redact phone-like digit runs from a message destined for JSON output. */
export function redactCliMessage(message: string): string {
  return message.replace(PHONE_LIKE, '[redacted]');
}

export function cliOk(command: string, data: unknown): CliResult {
  return { ok: true, command, data };
}

export function cliError(command: string, code: string, message: string): CliResult {
  return { ok: false, command, error: { code, message: redactCliMessage(message) } };
}

/** Emit exactly one parseable JSON object (one line) on the given sink. */
export function emitCliResult(result: CliResult, write: (line: string) => void): void {
  write(JSON.stringify(result));
}

function asCliResult(value: unknown): CliResult | null {
  if (value === null || typeof value !== 'object') return null;
  const record: Record<string, unknown> = { ...value };
  if (typeof record.ok !== 'boolean' || typeof record.command !== 'string') return null;
  const result: CliResult = { ok: record.ok, command: record.command };
  if ('data' in record) result.data = record.data;
  const error = record.error;
  if (error !== null && typeof error === 'object') {
    const errorRecord: Record<string, unknown> = { ...error };
    if (typeof errorRecord.code === 'string' && typeof errorRecord.message === 'string') {
      result.error = { code: errorRecord.code, message: errorRecord.message };
    }
  }
  return result;
}

/**
 * Turn captured command output into the one-object JSON contract.
 * A single native-JSON line (commands that already emit JSON, or the
 * access-refused envelope) passes through unchanged. Human lines are
 * redacted; a generic exit 1 maps to terminalFailure (9) in JSON mode.
 */
export function cliResultFromCapture(
  command: string,
  lines: string[],
  exitCode: number,
): { result: CliResult; exitCode: number } {
  if (lines.length === 1) {
    try {
      const native = asCliResult(JSON.parse(lines[0] ?? ''));
      if (native) return { result: native, exitCode };
    } catch {
      // Not native JSON; fall through to the lines envelope.
    }
  }
  const redacted = lines.map((line) => redactCliMessage(line));
  if (exitCode === 0) return { result: cliOk(command, { lines: redacted }), exitCode };
  const mapped = exitCode === 1 ? CLI_EXIT.terminalFailure : exitCode;
  return {
    result: cliError(command, 'command_failed', redacted.join('\n') || `${command} failed`),
    exitCode: mapped,
  };
}
