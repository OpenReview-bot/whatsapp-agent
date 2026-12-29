import { afterEach, describe, expect, it } from 'bun:test';
import { Hono } from 'hono';
import { MemoryStore } from '../src/domain/memory-store';
import { SETTINGS_REGISTRY } from '../src/domain/settings-registry-catalog';
import { parseInstallLayer } from '../src/domain/settings-install-layer';
import { registerOwnerSettingsRegistry } from '../src/server/settings-registry-wiring';
import { settingsRegistryApi } from '../ui/src/api/settings-registry';

const originalFetch = globalThis.fetch;
const stores: MemoryStore[] = [];
afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const store of stores.splice(0)) store.close();
});
const requestUrl = (input: RequestInfo | URL): string => (typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);

describe('cockpit settings registry client (#928)', () => {
  it('reads every setting and writes one through the real routes, and gets the lock refusal as an error', async () => {
    const memoryStore = new MemoryStore({ dbPath: ':memory:' });
    stores.push(memoryStore);
    const app = new Hono();
    registerOwnerSettingsRegistry(app, {
      slaStore: () => memoryStore.getConversationSlaStore(),
      install: parseInstallLayer({ 'sla.maxEscalations': { value: 2, locked: true } }, SETTINGS_REGISTRY),
    });
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => app.request(requestUrl(input), init);

    const { settings } = await settingsRegistryApi.list();
    expect(settings).toHaveLength(SETTINGS_REGISTRY.definitions.length);
    expect(settings.find((item) => item.key === 'sla.maxEscalations')).toMatchObject({ value: 2, locked: true, source: 'install' });
    expect((await settingsRegistryApi.write('sla.pickupTargetMinutes', 25)).setting).toMatchObject({ value: 25, source: 'business' });
    const refused = await settingsRegistryApi.write('sla.maxEscalations', 5).then(() => 'saved', (error: unknown) => (error instanceof Error ? 'refused' : 'unknown'));
    expect(refused).toBe('refused');
  });
});
