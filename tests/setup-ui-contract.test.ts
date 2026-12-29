import { afterEach, describe, expect, it } from 'bun:test';
import { Hono } from 'hono';
import { SetupProgressStore } from '../src/domain/setup-progress-store';
import { registerDashboardAuth } from '../src/server/dashboard-auth';
import { registerSetupRoutes } from '../src/server/setup-routes';
import { setupApi } from '../ui/src/api/setup';

const OWNER_TOKEN = ['owner', 'token', 'fixture', '0123456789'].join('-');
const originalFetch = globalThis.fetch;
const stores: SetupProgressStore[] = [];
afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const store of stores.splice(0)) store.close();
});
const requestUrl = (input: RequestInfo | URL): string => (typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);

describe('cockpit setup client (#927)', () => {
  it('reads the checklist, checks the provider on request, skips, resumes and closes through the real routes', async () => {
    const progress = new SetupProgressStore({ dbPath: ':memory:' });
    stores.push(progress);
    let aiChecks = 0;
    const app = new Hono();
    registerDashboardAuth(app, OWNER_TOKEN);
    registerSetupRoutes(app, {
      brandId: 'default', progress, personaSaved: () => false, whatsappState: async () => 'disconnected', freshInstall: () => true,
      ai: { configured: () => true, check: async () => { aiChecks += 1; return true; } },
      model: () => ({ configured: 'old-model', supported: ['new-model'], fallback: 'new-model' }),
    });
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const headers = new Headers(init?.headers);
      headers.set('authorization', `Bearer ${OWNER_TOKEN}`);
      return app.request(requestUrl(input), { ...init, headers });
    };

    const first = await setupApi.state();
    expect(first).toMatchObject({ showWizard: true, complete: false, retiredModel: { from: 'old-model', to: 'new-model' } });
    expect(aiChecks).toBe(0);
    const checked = await setupApi.state({ checkAi: true });
    expect(checked.steps.map((step) => [step.id, step.status])).toEqual([['business_profile', 'todo'], ['whatsapp', 'todo'], ['ai_provider', 'done']]);
    expect(await setupApi.setSkipped('whatsapp', true)).toBe(true);
    expect((await setupApi.state()).steps.find((step) => step.id === 'whatsapp')?.status).toBe('skipped');
    expect(await setupApi.setSkipped('whatsapp', false)).toBe(false);
    expect(await setupApi.setDismissed(true)).toBe(true);
    expect((await setupApi.state()).showWizard).toBe(false);
  });
});
