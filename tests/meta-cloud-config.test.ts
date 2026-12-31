import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { McpSecretBox } from '../src/mcp/mcp-secret-box';
import { resolveMetaCloudConfig } from '../src/transport/meta-cloud-config';
import { saveMetaCloudConnection, type MetaCloudRegistration } from '../src/transport/meta-cloud-connection-store';

// #901 part 3: placeholder Meta values only; no real Meta app exists for this project yet.
const TOKEN = ['placeholder', 'saved', 'token'].join('-');
const ENV = { META_CLOUD_APP_SECRET: 'placeholder-app-secret-value', META_CLOUD_VERIFY_TOKEN: 'placeholder-verify' };
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function saved(registration: MetaCloudRegistration = 'registered') {
  const dataDir = mkdtempSync(join(tmpdir(), 'meta-config-'));
  dirs.push(dataDir);
  const box: McpSecretBox = { key: randomBytes(32), keySource: 'ephemeral' };
  saveMetaCloudConnection(dataDir, box, {
    wabaId: '300000000000003', phoneNumberId: '400000000000004', coexistence: false, registration, connectedAt: 1,
  }, TOKEN);
  return { dataDir, box };
}

describe('Meta Cloud settings (#901)', () => {
  test('with no saved connection the settings are the environment, unchanged', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'meta-config-'));
    dirs.push(dataDir);
    const resolved = resolveMetaCloudConfig({ env: { ...ENV, META_CLOUD_PHONE_NUMBER_ID: '1' }, dataDir });
    expect(resolved.source).toBe('environment');
    expect(resolved.config.phoneNumberId).toBe('1');
    expect(resolved.config.accessToken).toBe('');
    expect(existsSync(join(dataDir, 'mcp-vault.key'))).toBe(false);
  });

  test('a registered saved number fills the token, IDs and graph version', () => {
    const { dataDir, box } = saved();
    const resolved = resolveMetaCloudConfig({ env: ENV, dataDir, secretBox: () => box });
    expect(resolved.source).toBe('embedded_signup');
    expect(resolved.config).toEqual({
      graphVersion: 'v21.0', phoneNumberId: '400000000000004', businessAccountId: '300000000000003',
      accessToken: TOKEN, appSecret: ENV.META_CLOUD_APP_SECRET, webhookVerifyToken: ENV.META_CLOUD_VERIFY_TOKEN,
    });
  });

  test('a token in the environment wins over the saved one', () => {
    const { dataDir, box } = saved();
    const resolved = resolveMetaCloudConfig({ env: { ...ENV, META_CLOUD_ACCESS_TOKEN: 'from-env' }, dataDir, secretBox: () => box });
    expect(resolved).toMatchObject({ source: 'environment', config: { accessToken: 'from-env' } });
  });

  test('a saved number that still needs its PIN, or a key that cannot open it, is not used', () => {
    const pending = saved('needs_pin');
    expect(resolveMetaCloudConfig({ env: ENV, dataDir: pending.dataDir, secretBox: () => pending.box }).source).toBe('environment');
    const other = saved();
    const wrongKey: McpSecretBox = { key: randomBytes(32), keySource: 'ephemeral' };
    const resolved = resolveMetaCloudConfig({ env: ENV, dataDir: other.dataDir, secretBox: () => wrongKey });
    expect(resolved).toMatchObject({ source: 'environment', config: { accessToken: '' } });
  });

  test('an ID in the environment for another number keeps the saved token out', () => {
    const { dataDir, box } = saved();
    for (const conflict of [{ META_CLOUD_PHONE_NUMBER_ID: '999' }, { META_CLOUD_BUSINESS_ACCOUNT_ID: '888' }]) {
      const resolved = resolveMetaCloudConfig({ env: { ...ENV, ...conflict }, dataDir, secretBox: () => box });
      expect(resolved).toMatchObject({ source: 'environment', config: { accessToken: '' } });
    }
    const matching = resolveMetaCloudConfig({ env: { ...ENV, META_CLOUD_PHONE_NUMBER_ID: '400000000000004' }, dataDir, secretBox: () => box });
    expect(matching.source).toBe('embedded_signup');
  });
});
