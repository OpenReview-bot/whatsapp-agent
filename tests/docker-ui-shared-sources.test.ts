import { describe, expect, it } from 'bun:test';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

// The v1.13.0 image build failed because the cockpit imports shared message shapes from
// ../src while the ui-builder stage copied only one of those files. Every file the cockpit
// reaches under src/ must be inside what that stage copies.
const root = join(import.meta.dir, '..');
const dockerfile = readFileSync(join(root, 'Dockerfile'), 'utf8');

function uiBuilderStage(source: string): string {
  const start = source.search(/^FROM\s+\S+\s+AS\s+ui-builder\b/im);
  const next = source.slice(start + 1).search(/^FROM\s/m);
  expect(start).toBeGreaterThanOrEqual(0);
  return next < 0 ? source.slice(start) : source.slice(start, start + 1 + next);
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.(ts|tsx)$/.test(name) ? [path] : [];
  });
}

function copiedSources(stage: string): string[] {
  return [...stage.matchAll(/^COPY\s+(src\/\S*)\s+\S+/gm)].map((match) => match[1] ?? '');
}

describe('Docker ui-builder stage carries the server sources the cockpit imports', () => {
  it('copies every src/ path that ui/src imports', () => {
    const copied = copiedSources(uiBuilderStage(dockerfile));
    const imported = new Set<string>();
    for (const file of sourceFiles(join(root, 'ui', 'src'))) {
      // Any quote style, and `import(...)` as well as `from`, so formatting cannot hide an import.
      for (const match of readFileSync(file, 'utf8').matchAll(/(?:from|import)\s*\(?\s*(['"`])((?:\.\.\/)+src\/[^'"`]+)\1/g)) {
        const target = relative(root, join(file, '..', match[2] ?? ''));
        if (target.startsWith('src/')) imported.add(target);
      }
    }
    expect(imported.size).toBeGreaterThan(0);
    const missing = [...imported].filter((path) => !copied.some((entry) => entry.endsWith('/') ? path.startsWith(entry) : path.startsWith(entry.replace(/\.ts$/, ''))));
    expect(missing).toEqual([]);
  });
});
