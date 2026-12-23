import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  FILE_MAX_LINES,
  evaluate,
  exemptionReason,
  isTypeOnlyFile,
  lowerBaseline,
  measureRepository,
  parseOxlintReport,
} from '../scripts/file-size-policy';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const file = (path: string, codeLines: number) => ({ path, codeLines, longFunctions: [] });

describe('file size policy: scope', () => {
  it('exempts tests, declaration files, migrations, generated and type-only files', () => {
    expect(exemptionReason('src/a.test.ts', 'export const a = 1;')).toBe('test');
    expect(exemptionReason('ui/src/tests/a.tsx', 'export const a = 1;')).toBe('test');
    expect(exemptionReason('src/types.d.ts', 'declare const a: number;')).toBe('declaration file');
    expect(exemptionReason('src/persistence/migrations/001.ts', 'export const up = 1;')).toBe('migration');
    expect(exemptionReason('src/x.ts', '// Written by a script. Do not edit by hand.\nexport const x = 1;')).toBe('generated');
    expect(exemptionReason('src/t.ts', "import type { A } from './a';\nexport interface B { a: A }\n")).toBe('type-only');
    expect(exemptionReason('src/run.ts', 'export function run() {}\n')).toBeUndefined();
  });

  it('reads a file as type-only only when no top-level statement runs code', () => {
    expect(isTypeOnlyFile("/** doc */\nimport type { A } from './a';\nexport type B = A;\nexport interface C {\n  a: A;\n}\n")).toBe(true);
    expect(isTypeOnlyFile("export type B = string;\nexport const LIST = ['a'] as const;\n")).toBe(false);
    expect(isTypeOnlyFile("import { a } from './a';\nexport type B = typeof a;\n")).toBe(false);
    expect(isTypeOnlyFile("export { thing } from './thing';\nexport type B = string;\n")).toBe(false);
    expect(isTypeOnlyFile('// nothing here\n')).toBe(false);
  });
});

describe('file size policy: limits and baseline', () => {
  it('fails a file over the maximum that is not in the baseline, and warns over the target', () => {
    const report = evaluate([file('src/big.ts', FILE_MAX_LINES + 1), file('src/mid.ts', 450), file('src/small.ts', 120)], { files: {} });
    expect(report.errors).toHaveLength(1);
    expect(report.errors[0]).toContain('src/big.ts');
    expect(report.warnings).toEqual([expect.stringContaining('src/mid.ts')]);
  });

  it('lets a baselined file stay or shrink, and fails it when it grows', () => {
    const baseline = { files: { 'src/old.ts': 900, 'src/gone.ts': 700, 'src/split.ts': 800 } };
    const same = evaluate([file('src/old.ts', 900), file('src/split.ts', 500)], baseline);
    expect(same.errors).toEqual([]);
    expect(same.shrunk).toEqual({ 'src/split.ts': null, 'src/gone.ts': null });

    const grown = evaluate([file('src/old.ts', 901)], baseline);
    expect(grown.errors).toEqual([expect.stringContaining('above its baseline of 900')]);

    const smaller = evaluate([file('src/old.ts', 850)], baseline);
    expect(smaller.shrunk['src/old.ts']).toBe(850);
  });

  it('lowers the baseline and never raises it', () => {
    const baseline = { files: { 'src/a.ts': 900, 'src/b.ts': 800, 'src/c.ts': 700 } };
    expect(lowerBaseline(baseline, { 'src/a.ts': 850, 'src/b.ts': null })).toEqual({ files: { 'src/a.ts': 850, 'src/c.ts': 700 } });
    expect(lowerBaseline(baseline, { 'src/a.ts': 950 })).toEqual(baseline);
  });
});

describe('file size policy: oxlint counting', () => {
  it('reads counts and long functions from the oxlint report', () => {
    const json = JSON.stringify({ diagnostics: [
      { code: 'eslint(max-lines)', message: 'File has too many lines (42).', filename: 'src/a.ts', labels: [{ span: { line: 42 } }] },
      { code: 'eslint(max-lines-per-function)', message: 'The function `run` has too many lines (90). Maximum allowed is 80.', filename: 'src/a.ts', labels: [{ span: { line: 3 } }] },
    ] });
    expect(parseOxlintReport(json, ['src/a.ts', 'src/b.ts'])).toEqual([
      { path: 'src/a.ts', codeLines: 42, longFunctions: [{ line: 3, message: 'The function `run` has too many lines (90). Maximum allowed is 80.' }] },
      { path: 'src/b.ts', codeLines: 0, longFunctions: [] },
    ]);
  });

  it('counts code lines without blank lines or comments', () => {
    const root = mkdtempSync(join(tmpdir(), 'file-size-policy-'));
    dirs.push(root);
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, 'src', 'sample.ts'), [
      '/**', ' * A doc comment', ' */', '// a line comment', '', 'export function add(a: number, b: number): number {',
      '  // inside', '  return a + b;', '}', '', 'export const two = add(1, 1);', '',
    ].join('\n'));
    writeFileSync(join(root, 'src', 'sample.test.ts'), 'export const ignored = 1;\n');
    expect(measureRepository(root)).toEqual([{ path: 'src/sample.ts', codeLines: 4, longFunctions: [] }]);
  });
});
