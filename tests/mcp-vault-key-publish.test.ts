import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveMcpSecretBox } from '../src/mcp/mcp-secret-box';

describe('the generated vault key file is published whole', () => {
  test('one complete private key file, no temp file left, and later opens reuse it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcp-vault-publish-'));
    try {
      const first = resolveMcpSecretBox({ env: {}, dataDir: dir });
      const second = resolveMcpSecretBox({ env: {}, dataDir: dir });
      expect(readdirSync(dir)).toEqual(['mcp-vault.key']);
      expect(readFileSync(join(dir, 'mcp-vault.key'), 'utf8')).toMatch(/^[0-9a-f]{64}$/);
      expect(statSync(join(dir, 'mcp-vault.key')).mode & 0o777).toBe(0o600);
      expect(second.key.equals(first.key)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
