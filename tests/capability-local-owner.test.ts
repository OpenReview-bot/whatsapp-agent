import { afterEach, expect, test } from 'bun:test';
import { closeTestRuntime } from './helpers/close-test-runtime';
import { createFableWhatsAppAgent } from '../src/index';

const source = JSON.stringify({ type: 'faq', locator: 'shipping', authority: 'official', content: 'الشحن خلال يومين' });
const post = { method: 'POST', headers: { 'content-type': 'application/json' }, body: source };

afterEach(() => { delete process.env.AGENT_LOCAL_OWNER; });

test('AGENT_LOCAL_OWNER=true lets a token-less local cockpit manage brand knowledge', async () => {
  process.env.AGENT_LOCAL_OWNER = 'true';
  const agent = await createFableWhatsAppAgent({ dataDir: ':memory:', autoConnect: false, capabilityToken: '', dashboardToken: '' });
  try {
    expect((await agent.app.request('/api/brands/default/sources', post)).status).toBe(201);
    const list = await agent.app.request('/api/brands/default/sources');
    expect(list.status).toBe(200);
  } finally { await closeTestRuntime(agent); }
}, 15000);

test('local owner mode does not override a configured capability token for other sites', async () => {
  process.env.AGENT_LOCAL_OWNER = 'true';
  const agent = await createFableWhatsAppAgent({ dataDir: ':memory:', autoConnect: false, capabilityToken: 'owner', dashboardToken: '' });
  try {
    const crossSite = await agent.app.request('/api/brands/default/sources', {
      ...post, headers: { ...post.headers, origin: 'https://evil.example' },
    });
    expect(crossSite.status).toBe(403);
  } finally { await closeTestRuntime(agent); }
}, 15000);

test('local owner mode is ignored when a dashboard token is configured', async () => {
  process.env.AGENT_LOCAL_OWNER = 'true';
  const agent = await createFableWhatsAppAgent({ dataDir: ':memory:', autoConnect: false, capabilityToken: '', dashboardToken: 'x'.repeat(32) });
  try {
    // Refused as before the opt-in existed (no signed-in owner, no capability token).
    expect([401, 503]).toContain((await agent.app.request('/api/brands/default/sources', post)).status);
  } finally { await closeTestRuntime(agent); }
}, 15000);

test('without the opt-in, token-less capability mutations stay disabled', async () => {
  const agent = await createFableWhatsAppAgent({ dataDir: ':memory:', autoConnect: false, capabilityToken: '', dashboardToken: '' });
  try {
    expect((await agent.app.request('/api/brands/default/sources', post)).status).toBe(503);
  } finally { await closeTestRuntime(agent); }
}, 15000);
