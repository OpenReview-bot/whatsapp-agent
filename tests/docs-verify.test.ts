import { describe, expect, it } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  collectAnchors,
  extractMarkdownLinks,
  parseStatusFactsBlock,
  renderStatusFactsBlock,
  slugifyHeading,
  verifyDocs,
  writeStatusDoc,
} from '../scripts/docs-verify';
import type { StatusFacts } from '../scripts/status-facts';

// #227 (decision 5A): docs-verify is the decision-free documentation harness —
// internal link/anchor integrity, status-facts freshness, and numeric-claim
// evidence over README + docs/ + the changelog site.

const FACTS: StatusFacts = {
  commit: 'abc1234',
  bunVersion: '1.4.4',
  testFiles: { backend: 3, ui: 2 },
  mcpTools: { standaloneManaged: 10, fullProfile: 11, readOnlyNoChannel: 5, scopedReader: 2 },
  httpMcpEndpointRegistered: true,
};

function makeFixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'docs-verify-'));
  for (const [path, content] of Object.entries(files)) {
    const full = join(root, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return root;
}

function statusDoc(blockFacts: StatusFacts): string {
  return [
    '# Implementation status at main abc1234 (refreshed 2026-12-20)',
    '',
    'Counts below are reproducible with `bun scripts/status-facts.ts`.',
    '',
    renderStatusFactsBlock(blockFacts),
    '',
    `The standalone server binds **${FACTS.mcpTools.standaloneManaged}** tools, ${FACTS.mcpTools.fullProfile} in the full runtime profiles, and ${FACTS.mcpTools.readOnlyNoChannel} read-only tools when no channel is attached.`,
    '',
    '| HTTP MCP endpoint | registered |',
    '',
  ].join('\n');
}

describe('docs-verify slug and anchor handling (#227)', () => {
  it('slugifies headings the GitHub way', () => {
    expect(slugifyHeading('Runtime Attach')).toBe('runtime-attach');
    expect(slugifyHeading('MCP Tools & Profiles!')).toBe('mcp-tools--profiles');
    expect(slugifyHeading('Using `bun run start`')).toBe('using-bun-run-start');
    expect(slugifyHeading('See [the guide](guide.md)')).toBe('see-the-guide');
  });

  it('collects heading anchors with duplicate suffixes and HTML ids', () => {
    const anchors = collectAnchors('# Title\n\n## Setup\n\n## Setup\n\n<a id="custom"></a>\n');
    expect(anchors.has('title')).toBe(true);
    expect(anchors.has('setup')).toBe(true);
    expect(anchors.has('setup-1')).toBe(true);
    expect(anchors.has('custom')).toBe(true);
  });
});

describe('docs-verify link extraction (#227)', () => {
  it('extracts inline, image, angle-bracket, and reference links with line numbers', () => {
    const md = [
      'See [the guide](docs/guide.md) and ![logo](assets/logo.png).',
      'Angle form: [spec](<docs/my spec.md>).',
      'Titled: [spec](docs/spec.md "The spec").',
      'Reference: [guide][g].',
      '',
      '[g]: docs/guide.md',
    ].join('\n');
    const links = extractMarkdownLinks(md);
    expect(links).toContainEqual({ target: 'docs/guide.md', line: 1 });
    expect(links).toContainEqual({ target: 'assets/logo.png', line: 1 });
    expect(links).toContainEqual({ target: 'docs/my spec.md', line: 2 });
    expect(links).toContainEqual({ target: 'docs/spec.md', line: 3 });
    expect(links).toContainEqual({ target: 'docs/guide.md', line: 6 });
  });

  it('ignores links inside fenced code blocks and inline code spans', () => {
    const md = [
      'Real: [ok](ok.md).',
      '',
      '```md',
      '[fenced](missing.md)',
      '```',
      '',
      'Inline: `[span](missing.md)` stays text.',
    ].join('\n');
    const links = extractMarkdownLinks(md);
    expect(links).toEqual([{ target: 'ok.md', line: 1 }]);
  });

  it('keeps a four-backtick block open across an inner three-backtick line', () => {
    const md = [
      '````md',
      '```',
      '[inside](missing.md)',
      '```',
      '````',
      'After: [ok](ok.md).',
      '~~~',
      '``` not a closer for tildes',
      '[still-inside](missing.md)',
      '~~~ trailing text is not a closer either',
      '~~~',
    ].join('\n');
    expect(extractMarkdownLinks(md)).toEqual([{ target: 'ok.md', line: 6 }]);
    expect(collectAnchors('````\n```\n# Not a heading\n````\n# Real').has('not-a-heading')).toBe(false);
  });
});

describe('docs-verify link and anchor integrity (#227)', () => {
  it('flags a broken relative link with file and line', () => {
    const root = makeFixture({
      'README.md': '# Fixture\n\nSee [the guide](docs/guide.md).\n',
      'docs/guide.md': '# Guide\n',
    });
    try {
      const clean = verifyDocs(root, { facts: FACTS });
      expect(clean.ok).toBe(true);

      writeFileSync(join(root, 'README.md'), '# Fixture\n\nSee [the guide](docs/missing.md).\n');
      const broken = verifyDocs(root, { facts: FACTS });
      expect(broken.ok).toBe(false);
      expect(broken.issues).toContainEqual(
        expect.objectContaining({ file: 'README.md', line: 3, kind: 'broken-link' }),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('flags broken same-file and cross-file anchors but accepts valid ones', () => {
    const root = makeFixture({
      'README.md': '# Fixture\n\n[local](#setup) [cross](docs/guide.md#install) [dir](docs/)\n\n## Setup\n',
      'docs/guide.md': '# Guide\n\n## Install\n',
    });
    try {
      expect(verifyDocs(root, { facts: FACTS }).ok).toBe(true);

      writeFileSync(join(root, 'README.md'), '# Fixture\n\n[local](#nope) [cross](docs/guide.md#gone)\n\n## Setup\n');
      const report = verifyDocs(root, { facts: FACTS });
      expect(report.ok).toBe(false);
      expect(report.issues.filter((issue) => issue.kind === 'broken-anchor')).toHaveLength(2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('ignores external and mailto links and covers changelog-site markdown', () => {
    const root = makeFixture({
      'README.md': '# Fixture\n\n[web](https://example.com/x) [mail](mailto:a@b.c)\n',
      'changelog-site/notes.md': '# Notes\n\n[broken](../nowhere.md)\n',
    });
    try {
      const report = verifyDocs(root, { facts: FACTS });
      expect(report.ok).toBe(false);
      expect(report.issues).toContainEqual(
        expect.objectContaining({ file: 'changelog-site/notes.md', kind: 'broken-link' }),
      );
      expect(report.issues.some((issue) => issue.file === 'README.md')).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('docs-verify status-facts freshness (#227)', () => {
  it('round-trips the generated facts block', () => {
    const parsed = parseStatusFactsBlock(statusDoc(FACTS));
    expect(parsed?.testFiles).toEqual(FACTS.testFiles);
    expect(parsed?.mcpTools).toEqual(FACTS.mcpTools);
    expect(parsed?.httpMcpEndpointRegistered).toBe(true);
  });

  it('flags a stale block and passes after regeneration', () => {
    const stale: StatusFacts = { ...FACTS, testFiles: { backend: 99, ui: 2 } };
    const root = makeFixture({ 'docs/IMPLEMENTATION_STATUS.md': statusDoc(stale) });
    try {
      const before = verifyDocs(root, { facts: FACTS });
      expect(before.ok).toBe(false);
      expect(before.issues).toContainEqual(expect.objectContaining({ kind: 'stale-status-facts' }));

      writeStatusDoc(root, FACTS, '2026-12-20');
      const after = verifyDocs(root, { facts: FACTS });
      expect(after.issues.filter((issue) => issue.kind === 'stale-status-facts')).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('flags a missing facts block', () => {
    const root = makeFixture({
      'docs/IMPLEMENTATION_STATUS.md': '# Implementation status at main abc1234 (refreshed 2026-12-20)\n\nNo block here.\n',
    });
    try {
      const report = verifyDocs(root, { facts: FACTS });
      expect(report.issues).toContainEqual(expect.objectContaining({ kind: 'missing-status-block' }));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('docs-verify numeric claims (#227)', () => {
  it('flags a stated tool count that disagrees with the facts', () => {
    const root = makeFixture({
      'docs/IMPLEMENTATION_STATUS.md': statusDoc(FACTS).replace('binds **10** tools', 'binds **42** tools'),
    });
    try {
      const report = verifyDocs(root, { facts: FACTS });
      expect(report.issues).toContainEqual(expect.objectContaining({ kind: 'numeric-claim' }));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('flags a README tool total that disagrees with its own table', () => {
    const readme = [
      '# Fixture',
      '',
      'The MCP server exposes 3 tools.',
      '',
      '| `whatsapp_a` | x |',
      '| `whatsapp_b` | x |',
      '',
    ].join('\n');
    const root = makeFixture({ 'README.md': readme });
    try {
      const report = verifyDocs(root, { facts: FACTS });
      expect(report.issues).toContainEqual(expect.objectContaining({ file: 'README.md', kind: 'numeric-claim' }));

      writeFileSync(join(root, 'README.md'), readme.replace('exposes 3 tools', 'exposes 2 tools'));
      expect(verifyDocs(root, { facts: FACTS }).ok).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('requires evidence for money and savings claims (AC-32)', () => {
    const root = makeFixture({
      'docs/guide.md': '# Guide\n\nIt costs $5 per month and gives 40% savings on tokens.\n',
    });
    try {
      const report = verifyDocs(root, { facts: FACTS });
      expect(report.issues.filter((issue) => issue.kind === 'unevidenced-claim').length).toBeGreaterThan(0);

      writeFileSync(
        join(root, 'docs/guide.md'),
        '# Guide\n\nIt costs $5 per month ([pricing](https://example.com/pricing)); token savings are not measured.\n',
      );
      expect(verifyDocs(root, { facts: FACTS }).ok).toBe(true);

      writeFileSync(
        join(root, 'docs/guide.md'),
        '# Guide\n\nA $300 trial credit exists for new accounts. See <https://example.com/free>.\n',
      );
      expect(verifyDocs(root, { facts: FACTS }).ok).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('stays linear on adversarial bracket input (FL-086)', () => {
    const adversarial = `[${'['.repeat(50_000)}](x${']('.repeat(50_000)}`;
    const started = performance.now();
    extractMarkdownLinks(adversarial);
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});
