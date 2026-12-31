import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { dashboardSecureHeaders } from '../src/server/dashboard-secure-headers';

// #901: placeholder Meta values only.
const READY = {
  META_EMBEDDED_SIGNUP_ENABLED: '1', META_APP_ID: '100000000000001', META_EMBEDDED_SIGNUP_CONFIG_ID: '200000000000002',
  META_CLOUD_APP_SECRET: 'placeholder-app-secret-value',
};

async function csp(env: Record<string, string>) {
  const app = new Hono();
  app.use('*', dashboardSecureHeaders(env));
  app.get('/', (c) => c.text('ok'));
  return (await app.request('/')).headers.get('content-security-policy') ?? '';
}

describe('dashboard CSP and the Embedded Signup popup (#901)', () => {
  test('off: scripts from self only and no frames', async () => {
    const policy = await csp({});
    expect(policy).toContain("script-src 'self';");
    expect(policy).toContain("frame-src 'none'");
    expect(policy).not.toContain('facebook');
  });

  test('ready: Meta SDK and frames allowed, framing of the dashboard still denied', async () => {
    const policy = await csp(READY);
    expect(policy).toContain("script-src 'self' https://connect.facebook.net");
    expect(policy).toContain('frame-src https://www.facebook.com');
    expect(policy).toContain("frame-ancestors 'none'");
  });
});
