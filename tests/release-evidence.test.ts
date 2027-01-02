import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { buildEvidence, isClassificationEntry, renderEvidenceMarkdown, type EvidenceInput, type ReleaseConfig } from '../scripts/release-evidence';

// #229 (AC-34): the generator fails closed on every gap AC-34 names.

const SHA = 'a'.repeat(40);
const CONFIG: ReleaseConfig = {
  requiredChecks: ['Run Unit, Integration & UI Quality Gates', 'Typecheck and Lint (blocking)'],
  rollbackArtifacts: ['src/persistence/backup.ts'],
  liveClaims: [],
  pilot: { approved: false, evidence: null, scope: 'Synthetic evidence only.' },
};

function input(overrides: Partial<EvidenceInput> = {}): EvidenceInput {
  return {
    sha: SHA,
    generatedAt: '2026-12-23T00:00:00.000Z',
    openItems: [{ number: 592, kind: 'pr', title: 'chore(main): release 1.13.0' }, { number: 270, kind: 'issue', title: 'Split oversized modules' }],
    classification: {
      592: { bucket: 'deferred', reason: 'On hold by the owner.' },
      270: { bucket: 'deferred', reason: 'P3.' },
    },
    checks: [
      { name: 'Run Unit, Integration & UI Quality Gates', conclusion: 'success' },
      { name: 'Typecheck and Lint (blocking)', conclusion: 'success' },
    ],
    config: CONFIG,
    statusFacts: { fresh: true, detail: 'matches' },
    artifactExists: () => true,
    ...overrides,
  };
}

describe('release evidence generator (#229 AC-34)', () => {
  it('a classified, green, fresh, synthetic bundle is valid and releasable, and never signs off', () => {
    const bundle = buildEvidence(input());
    expect(bundle.problems).toEqual([]);
    expect(bundle.releasable).toBe(true);
    expect(bundle.signoff).toContain('owner signs off by approving and merging');
    expect(renderEvidenceMarkdown(bundle)).toContain('No live claims: this bundle is synthetic evidence only.');
  });

  it('escapes HTML and pipes that an issue title carries into the markdown table', () => {
    const bundle = buildEvidence(input({
      openItems: [{ number: 270, kind: 'issue', title: 'Never render a fake +<lid> | raw & <b>bold</b>' }],
      classification: { 270: { bucket: 'deferred', reason: 'P3 <later>.' } },
    }));
    const markdown = renderEvidenceMarkdown(bundle);
    expect(markdown).toContain('Never render a fake +&lt;lid&gt; \\| raw &amp; &lt;b&gt;bold&lt;/b&gt;');
    expect(markdown).toContain('P3 &lt;later&gt;.');
    expect(markdown).not.toContain('<lid>');
  });

  it('an open item with no bucket fails the bundle', () => {
    const bundle = buildEvidence(input({ openItems: [...input().openItems, { number: 900, kind: 'issue', title: 'New risk' }] }));
    expect(bundle.problems).toContain('#900 (issue) is open and unclassified');
    expect(bundle.items.find((item) => item.number === 900)?.bucket).toBe('unclassified');
    expect(bundle.releasable).toBe(false);
  });

  it('a release-blocking item keeps a valid bundle from being releasable', () => {
    const bundle = buildEvidence(input({ classification: { ...input().classification, 270: { bucket: 'release-blocking', reason: 'Must land first.' } } }));
    expect(bundle.problems).toEqual([]);
    expect(bundle.releasable).toBe(false);
    expect(renderEvidenceMarkdown(bundle)).toContain('release-blocking items are open');
  });

  it('a missing or red required check, stale status facts and a missing rollback artifact each fail it', () => {
    const bundle = buildEvidence(input({
      checks: [{ name: 'Run Unit, Integration & UI Quality Gates', conclusion: 'failure' }],
      statusFacts: { fresh: false, detail: 'tool count drifted' },
      artifactExists: () => false,
    }));
    expect(bundle.problems).toEqual(expect.arrayContaining([
      `required check "Run Unit, Integration & UI Quality Gates" is failure on ${SHA}`,
      `required check "Typecheck and Lint (blocking)" is missing on ${SHA}`,
      'status facts are stale: tool count drifted',
      'rollback artifact missing: src/persistence/backup.ts',
    ]));
  });

  it('a live claim without an approved pilot fails it, and an approved pilot with evidence clears it', () => {
    const claim = { ...CONFIG, liveClaims: ['Replies reach customers on a live number'] };
    expect(buildEvidence(input({ config: claim })).problems).toContain('1 live claim(s) need an approved live pilot with evidence');
    const piloted = { ...claim, pilot: { approved: true, evidence: 'pilot-evidence.json', scope: 'One number, two weeks.' } };
    expect(buildEvidence(input({ config: piloted })).problems).toEqual([]);
  });

  it('refuses a candidate that is not an exact commit, and lists entries for closed items', () => {
    const bundle = buildEvidence(input({ sha: 'main', classification: { ...input().classification, 12: { bucket: 'deferred', reason: 'Closed since.' } } }));
    expect(bundle.problems[0]).toContain('not an exact 40-character commit');
    expect(bundle.staleClassifications).toEqual([12]);
  });

  it('the checked-in classification has a bucket and a reason for every entry', () => {
    const raw: unknown = JSON.parse(readFileSync('docs/release/blocker-classification.json', 'utf8'));
    const items: unknown = typeof raw === 'object' && raw !== null ? Reflect.get(raw, 'items') : undefined;
    expect(typeof items === 'object' && items !== null).toBe(true);
    for (const entry of Object.values(items ?? {})) expect(isClassificationEntry(entry)).toBe(true);
    const config: unknown = JSON.parse(readFileSync('docs/release/release-config.json', 'utf8'));
    expect(typeof config === 'object' && config !== null ? Reflect.get(config, 'liveClaims') : undefined).toEqual([]);
  });
});
