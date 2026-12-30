import { describe, expect, test } from 'bun:test';
import {
  CLI_EXIT,
  cliResultFromCapture,
  cliError,
  cliOk,
  emitCliResult,
  parseGlobalJsonFlag,
  redactCliMessage,
} from '../src/cli-output';
import { captureConsoleLines } from '../src/cli-capture';

describe('cli-output contract (#1055 part 1)', () => {
  test('semantic exit codes are pinned', () => {
    expect(CLI_EXIT).toEqual({
      ok: 0,
      invalidInput: 2,
      unavailable: 3,
      accessRefused: 4,
      loginNeeded: 5,
      humanAction: 6,
      waitDeadline: 7,
      uncertainOutcome: 8,
      terminalFailure: 9,
    });
  });

  test('--json is stripped wherever it appears', () => {
    expect(parseGlobalJsonFlag(['--json', 'doctor'])).toEqual({ json: true, rest: ['doctor'] });
    expect(parseGlobalJsonFlag(['doctor', '--json', '--strict'])).toEqual({
      json: true,
      rest: ['doctor', '--strict'],
    });
    expect(parseGlobalJsonFlag(['doctor'])).toEqual({ json: false, rest: ['doctor'] });
  });

  test('ok and error results have the stable envelope shape', () => {
    expect(cliOk('doctor', { ready: true })).toEqual({
      ok: true,
      command: 'doctor',
      data: { ready: true },
    });
    expect(cliError('send', 'uncertain_outcome', 'state unknown')).toEqual({
      ok: false,
      command: 'send',
      error: { code: 'uncertain_outcome', message: 'state unknown' },
    });
  });

  test('error messages redact phone-like digit runs', () => {
    const result = cliError('contact', 'not_found', 'no contact +20 100 123 4567 here');
    expect(result.error?.message).not.toContain('100');
    expect(result.error?.message).toContain('[redacted]');
    expect(redactCliMessage('exit 8 stays')).toBe('exit 8 stays');
  });

  test('emit writes exactly one parseable JSON line', () => {
    const lines: string[] = [];
    emitCliResult(cliOk('db', { files: 3 }), (line) => lines.push(line));
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? '')).toEqual({ ok: true, command: 'db', data: { files: 3 } });
  });

  test('capture collects lines and restores console on throw', async () => {
    const before = console.log;
    const lines = await captureConsoleLines(async () => {
      console.log('hello');
      console.error('warn');
    });
    expect(lines).toEqual(['hello', 'warn']);
    let thrown = '';
    try {
      await captureConsoleLines(async () => {
        throw new Error('boom');
      });
    } catch (error) {
      thrown = error instanceof Error ? error.message : String(error);
    }
    expect(thrown).toBe('boom');
    expect(console.log).toBe(before);
  });

  test('capture envelope redacts lines and maps exit 1 to terminal failure', () => {
    const ok = cliResultFromCapture('doctor', ['ready +20 100 123 4567'], 0);
    expect(ok.exitCode).toBe(0);
    expect(JSON.stringify(ok.result)).not.toContain('100 123');
    const failed = cliResultFromCapture('backup', ['disk full'], 1);
    expect(failed.exitCode).toBe(CLI_EXIT.terminalFailure);
    expect(failed.result).toEqual({
      ok: false,
      command: 'backup',
      error: { code: 'command_failed', message: 'disk full' },
    });
    const refused = cliResultFromCapture('doctor', [], CLI_EXIT.accessRefused);
    expect(refused.exitCode).toBe(CLI_EXIT.accessRefused);
  });

  test('single native JSON line passes through unchanged', () => {
    const native = JSON.stringify(cliOk('db', { status: [] }));
    const { result, exitCode } = cliResultFromCapture('db', [native], 0);
    expect(result).toEqual({ ok: true, command: 'db', data: { status: [] } });
    expect(exitCode).toBe(0);
  });
});
