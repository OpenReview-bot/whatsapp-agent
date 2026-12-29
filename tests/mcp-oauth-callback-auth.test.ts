import { Hono } from 'hono';
import { describe, expect, test } from 'bun:test';
import { registerDashboardAuth } from '../src/server/dashboard-auth';

const OWNER_TOKEN = ['owner', 'token', 'oauth', '0123456789'].join('-');

function appWithRoutes(): Hono {
  const app = new Hono();
  registerDashboardAuth(app, OWNER_TOKEN);
  app.get('/api/mcp/external/oauth/callback', (c) => c.text('callback reached'));
  app.post('/api/mcp/external/oauth/callback', (c) => c.text('post reached'));
  app.get('/api/mcp/external/oauth/callback-extra', (c) => c.text('extra reached'));
  app.get('/api/mcp/external/servers', (c) => c.text('servers reached'));
  return app;
}

describe('the OAuth provider redirect reaches the MCP callback', () => {
  test('the exact GET callback needs no owner session', async () => {
    const res = await appWithRoutes().request('http://127.0.0.1/api/mcp/external/oauth/callback?state=s&code=c');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('callback reached');
  });

  test('other methods, look-alike paths and the rest of the MCP routes stay owner-only', async () => {
    const app = appWithRoutes();
    expect((await app.request('http://127.0.0.1/api/mcp/external/oauth/callback', { method: 'POST' })).status).toBe(401);
    expect((await app.request('http://127.0.0.1/api/mcp/external/oauth/callback-extra')).status).toBe(401);
    expect((await app.request('http://127.0.0.1/api/mcp/external/servers')).status).toBe(401);
  });
});
