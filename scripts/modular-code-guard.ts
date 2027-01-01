#!/usr/bin/env bun
import { spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { asRecord, simulateToolEdit } from './modular-guard/edit-simulator';
import { evaluateProposedChange } from './modular-guard/evaluator';
import { IGNORED_DIR_SEGMENTS, isGuardedSourcePath, normalizePosixPath } from './modular-guard/scanner';

const ANTIGRAVITY_MATCHER = 'edit_file|write_file|write_to_file|replace_file_content|multi_replace_file_content';
const ANTIGRAVITY_HOOK_CMD = 'bun run ../scripts/modular-code-guard.ts';
const CLAUDE_MATCHER = 'Write|Edit|MultiEdit|WriteFile|StrReplaceFile';
const CLAUDE_HOOK_CMD = 'bun run scripts/modular-code-guard.ts';

function readTextOrNull(filePath: string): string | null {
  try {
    return readFileSync(filePath, 'utf8');
  } catch (err) {
    if (typeof err === 'object' && err !== null && 'code' in err && err.code === 'ENOENT') return null;
    throw err;
  }
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function isInsideRoot(targetPath: string, rootDir: string): boolean {
  const rel = relative(rootDir, targetPath);
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel);
}

function emitAntigravityAllow(): void {
  process.stdout.write(JSON.stringify({ decision: 'allow' }));
}

function evaluateToolCall(toolName: string, args: Record<string, unknown>, rawTarget: string, repoRoot: string): string | undefined {
  const targetPath = isAbsolute(rawTarget) ? resolve(rawTarget) : resolve(repoRoot, rawTarget);
  if (!isInsideRoot(targetPath, repoRoot)) return undefined;
  const relPath = normalizePosixPath(relative(repoRoot, targetPath));
  if (!isGuardedSourcePath(relPath)) return undefined;
  const existingText = readTextOrNull(targetPath);
  const simulated = simulateToolEdit(toolName, args, existingText);
  if (simulated.kind !== 'ok') return undefined;
  const result = evaluateProposedChange({ relPath, existingText, projectedText: simulated.projectedText });
  return !result.allowed ? result.reason : undefined;
}

function handleAntigravityHook(payload: Record<string, unknown>, scriptRoot: string): void {
  const toolCall = asRecord(payload.toolCall);
  const toolName = asString(toolCall?.name);
  const args = asRecord(toolCall?.args);
  const rawTarget = asString(args?.Path) ?? asString(args?.path) ?? asString(args?.TargetFile) ?? asString(args?.filePath);
  if (!toolName || !args || !rawTarget) {
    emitAntigravityAllow();
    return;
  }
  const workspaceList = Array.isArray(payload.workspacePaths) ? payload.workspacePaths : [];
  const repoRoot = resolve(asString(payload.cwd) ?? asString(workspaceList[0]) ?? scriptRoot);
  const denyReason = evaluateToolCall(toolName, args, rawTarget, repoRoot);
  if (denyReason) process.stdout.write(JSON.stringify({ decision: 'deny', reason: denyReason }));
  else emitAntigravityAllow();
}

function handleClaudeHook(payload: Record<string, unknown>): void {
  const toolName = asString(payload.tool_name);
  const toolInput = asRecord(payload.tool_input);
  const rawTarget = asString(toolInput?.path) ?? asString(toolInput?.file_path);
  if (!toolName || !toolInput || !rawTarget) {
    process.stdout.write('{}');
    return;
  }
  const repoRoot = resolve(asString(payload.cwd) ?? process.cwd());
  const denyReason = evaluateToolCall(toolName, toolInput, rawTarget, repoRoot);
  if (denyReason) {
    process.stderr.write(`${denyReason}\n`);
    process.exitCode = 2;
    return;
  }
  process.stdout.write('{}');
}

function handleHookPayload(rawStdin: string): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawStdin);
  } catch {
    emitAntigravityAllow();
    return;
  }
  const payload = asRecord(parsed);
  if (!payload) {
    emitAntigravityAllow();
    return;
  }
  const scriptRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  if ('toolCall' in payload) {
    handleAntigravityHook(payload, scriptRoot);
    return;
  }
  if ('tool_name' in payload) {
    handleClaudeHook(payload);
    return;
  }
  emitAntigravityAllow();
}

function gitShow(root: string, spec: string): string | null {
  const res = spawnSync('git', ['show', spec], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (res.error || res.status !== 0) return null;
  return res.stdout;
}

function runStagedCheck(root: string): number {
  const diff = spawnSync('git', ['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  if (diff.error || diff.status !== 0) {
    process.stderr.write('[MODULAR CODE GUARD] Failed to list staged files.\n');
    return 1;
  }
  let violations = 0;
  for (const rawFile of diff.stdout.split('\0').filter(Boolean)) {
    const relPath = normalizePosixPath(rawFile);
    if (!isGuardedSourcePath(relPath)) continue;
    const projectedText = gitShow(root, `:${relPath}`);
    if (projectedText === null) continue;
    const existingText = gitShow(root, `HEAD:${relPath}`);
    const result = evaluateProposedChange({ relPath, existingText, projectedText });
    if (!result.allowed && result.reason) {
      violations += 1;
      process.stderr.write(`${result.reason}\n\n`);
    }
  }
  if (violations === 0) {
    console.log('Modular code guard: staged files OK.');
    return 0;
  }
  process.stderr.write(`Modular code guard: ${violations} violation(s) blocked.\n`);
  return 1;
}

function collectFilesRecursive(root: string, dir: string, out: string[]): void {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (IGNORED_DIR_SEGMENTS.has(name)) continue;
    const full = join(dir, name);
    let stats: ReturnType<typeof statSync>;
    try {
      stats = statSync(full);
    } catch {
      continue;
    }
    if (stats.isDirectory()) collectFilesRecursive(root, full, out);
    else if (stats.isFile()) {
      const rel = normalizePosixPath(relative(root, full));
      if (isGuardedSourcePath(rel)) out.push(rel);
    }
  }
}

function runStaticCheck(root: string, requestedPaths: readonly string[]): number {
  const targets: string[] = [];
  if (requestedPaths.length > 0) {
    for (const raw of requestedPaths) {
      const abs = isAbsolute(raw) ? resolve(raw) : resolve(root, raw);
      let stats: ReturnType<typeof statSync>;
      try {
        stats = statSync(abs);
      } catch {
        continue;
      }
      if (stats.isDirectory()) collectFilesRecursive(root, abs, targets);
      else if (stats.isFile()) targets.push(normalizePosixPath(relative(root, abs)));
    }
  } else {
    collectFilesRecursive(root, root, targets);
  }

  let violations = 0;
  for (const relPath of targets.toSorted()) {
    if (!isGuardedSourcePath(relPath)) continue;
    const text = readTextOrNull(resolve(root, relPath));
    if (text === null) continue;
    const result = evaluateProposedChange({ relPath, existingText: null, projectedText: text });
    if (!result.allowed && result.reason) {
      violations += 1;
      process.stderr.write(`${result.reason}\n\n`);
    }
  }
  if (violations === 0) {
    console.log(`Modular code guard: ${targets.length} file(s) checked, 0 violations.`);
    return 0;
  }
  process.stderr.write(`Modular code guard: ${violations} violation(s) found.\n`);
  return 1;
}

function readJsonRecord(filePath: string): Record<string, unknown> {
  const raw = readTextOrNull(filePath);
  if (raw === null || !raw.trim()) return {};
  const parsed: unknown = JSON.parse(raw);
  return asRecord(parsed) ?? {};
}

function installHooks(targetRoot: string): number {
  const agentsDir = join(targetRoot, '.agents');
  mkdirSync(agentsDir, { recursive: true });
  const agentsHooksPath = join(agentsDir, 'hooks.json');
  const agentsConfig = readJsonRecord(agentsHooksPath);
  agentsConfig['modular-code-guard'] = {
    PreToolUse: [
      { matcher: ANTIGRAVITY_MATCHER, hooks: [{ type: 'command', command: ANTIGRAVITY_HOOK_CMD, timeout: 10 }] },
    ],
  };
  writeFileSync(agentsHooksPath, JSON.stringify(agentsConfig, null, 2) + '\n');

  const claudeDir = join(targetRoot, '.claude');
  mkdirSync(claudeDir, { recursive: true });
  const claudeSettingsPath = join(claudeDir, 'settings.json');
  const claudeConfig = readJsonRecord(claudeSettingsPath);
  const existingHooks = asRecord(claudeConfig.hooks) ?? {};
  const existingPre = Array.isArray(existingHooks.PreToolUse) ? existingHooks.PreToolUse : [];
  const filteredPre = existingPre.filter((entry) => {
    const rec = asRecord(entry);
    const list = Array.isArray(rec?.hooks) ? rec.hooks : [];
    return !list.some((item) => asRecord(item)?.command === CLAUDE_HOOK_CMD);
  });
  filteredPre.push({ matcher: CLAUDE_MATCHER, hooks: [{ type: 'command', command: CLAUDE_HOOK_CMD, timeout: 10 }] });
  claudeConfig.hooks = { ...existingHooks, PreToolUse: filteredPre };
  writeFileSync(claudeSettingsPath, JSON.stringify(claudeConfig, null, 2) + '\n');

  console.log(`Installed modular-code-guard hooks in ${agentsHooksPath} and ${claudeSettingsPath}.`);
  return 0;
}

function main(): void {
  const args = process.argv.slice(2);
  const mode = args[0] ?? '--hook';
  if (mode === '--staged') {
    process.exitCode = runStagedCheck(process.cwd());
    return;
  }
  if (mode === '--check') {
    process.exitCode = runStaticCheck(process.cwd(), args.slice(1));
    return;
  }
  if (mode === '--install-hooks') {
    process.exitCode = installHooks(args[1] ? resolve(args[1]) : process.cwd());
    return;
  }
  if (mode === '--hook') {
    let raw = '';
    try {
      raw = readFileSync(0, 'utf8');
    } catch {
      emitAntigravityAllow();
      return;
    }
    if (!raw.trim()) {
      emitAntigravityAllow();
      return;
    }
    handleHookPayload(raw);
    return;
  }
  process.stderr.write('Usage: modular-code-guard.ts [--hook | --staged | --check [paths...] | --install-hooks [dir]]\n');
  process.exitCode = 1;
}

if (import.meta.main) main();
