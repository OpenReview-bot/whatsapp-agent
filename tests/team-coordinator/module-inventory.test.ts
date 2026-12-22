import { expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';

// Guards the #260 module inventory (docs/architecture/team-follow-up-verifier-wiring-inventory.md):
// project-mode modules unreachable from production entries stay explicitly experimental, so dead
// code cannot silently re-enter the runtime while the unification ADR (docs/adr/0001) is pending.

const ENTRIES = ['src/index.ts', 'src/server/api.ts', 'src/mcp/server.ts', 'src/cli.ts', 'src/doctor.ts'];

const EXPERIMENTAL_PROJECT_MODULES = [
  'src/agent/team-coordinator/activation-contracts.ts',
  'src/agent/team-coordinator/activation-schema.ts',
  'src/agent/team-coordinator/activation.ts',
  'src/agent/team-coordinator/dependency-contracts.ts',
  'src/agent/team-coordinator/dependency-schema.ts',
  'src/agent/team-coordinator/dependency.ts',
  'src/agent/team-coordinator/dialogue-interpretation.ts',
  'src/agent/team-coordinator/dialogue.ts',
  'src/agent/team-coordinator/eval-runner.ts',
  'src/agent/team-coordinator/learning/evaluator.ts',
  'src/agent/team-coordinator/learning/memory-policy.ts',
  'src/agent/team-coordinator/learning/reflection.ts',
  'src/agent/team-coordinator/learning/retrieval.ts',
  'src/agent/team-coordinator/observability.ts',
  'src/agent/team-coordinator/playbooks/amendments.ts',
  'src/agent/team-coordinator/playbooks/distiller.ts',
  'src/agent/team-coordinator/playbooks/runner.ts',
  'src/agent/team-coordinator/playbooks/triggers.ts',
  'src/agent/team-coordinator/scheduler-calendar.ts',
  'src/agent/team-coordinator/scheduler.ts',
  // vertex-draft-adapter.ts left this inventory in #258 slice 4: the draft
  // implementation moved to src/ai/providers/vertex-draft.ts and is
  // production-reachable through the draft slot mount.
];

// The production verifier seam: implemented and tested, composition-root activation waits on the
// runtime-facts sources named in the wiring inventory.
const WIRING_SEAM_MODULES = ['src/agent/team-coordinator/live-delivery.ts'];

function listSources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return listSources(path);
    return entry.name.endsWith('.ts') ? [path] : [];
  });
}

function reachableFromEntries(sources: Map<string, string>): Set<string> {
  const seen = new Set<string>(ENTRIES);
  const stack = [...ENTRIES];
  while (stack.length) {
    const current = stack.pop();
    if (current === undefined) break;
    const text = sources.get(current) ?? '';
    for (const match of text.matchAll(/(?:from\s+|import\s*\(\s*)'(\.[^']+)'/g)) {
      const specifier = match[1];
      if (specifier === undefined) continue;
      const base = normalize(join(dirname(current), specifier));
      for (const candidate of [`${base}.ts`, join(base, 'index.ts')]) {
        if (sources.has(candidate) && !seen.has(candidate)) {
          seen.add(candidate);
          stack.push(candidate);
        }
      }
    }
  }
  return seen;
}

test('unreachable project-mode modules match the experimental inventory', () => {
  const sources = new Map(listSources('src').map(path => [path, readFileSync(path, 'utf8')]));
  const reachable = reachableFromEntries(sources);
  const unreachable = [...sources.keys()]
    .filter(path => path.startsWith('src/agent/team-coordinator/') && !path.includes('/executive/'))
    .filter(path => !reachable.has(path))
    .toSorted();
  expect(unreachable).toEqual([...EXPERIMENTAL_PROJECT_MODULES, ...WIRING_SEAM_MODULES].toSorted());
});

test('every experimental project-mode module carries the experimental marker', () => {
  for (const path of EXPERIMENTAL_PROJECT_MODULES) {
    expect(readFileSync(path, 'utf8')).toContain('@experimental');
  }
});
