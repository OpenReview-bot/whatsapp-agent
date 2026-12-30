import { describe, expect, test } from 'bun:test';
import {
  CLI_EXIT,
  cliError,
  cliOk,
  emitCliResult,
  parseGlobalJsonFlag,
  redactCliMessage,
} from '../src/cli-output';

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
});
