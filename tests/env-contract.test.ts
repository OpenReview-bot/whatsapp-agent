import { describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkEnvContract,
  formatEnvContractReport,
  isNamedInDocs,
  parsePublishedNames,
  readCodeCorpus,
  readDocsCorpus,
} from '../scripts/env-contract';

/**
 * #908: `.env.example` is the operator-facing surface. Every variable it publishes that the code
 * reads must be named somewhere in docs/ or README.md, and the names that are not yet documented are
 * recorded in a baseline that may only shrink. A template entry no code reads is advice, not a gap.
 */

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

function makeFixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'env-contract-'));
  for (const [path, content] of Object.entries(files)) {
    const full = join(root, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return root;
}

describe('published name parsing (#908)', () => {
  it('reads active and commented assignments, and ignores prose and comments without one', () => {
    const template = [
      '# Transport mode: baileys or meta-cloud',
      'WHATSAPP_TRANSPORT=baileys',
      '',
      '# Optional egress proxy.',
      '# WA_EGRESS_PROXY_URL=socks5h://user:pass@proxy.example.com:9050',
      '  # INDENTED_OPTION=1',
      '# A sentence that mentions PORT and HOST without assigning them.',
      'PORT=3000',
      'WHATSAPP_TRANSPORT=meta-cloud',
    ].join('\n');

    expect(parsePublishedNames(template)).toEqual([
      'WHATSAPP_TRANSPORT',
      'WA_EGRESS_PROXY_URL',
      'INDENTED_OPTION',
      'PORT',
    ]);
  });

  it('keeps lowercase and mixed-case prose out of the published set', () => {
    expect(parsePublishedNames('lower_case=1\nMixed_Case=1\nUPPER_CASE=1')).toEqual(['UPPER_CASE']);
  });
});

describe('documentation matching (#908)', () => {
  it('matches a whole word only', () => {
    const docs = 'Set `WA_ACCOUNT_ID` per process and WA_ACCOUNT_REGISTRY_DIR for the registry.';
    expect(isNamedInDocs('WA_ACCOUNT_ID', docs)).toBe(true);
    expect(isNamedInDocs('WA_ACCOUNT_REGISTRY_DIR', docs)).toBe(true);
    expect(isNamedInDocs('WA_ACCOUNT', docs)).toBe(false);
  });

  it('does not let a longer identifier satisfy a shorter name', () => {
    const docs = 'The WA_ACCOUNT_ID_OVERRIDE_FOR_TESTS variable is internal.';
    expect(isNamedInDocs('WA_ACCOUNT_ID', docs)).toBe(false);
    expect(isNamedInDocs('WA_ACCOUNT_ID_OVERRIDE_FOR_TESTS', docs)).toBe(true);
  });

  it('reads README.md and every markdown file under docs/, and only those', () => {
    const root = makeFixture({
      'README.md': '# Fixture\n\nREDIS_URL is optional.\n',
      'docs/deep/notes.md': 'MEDIA_S3_BUCKET names the bucket.\n',
      'docs/ignored.txt': 'WA_STORE_CREDENTIAL_KEY\n',
    });
    try {
      const corpus = readDocsCorpus(root);
      expect(isNamedInDocs('REDIS_URL', corpus)).toBe(true);
      expect(isNamedInDocs('MEDIA_S3_BUCKET', corpus)).toBe(true);
      expect(isNamedInDocs('WA_STORE_CREDENTIAL_KEY', corpus)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('reads the runtime and cockpit sources as the code corpus', () => {
    const root = makeFixture({
      'src/config.ts': "const port = process.env.PORT;\n",
      'ui/src/env.ts': 'const pages = import.meta.env.VITE_MARKETING_PAGES;\n',
      'scripts/tool.ts': 'const ignored = process.env.SCRIPT_ONLY_OPTION;\n',
    });
    try {
      const corpus = readCodeCorpus(root);
      expect(isNamedInDocs('PORT', corpus)).toBe(true);
      expect(isNamedInDocs('VITE_MARKETING_PAGES', corpus)).toBe(true);
      expect(isNamedInDocs('SCRIPT_ONLY_OPTION', corpus)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('contract report (#908)', () => {
  const template = 'A_PUBLISHED=1\n# B_PUBLISHED=2\nC_UNDOCUMENTED=3\nD_UNREAD=4\n';
  const code = 'export const a = process.env.A_PUBLISHED ?? process.env.B_PUBLISHED ?? process.env.C_UNDOCUMENTED;\n';

  it('reports a new gap when a published variable the code reads is named nowhere', () => {
    const root = makeFixture({
      '.env.example': template,
      'src/consumer.ts': code,
      'docs/page.md': 'A_PUBLISHED and B_PUBLISHED are described here.',
      'docs/architecture/env-contract-baseline.json': JSON.stringify({ undocumented: [] }),
    });
    try {
      const report = checkEnvContract(root);
      expect(report.consumed).toEqual(['A_PUBLISHED', 'B_PUBLISHED', 'C_UNDOCUMENTED']);
      expect(report.unconsumed).toEqual(['D_UNREAD']);
      expect(report.undocumented).toEqual(['C_UNDOCUMENTED']);
      expect(report.newGaps).toEqual(['C_UNDOCUMENTED']);
      expect(report.closedGaps).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('never fails on a published entry no code reads', () => {
    const root = makeFixture({
      '.env.example': 'D_UNREAD=4\n',
      'src/consumer.ts': 'export const nothing = 1;\n',
      'docs/architecture/env-contract-baseline.json': JSON.stringify({ undocumented: [] }),
    });
    try {
      const report = checkEnvContract(root);
      expect(report.consumed).toEqual([]);
      expect(report.newGaps).toEqual([]);
      expect(report.staleBaseline).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('accepts a recorded baseline and reports no new gap', () => {
    const root = makeFixture({
      '.env.example': template,
      'src/consumer.ts': code,
      'docs/page.md': 'A_PUBLISHED and B_PUBLISHED are described here.',
      'docs/architecture/env-contract-baseline.json': JSON.stringify({ undocumented: ['C_UNDOCUMENTED'] }),
    });
    try {
      const report = checkEnvContract(root);
      expect(report.newGaps).toEqual([]);
      expect(report.closedGaps).toEqual([]);
      expect(formatEnvContractReport(report)).toContain('1 recorded gap');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('flags a baselined variable that is now documented, so the baseline only shrinks', () => {
    const root = makeFixture({
      '.env.example': template,
      'src/consumer.ts': code,
      'docs/page.md': 'A_PUBLISHED, B_PUBLISHED and C_UNDOCUMENTED are described here.',
      'docs/architecture/env-contract-baseline.json': JSON.stringify({ undocumented: ['C_UNDOCUMENTED'] }),
    });
    try {
      const report = checkEnvContract(root);
      expect(report.closedGaps).toEqual(['C_UNDOCUMENTED']);
      expect(report.newGaps).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('flags a baselined variable the template no longer publishes', () => {
    const root = makeFixture({
      '.env.example': 'A_PUBLISHED=1\n',
      'src/consumer.ts': 'export const a = process.env.A_PUBLISHED;\n',
      'docs/page.md': 'A_PUBLISHED is described here.',
      'docs/architecture/env-contract-baseline.json': JSON.stringify({ undocumented: ['REMOVED_OPTION'] }),
    });
    try {
      expect(checkEnvContract(root).staleBaseline).toEqual(['REMOVED_OPTION']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects lowercase-prefixed or suffixed identifiers as whole-word matches', () => {
    expect(isNamedInDocs('WA_ACCOUNT_ID', 'prefixWA_ACCOUNT_ID')).toBe(false);
    expect(isNamedInDocs('WA_ACCOUNT_ID', 'WA_ACCOUNT_IDsuffix')).toBe(false);
    expect(isNamedInDocs('WA_ACCOUNT_ID', 'Set WA_ACCOUNT_ID=main.')).toBe(true);
  });

  it('refuses --update-baseline when new undocumented gaps exist', () => {
    const root = makeFixture({
      '.env.example': 'NEW_KNOB=1\n',
      'src/consumer.ts': 'export const k = process.env.NEW_KNOB;\n',
      'docs/architecture/env-contract-baseline.json': JSON.stringify({ undocumented: [] }),
    });
    try {
      const scriptPath = join(REPO_ROOT, 'scripts/env-contract.ts');
      const run = Bun.spawnSync(['bun', scriptPath, '--update-baseline'], { cwd: root });
      expect(run.exitCode).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('strict mode with no baseline (#918)', () => {
  it('fails on a published, code-read name that no document mentions when the baseline file is absent', () => {
    const root = makeFixture({
      '.env.example': 'A_PUBLISHED=1\nC_UNDOCUMENTED=3\n',
      'src/consumer.ts': 'export const a = process.env.A_PUBLISHED ?? process.env.C_UNDOCUMENTED;\n',
      'docs/page.md': 'A_PUBLISHED is described here.',
    });
    try {
      const report = checkEnvContract(root);
      expect(report.recorded).toEqual([]);
      expect(report.newGaps).toEqual(['C_UNDOCUMENTED']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('the repository passes with no baseline file at all', () => {
    const report = checkEnvContract(REPO_ROOT);
    expect(report.recorded).toEqual([]);
    expect(report.newGaps).toEqual([]);
  });
});

describe('repository gate (#908)', () => {
  it('every published variable the code reads is documented or recorded in the baseline', () => {
    const report = checkEnvContract(REPO_ROOT);
    expect(report.consumed.length).toBeGreaterThan(0);
    expect(report.newGaps).toEqual([]);
  });

  it('the baseline holds only names that are still undocumented, so it cannot go stale', () => {
    const report = checkEnvContract(REPO_ROOT);
    expect(report.closedGaps).toEqual([]);
    expect(report.staleBaseline).toEqual([]);
  });
});
