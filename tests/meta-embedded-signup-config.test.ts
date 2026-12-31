import { describe, expect, test } from 'bun:test';
import { publicEmbeddedSignupStatus, resolveEmbeddedSignupConfig } from '../src/transport/meta-embedded-signup-config';

// #901: placeholder Meta values only; no real Meta app exists for this project yet.
const APP_ID = '100000000000001';
const CONFIG_ID = '200000000000002';
const APP_SECRET = ['placeholder', 'app', 'secret', 'value'].join('-');

describe('Embedded Signup settings', () => {
  test('stays off unless the flag is on, even with every value present', () => {
    expect(resolveEmbeddedSignupConfig({ META_APP_ID: APP_ID, META_EMBEDDED_SIGNUP_CONFIG_ID: CONFIG_ID, META_CLOUD_APP_SECRET: APP_SECRET })).toEqual({ state: 'off' });
  });

  test('names each missing or malformed setting without echoing values', () => {
    const status = resolveEmbeddedSignupConfig({ META_EMBEDDED_SIGNUP_ENABLED: '1', META_APP_ID: 'not-a-number', META_CLOUD_GRAPH_VERSION: 'latest' });
    expect(status).toEqual({ state: 'incomplete', missing: ['META_APP_ID', 'META_EMBEDDED_SIGNUP_CONFIG_ID', 'META_CLOUD_APP_SECRET', 'META_CLOUD_GRAPH_VERSION'] });
  });

  test('is ready with all three values, and the public status never carries the secret', () => {
    const status = resolveEmbeddedSignupConfig({ META_EMBEDDED_SIGNUP_ENABLED: 'true', META_APP_ID: APP_ID, META_EMBEDDED_SIGNUP_CONFIG_ID: CONFIG_ID, META_CLOUD_APP_SECRET: APP_SECRET });
    expect(status.state).toBe('ready');
    const shown = publicEmbeddedSignupStatus(status);
    expect(shown).toEqual({ state: 'ready', appId: APP_ID, configId: CONFIG_ID, graphVersion: 'v21.0' });
    expect(JSON.stringify(shown)).not.toContain(APP_SECRET);
  });
});
