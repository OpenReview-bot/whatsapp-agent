import { afterEach, describe, expect, it } from 'bun:test';
import { Hono } from 'hono';
import { SetupProgressStore } from '../src/domain/setup-progress-store';
import { registerDashboardAuth } from '../src/server/dashboard-auth';
import { registerSetupRoutes, type SetupRoutesDeps, type WhatsAppProbeState } from '../src/server/setup-routes';

const OWNER_TOKEN = ['owner', 'token', 'fixture', '0123456789'].join('-');
const headers = { authorization: `Bearer ${OWNER_TOKEN}`, 'content-type': 'application/json' };
const stores: SetupProgressStore[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); });

function server(overrides: Partial<SetupRoutesDeps> = {}) {
  const progress = new SetupProgressStore({ dbPath: ':memory:' });
  stores.push(progress);
  let checks = 0;
  const app = new Hono();
  registerDashboardAuth(app, OWNER_TOKEN);
  registerSetupRoutes(app, {
    brandId: 'default', progress,
    personaSaved: () => true,
    whatsappState: async (): Promise<WhatsAppProbeState> => 'connected',
    freshInstall: () => true,
    ai: { configured: () => true, check: async () => { checks += 1; return true; } },
    model: () => ({ configured: 'gemini-1.5-pro', supported: ['gemini-4-argon'], fallback: 'gemini-4-argon' }),
    ...overrides,
  });
  return { app, checks: () => checks };
}
interface StateBody { steps: Array<{ id: string; status: string; reason: string }>; complete: boolean; showWizard: boolean; retiredModel?: unknown }
const isStateBody = (value: unknown): value is StateBody => typeof value === 'object' && value !== null && 'steps' in value && Array.isArray(value.steps);
async function state(app: Hono, query = ''): Promise<StateBody> {
  const body: unknown = await (await app.request(`/api/setup/state${query}`, { headers })).json();
  if (!isStateBody(body)) throw new Error('unexpected state body');
  return body;
}
const statusOf = (body: StateBody, id: string) => body.steps.find((step) => step.id === id)?.status;

describe('setup routes (#927)', () => {
  it('keeps the checklist to the owner', async () => {
    const { app } = server();
    expect((await app.request('/api/setup/state')).status).toBeGreaterThanOrEqual(401);
  });

  it('calls the AI provider only when asked, reuses a fresh answer, and never calls an unconfigured provider', async () => {
    const { app, checks } = server();
    expect(statusOf(await state(app), 'ai_provider')).toBe('attention');
    expect(checks()).toBe(0);
    const checked = await state(app, '?checkAi=1');
    expect(statusOf(checked, 'ai_provider')).toBe('done');
    expect(checked).toMatchObject({ complete: true, showWizard: false, retiredModel: { from: 'gemini-1.5-pro', to: 'gemini-4-argon' } });
    await state(app, '?checkAi=1');
    expect(checks()).toBe(1);

    let called = false;
    const unconfigured = server({ ai: { configured: () => false, check: async () => { called = true; return true; } } });
    expect(statusOf(await state(unconfigured.app, '?checkAi=1'), 'ai_provider')).toBe('todo');
    expect(called).toBe(false);
  });

  it('reads a provider that throws or takes too long, and a transport probe that fails, as not done', async () => {
    const { app } = server({
      ai: { configured: () => true, check: () => new Promise<boolean>(() => undefined) },
      aiTimeoutMs: 20,
      whatsappState: async () => { throw new Error('socket closed'); },
    });
    const body = await state(app, '?checkAi=1');
    expect(body.steps.find((step) => step.id === 'ai_provider')).toMatchObject({ status: 'attention', reason: 'no_answer' });
    expect(body.steps.find((step) => step.id === 'whatsapp')).toMatchObject({ status: 'attention', reason: 'not_checked' });
  });

  it('skips, resumes and closes the wizard', async () => {
    const { app } = server({ whatsappState: async () => 'disconnected' });
    expect((await state(app)).showWizard).toBe(true);
    expect((await app.request('/api/setup/steps/whatsapp/skip', { method: 'POST', headers })).status).toBe(200);
    expect(statusOf(await state(app), 'whatsapp')).toBe('skipped');
    await app.request('/api/setup/steps/whatsapp/resume', { method: 'POST', headers });
    expect(statusOf(await state(app), 'whatsapp')).toBe('todo');
    expect((await app.request('/api/setup/steps/payments/skip', { method: 'POST', headers })).status).toBe(404);
    expect((await app.request('/api/setup/dismiss', { method: 'POST', headers, body: JSON.stringify({ dismissed: true }) })).status).toBe(200);
    expect((await state(app)).showWizard).toBe(false);
    expect((await app.request('/api/setup/dismiss', { method: 'POST', headers, body: JSON.stringify({ dismissed: 'yes' }) })).status).toBe(400);
  });
});
