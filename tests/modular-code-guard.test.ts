import { afterEach, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { measureRepository } from '../scripts/file-size-policy';
import { countCodeLines, detectMinificationEvasion } from '../scripts/modular-guard/anti-slop-rules';
import { simulateToolEdit } from '../scripts/modular-guard/edit-simulator';
import { evaluateProposedChange } from '../scripts/modular-guard/evaluator';
import { FILE_MAX_LINES, isGuardedSourcePath } from '../scripts/modular-guard/scanner';
import { extractModularSplitHints } from '../scripts/modular-guard/structure';

const REPO_ROOT = resolve(import.meta.dir, '..');
const GUARD_SCRIPT = resolve(REPO_ROOT, 'scripts/modular-code-guard.ts');
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeCodeLines(count: number, prefix = 'export const line'): string {
  const rows: string[] = [];
  for (let i = 1; i <= count; i += 1) rows.push(`${prefix}${i} = ${i};`);
  return rows.join('\n') + '\n';
}

function makeFunction(name: string, bodyLines: number): string {
  const body = Array.from({ length: bodyLines }, (_, i) => `  const v${i} = ${i};`).join('\n');
  return `export function ${name}() {\n${body}\n  return v0;\n}\n`;
}

function cleanGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith('GIT_') && value !== undefined) {
      env[key] = value;
    }
  }
  return env;
}

function runGuard(args: string[], input?: string, cwd?: string) {
  return spawnSync('bun', [GUARD_SCRIPT, ...args], {
    cwd,
    input,
    encoding: 'utf8',
    timeout: 15000,
    env: cleanGitEnv(),
  });
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('modular guard: path scope & line counting', () => {
  it('guards JS/TS/Python runtime files and skips ignored directories', () => {
    expect(isGuardedSourcePath('src/foo/bar.ts')).toBe(true);
    expect(isGuardedSourcePath('ui/src/App.tsx')).toBe(true);
    expect(isGuardedSourcePath('workers/media-python/worker.py')).toBe(true);
    expect(isGuardedSourcePath('node_modules/pkg/index.js')).toBe(false);
    expect(isGuardedSourcePath('workers/media-python/.venv/lib/x.py')).toBe(false);
    expect(isGuardedSourcePath('.agents/scripts/helper.ts')).toBe(false);
    expect(isGuardedSourcePath('README.md')).toBe(false);
  });

  it('counts JS/TS code lines across comments, strings, templates, and regex literals', () => {
    const sample = [
      '/**', ' * block comment line', ' */', '// line comment', '',
      "const url = 'https://example.com/*not-a-comment*/';",
      'const blockPattern = /\\/\\*/;',
      'const tpl = `hello', '  ${1 + 2} // still inside template', '`;',
      'const x = 10 / 2; /* inline comment', 'continued */ const y = 2;',
      'export { url, blockPattern, tpl, x, y };',
    ].join('\n');
    expect(countCodeLines(sample, '.ts')).toBe(8);
  });

  it('matches oxlint max-lines code line count exactly on tricky TS code', () => {
    const root = makeTempDir('modular-guard-parity-');
    mkdirSync(join(root, 'src'), { recursive: true });
    const tricky = [
      '/**', ' * Header doc', ' */', '// comment', '',
      "export const url = 'https://example.com/*not-comment*/';",
      'export const re = /\\/\\*/g;',
      'export const msg = `line1', 'line2 ${url}`;',
      'export function calc(a: number, b: number): number {',
      '  // divide carefully', '  const q = a / b;',
      '  return q + 1; /* trailing', '  block */', '}', '',
      'export const total = calc(6, 2);',
    ].join('\n');
    writeFileSync(join(root, 'src', 'tricky.ts'), tricky);
    const measured = measureRepository(root);
    expect(measured).toHaveLength(1);
    expect(countCodeLines(tricky, '.ts')).toBe(measured[0]?.codeLines ?? -1);
  });

  it('counts Python code lines skipping comments and standalone docstrings', () => {
    const py = [
      '"""', 'Module docstring', '"""', '# top comment', '',
      'def greet(name: str) -> str:', '    """Single line doc."""',
      "    text = 'keep # hash'", '    return text + name', '',
    ].join('\n');
    expect(countCodeLines(py, '.py')).toBe(3);
  });
});

describe('modular guard: size limits & anti-evasion', () => {
  it('allows files up to 600 code lines and denies new files over 600 with split hints', () => {
    const ok = evaluateProposedChange({ relPath: 'src/ok.ts', existingText: null, projectedText: makeCodeLines(FILE_MAX_LINES) });
    expect(ok.allowed).toBe(true);

    const bigParts = [
      'export function smallHelper() {', makeCodeLines(20, '  const s'), '}',
      'export function giantHandler() {', makeCodeLines(FILE_MAX_LINES, '  const g'), '}',
    ].join('\n');
    const denied = evaluateProposedChange({ relPath: 'src/big.ts', existingText: null, projectedText: bigParts });
    expect(denied.allowed).toBe(false);
    expect(denied.violation).toBe('exceeds_max_lines');
    expect(denied.splitHints[0]?.name).toBe('giantHandler');
    expect(denied.reason).toContain('anti-slop-engineering');
  });

  it('enforces ratchet: blocks growth or flat edit on >600 file, allows shrinking', () => {
    const existing = makeCodeLines(650);
    expect(evaluateProposedChange({ relPath: 'src/legacy.ts', existingText: existing, projectedText: existing + '// note\n' }).allowed).toBe(false);
    expect(evaluateProposedChange({ relPath: 'src/legacy.ts', existingText: existing, projectedText: existing + 'export const x = 1;\n' }).allowed).toBe(false);
    expect(evaluateProposedChange({ relPath: 'src/legacy.ts', existingText: existing, projectedText: makeCodeLines(620) }).allowed).toBe(true);
  });

  it('blocks crossing 600 from below and allows exempt files', () => {
    expect(evaluateProposedChange({ relPath: 'src/grow.ts', existingText: makeCodeLines(590), projectedText: makeCodeLines(605) }).allowed).toBe(false);
    expect(evaluateProposedChange({ relPath: 'tests/big.test.ts', existingText: null, projectedText: makeCodeLines(700) }).allowed).toBe(true);
    expect(evaluateProposedChange({ relPath: 'src/big.d.ts', existingText: null, projectedText: makeCodeLines(700) }).allowed).toBe(true);
    expect(evaluateProposedChange({ relPath: 'src/migrations/001.ts', existingText: null, projectedText: makeCodeLines(700) }).allowed).toBe(true);
    const typeOnly = Array.from({ length: 620 }, (_, i) => `export type T${i} = string;`).join('\n');
    expect(evaluateProposedChange({ relPath: 'src/types.ts', existingText: null, projectedText: typeOnly }).allowed).toBe(true);
    const preGenerated = '// @generated\n' + makeCodeLines(650);
    expect(evaluateProposedChange({ relPath: 'src/gen.ts', existingText: preGenerated, projectedText: preGenerated + 'export const z = 1;\n' }).allowed).toBe(true);
  });

  it('blocks fake generated marker injection and minification/cramming evasion', () => {
    const big = makeCodeLines(620);
    const spoofed = evaluateProposedChange({ relPath: 'src/spoof.ts', existingText: big, projectedText: '// @generated\n' + big });
    expect(spoofed.violation).toBe('fake_generated_marker');

    const crammed = 'export const a = 1; export const b = 2; export const c = 3; export const d = 4; ' +
      'export const e = "' + 'x'.repeat(160) + '"; export const f = 5;';
    expect(detectMinificationEvasion(crammed, '.ts')).toContain('packs');
    expect(evaluateProposedChange({ relPath: 'src/cram.ts', existingText: 'export const ok = 1;\n', projectedText: crammed }).violation).toBe('minification_evasion');
  });

  it('extracts top-level Python split hints', () => {
    const py = ['def small():', '    return 1', '', 'def huge():', ...Array.from({ length: 50 }, (_, i) => `    x${i} = ${i}`)].join('\n');
    expect(extractModularSplitHints(py, '.py')[0]?.name).toBe('huge');
  });
});

describe('modular guard: anti-slop-engineering deterministic gates', () => {
  it('enforces SRE KISS 80-line function limit with shrinking ratchet', () => {
    const tooLong = makeFunction('bloated', 82);
    const denied = evaluateProposedChange({ relPath: 'src/fn.ts', existingText: null, projectedText: tooLong });
    expect(denied.allowed).toBe(false);
    expect(denied.findings.some((f) => f.ruleId === 'SRE_KISS_FUNCTION_TOO_LONG')).toBe(true);

    const legacy = makeFunction('legacyFn', 90);
    expect(evaluateProposedChange({ relPath: 'src/fn.ts', existingText: legacy, projectedText: makeFunction('legacyFn', 92) }).allowed).toBe(false);
    expect(evaluateProposedChange({ relPath: 'src/fn.ts', existingText: legacy, projectedText: makeFunction('legacyFn', 85) }).allowed).toBe(true);
    expect(evaluateProposedChange({ relPath: 'src/fn.ts', existingText: legacy, projectedText: legacy + 'export const helper = 1;\n' }).allowed).toBe(true);
  });

  it('blocks SRE YAGNI dead branches, speculative placeholders, and silent exception swallows', () => {
    const yagni = 'if (false) { console.log(1); }\n';
    expect(evaluateProposedChange({ relPath: 'src/y.ts', existingText: null, projectedText: yagni }).findings.some((f) => f.ruleId === 'SRE_YAGNI_DEAD_BRANCH')).toBe(true);

    const todo = ['// TO', 'DO(future): implement\nexport const x = 1;\n'].join('');
    expect(evaluateProposedChange({ relPath: 'src/t.ts', existingText: null, projectedText: todo }).findings.some((f) => f.ruleId === 'SRE_YAGNI_SPECULATIVE')).toBe(true);

    const emptyCatch = 'try { run(); } ' + ['catch (err) {', '}'].join(' ') + '\n';
    expect(evaluateProposedChange({ relPath: 'src/s.ts', existingText: null, projectedText: emptyCatch }).findings.some((f) => f.ruleId === 'SRE_SCALE_SILENT_SWALLOW')).toBe(true);

    const pySwallow = 'try:\n    run()\n' + ['except Exception:', '    pass'].join('\n') + '\n';
    expect(evaluateProposedChange({ relPath: 'workers/x.py', existingText: null, projectedText: pySwallow }).findings.some((f) => f.ruleId === 'SRE_SCALE_SILENT_SWALLOW')).toBe(true);
  });

  it('blocks AST slop: chained assertions, suppressions, conditional empty spreads, quadratic reduces', () => {
    const chained = 'export const v = input ' + ['as unk', 'nown as string;'].join('') + '\n';
    expect(evaluateProposedChange({ relPath: 'src/a.ts', existingText: null, projectedText: chained }).findings.some((f) => f.ruleId === 'AST_CHAINED_TYPE_ASSERTION')).toBe(true);

    const suppr = '// ' + ['@ts', '-ignore'].join('') + '\nexport const v = 1;\n';
    expect(evaluateProposedChange({ relPath: 'src/b.ts', existingText: null, projectedText: suppr }).findings.some((f) => f.ruleId === 'AST_SUPPRESSION_DIRECTIVE')).toBe(true);

    const spread = 'export const obj = { ...(flag ? { a: 1 } : {}) };\n';
    expect(evaluateProposedChange({ relPath: 'src/c.ts', existingText: null, projectedText: spread }).findings.some((f) => f.ruleId === 'AST_CONDITIONAL_EMPTY_SPREAD')).toBe(true);

    const quad = 'export const out = items.reduce((acc, item) => ({ ...acc, [item]: true }), {});\n';
    expect(evaluateProposedChange({ relPath: 'src/d.ts', existingText: null, projectedText: quad }).findings.some((f) => f.ruleId === 'AST_REDUCE_ACCUMULATOR_COPY')).toBe(true);
  });

  it('enforces comment budget CCR <= 0.35 (preserving JSDoc/SAFETY) and blocks obvious narration', () => {
    const code = makeCodeLines(40);
    const bloatedComments = Array.from({ length: 16 }, (_, i) => `// extra note ${i}`).join('\n') + '\n';
    const ccrDenied = evaluateProposedChange({ relPath: 'src/c.ts', existingText: null, projectedText: bloatedComments + code });
    expect(ccrDenied.findings.some((f) => f.ruleId === 'COMMENT_BUDGET_CCR')).toBe(true);

    const contracts = ['/**', ...Array.from({ length: 20 }, (_, i) => ` * doc ${i}`), ' */', '// SAFETY: immutable invariant'].join('\n') + '\n';
    expect(evaluateProposedChange({ relPath: 'src/c.ts', existingText: null, projectedText: contracts + code }).allowed).toBe(true);

    const narration = '// increment count\nexport const next = count + 1;\n';
    expect(evaluateProposedChange({ relPath: 'src/n.ts', existingText: null, projectedText: narration }).findings.some((f) => f.ruleId === 'COMMENT_OBVIOUS_NARRATION')).toBe(true);
  });

  it('enforces Demock and Mandela gates in test files', () => {
    const modMock = ['vi', '.mock("./db", () => ({}));'].join('') + '\n';
    expect(evaluateProposedChange({ relPath: 'tests/sample.test.ts', existingText: null, projectedText: modMock }).findings.some((f) => f.ruleId === 'DEMOCK_MODULE_MOCKING')).toBe(true);

    const taut = ['exp', 'ect(true).toBe(true);'].join('') + '\n';
    expect(evaluateProposedChange({ relPath: 'tests/sample.test.ts', existingText: null, projectedText: taut }).findings.some((f) => f.ruleId === 'MANDELA_TAUTOLOGICAL_ASSERTION')).toBe(true);

    const swallowed = ['try { exp', 'ect(1).toBe(2); } catch {}'].join('') + '\n';
    expect(evaluateProposedChange({ relPath: 'tests/sample.test.ts', existingText: null, projectedText: swallowed }).findings.some((f) => f.ruleId === 'MANDELA_SWALLOWED_ASSERTION')).toBe(true);
  });

  it('dogfoods cleanly on all guard modules themselves', () => {
    const guardFiles = [
      'scripts/modular-code-guard.ts',
      'scripts/modular-guard/scanner.ts',
      'scripts/modular-guard/structure.ts',
      'scripts/modular-guard/anti-slop-rules.ts',
      'scripts/modular-guard/edit-simulator.ts',
      'scripts/modular-guard/evaluator.ts',
    ];
    for (const relPath of guardFiles) {
      const content = readFileSync(resolve(REPO_ROOT, relPath), 'utf8');
      const result = evaluateProposedChange({ relPath, existingText: null, projectedText: content });
      expect({ relPath, allowed: result.allowed, reason: result.reason, lines: result.projectedCodeLines }).toEqual({
        relPath,
        allowed: true,
        reason: undefined,
        lines: result.projectedCodeLines,
      });
      expect(result.projectedCodeLines).toBeLessThanOrEqual(400);
    }
  });
});

describe('modular guard: tool edit simulation', () => {
  it('simulates Antigravity, Claude Code, and Kimi edit payloads', () => {
    expect(simulateToolEdit('write_file', { Content: 'a\n' }, null)).toEqual({ kind: 'ok', projectedText: 'a\n' });
    expect(simulateToolEdit('write_file', { Content: 'b\n', Append: true }, 'a\n')).toEqual({ kind: 'ok', projectedText: 'a\nb\n' });
    expect(simulateToolEdit('edit_file', { Target: 'foo', Replacement: 'bar' }, 'foo + foo')).toEqual({ kind: 'ok', projectedText: 'bar + bar' });
    expect(simulateToolEdit('edit_file', { Edits: [{ Target: 'alpha', Replacement: '1' }, { Target: 'beta', Replacement: '2' }] }, 'alpha and beta')).toEqual({
      kind: 'ok',
      projectedText: '1 and 2',
    });
    expect(simulateToolEdit('edit_file', { Edits: [{ Target: 'missing', Replacement: 'x' }] }, 'abc')).toEqual({ kind: 'unmatched' });
    expect(simulateToolEdit('replace_file_content', { TargetContent: 'x', ReplacementContent: 'y', StartLine: 2, EndLine: 2 }, 'x\nx\nx')).toEqual({
      kind: 'ok',
      projectedText: 'x\ny\nx',
    });
    expect(simulateToolEdit('multi_replace_file_content', {
      ReplacementChunks: [
        { TargetContent: 'one', ReplacementContent: '1', StartLine: 1, EndLine: 1 },
        { TargetContent: 'two', ReplacementContent: '2', StartLine: 2, EndLine: 2 },
      ],
    }, 'one\ntwo')).toEqual({ kind: 'ok', projectedText: '1\n2' });
    expect(simulateToolEdit('Write', { content: 'hi' }, null)).toEqual({ kind: 'ok', projectedText: 'hi' });
    expect(simulateToolEdit('Edit', { old_string: 'a', new_string: 'b', replace_all: false }, 'a a')).toEqual({ kind: 'ok', projectedText: 'b a' });
    expect(simulateToolEdit('MultiEdit', { edits: [{ old_string: 'a', new_string: '1' }, { old_string: 'b', new_string: '2' }] }, 'a b')).toEqual({
      kind: 'ok',
      projectedText: '1 2',
    });
    expect(simulateToolEdit('kimi_cli.tools.file:StrReplaceFile', { edit: [{ old: 'x', new: 'z' }] }, 'x')).toEqual({
      kind: 'ok',
      projectedText: 'z',
    });
  });
});

describe('modular guard: CLI hook, staged, and install protocols', () => {
  it('enforces Antigravity PreToolUse protojson contract and ignores outside-workspace paths', () => {
    const root = makeTempDir('modular-guard-agy-');
    const denyRes = runGuard([], JSON.stringify({
      cwd: root,
      toolCall: { name: 'write_file', args: { Path: join(root, 'src/huge.ts'), Content: makeCodeLines(610) } },
    }));
    expect(denyRes.status).toBe(0);
    const parsedRaw: unknown = JSON.parse(denyRes.stdout);
    const parsedEntries = Object.fromEntries(Object.entries(parsedRaw ?? {}));
    expect(Object.keys(parsedEntries).toSorted()).toEqual(['decision', 'reason']);
    expect(parsedEntries.decision).toBe('deny');
    expect(String(parsedEntries.reason)).toContain('610');

    const outsideRes = runGuard([], JSON.stringify({
      cwd: root,
      toolCall: { name: 'write_file', args: { Path: '/tmp/outside-file.ts', Content: makeCodeLines(700) } },
    }));
    expect(outsideRes.status).toBe(0);
    expect(JSON.parse(outsideRes.stdout)).toEqual({ decision: 'allow' });
  });

  it('enforces Claude Code PreToolUse exit code 2 on deny and 0 on allow', () => {
    const root = makeTempDir('modular-guard-claude-');
    const denyRes = runGuard([], JSON.stringify({
      cwd: root,
      tool_name: 'Write',
      tool_input: { file_path: join(root, 'src/huge.ts'), content: makeCodeLines(610) },
    }));
    expect(denyRes.status).toBe(2);
    expect(denyRes.stderr).toContain('MODULAR CODE GUARD');

    const allowRes = runGuard([], JSON.stringify({
      cwd: root,
      tool_name: 'Write',
      tool_input: { file_path: join(root, 'src/small.ts'), content: makeCodeLines(100) },
    }));
    expect(allowRes.status).toBe(0);
  });

  it('blocks staging >600 line files and allows shrinking in --staged mode', () => {
    const repo = makeTempDir('modular-guard-git-');
    const gitEnv = cleanGitEnv();
    spawnSync('git', ['init'], { cwd: repo, env: gitEnv });
    spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, env: gitEnv });
    spawnSync('git', ['config', 'user.name', 'Test'], { cwd: repo, env: gitEnv });
    mkdirSync(join(repo, 'src'), { recursive: true });
    writeFileSync(join(repo, 'src/big.ts'), makeCodeLines(610));
    spawnSync('git', ['add', 'src/big.ts'], { cwd: repo, env: gitEnv });

    const blocked = runGuard(['--staged'], undefined, repo);
    expect(blocked.status).toBe(1);
    expect(blocked.stderr).toContain('src/big.ts');

    spawnSync('git', ['commit', '--no-verify', '-m', 'seed'], { cwd: repo, env: gitEnv });
    writeFileSync(join(repo, 'src/big.ts'), makeCodeLines(580));
    spawnSync('git', ['add', 'src/big.ts'], { cwd: repo, env: gitEnv });
    expect(runGuard(['--staged'], undefined, repo).status).toBe(0);
  });

  it('installs and idempotently merges .agents/hooks.json and .claude/settings.json', () => {
    const root = makeTempDir('modular-guard-install-');
    mkdirSync(join(root, '.agents'), { recursive: true });
    mkdirSync(join(root, '.claude'), { recursive: true });
    writeFileSync(join(root, '.agents', 'hooks.json'), JSON.stringify({ existingHook: { enabled: true } }, null, 2));
    writeFileSync(join(root, '.claude', 'settings.json'), JSON.stringify({
      theme: 'dark',
      hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo ok' }] }] },
    }, null, 2));

    expect(runGuard(['--install-hooks', root]).status).toBe(0);
    expect(runGuard(['--install-hooks', root]).status).toBe(0);

    const agyRaw: unknown = JSON.parse(readFileSync(join(root, '.agents', 'hooks.json'), 'utf8'));
    const agy = Object.fromEntries(Object.entries(agyRaw ?? {}));
    expect(agy.existingHook).toEqual({ enabled: true });
    expect(agy['modular-code-guard']).toBeDefined();

    const claudeRaw: unknown = JSON.parse(readFileSync(join(root, '.claude', 'settings.json'), 'utf8'));
    const claude = Object.fromEntries(Object.entries(claudeRaw ?? {}));
    expect(claude.theme).toBe('dark');
    const claudeHooks = Object.fromEntries(Object.entries(claude.hooks ?? {}));
    const preToolUse = Array.isArray(claudeHooks.PreToolUse) ? claudeHooks.PreToolUse : [];
    const guardEntries = preToolUse.filter((entry: unknown) => {
      const rec = Object.fromEntries(Object.entries(entry ?? {}));
      const list = Array.isArray(rec.hooks) ? rec.hooks : [];
      return list.some((item: unknown) => Object.fromEntries(Object.entries(item ?? {})).command === 'bun run scripts/modular-code-guard.ts');
    });
    expect(guardEntries).toHaveLength(1);
    expect(preToolUse).toHaveLength(2);
  });
});
