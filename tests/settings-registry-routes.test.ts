import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { DEFAULT_SLA_SETTINGS } from '../src/domain/conversation-sla';
import { MemoryStore } from '../src/domain/memory-store';
import { SETTINGS_REGISTRY } from '../src/domain/settings-registry-catalog';
import { SETTINGS_INSTALL_FILE_ENV, loadInstallLayer, parseInstallLayer } from '../src/domain/settings-install-layer';
import { isRecord } from '../src/mcp/records';
import type { RecordAuditInput } from '../src/observability/settings-audit';
import { registerConversationSlaRoutes } from '../src/server/conversation-sla-routes';
import { registerOwnerSettingsRegistry } from '../src/server/settings-registry-wiring';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const memoryStores: MemoryStore[] = [];
afterEach(() => { for (const store of memoryStores.splice(0)) store.close(); });

function settingsApp(installRaw: unknown = {}) {
  const memoryStore = new MemoryStore({ dbPath: ':memory:' });
  memoryStores.push(memoryStore);
  const store = memoryStore.getConversationSlaStore();
  const audits: RecordAuditInput[] = [];
  const app = new Hono();
  const install = parseInstallLayer(installRaw, SETTINGS_REGISTRY);
  const installLayer = registerOwnerSettingsRegistry(app, { slaStore: () => store, settingsAudit: { record: (input) => { audits.push(input); return null; } }, install });
  registerConversationSlaRoutes(app, { memoryStore, installLayer });
  return { app, store, audits };
}
const put = (app: Hono, path: string, body: unknown) =>
  app.request(path, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
async function json(res: Response): Promise<Record<string, unknown>> {
  const body: unknown = await res.json();
  if (!isRecord(body)) throw new Error('expected a JSON object');
  return body;
}
const settingOf = (body: Record<string, unknown>, key: string) =>
  (Array.isArray(body.settings) ? body.settings : []).find((entry) => isRecord(entry) && entry.key === key);

describe('settings registry routes (#928)', () => {
  it('lists every declared setting with its value, source, lock and metadata for a generic screen', async () => {
    const { app } = settingsApp({ 'sla.maxEscalations': { value: 2, locked: true }, 'sla.unknownThing': { value: 1 } });
    const body = await json(await app.request('/api/settings/registry'));
    expect(settingOf(body, 'sla.pickupTargetMinutes')).toMatchObject({ group: 'sla', type: 'number', unit: 'minutes', min: 0, value: 15, writable: true, label: { en: 'Pickup target' } });
    expect(settingOf(body, 'sla.maxEscalations')).toMatchObject({ value: 2, source: 'install', locked: true });
    expect(body.install).toEqual({ unknownKeys: ['sla.unknownThing'] });
  });

  it('writes an owner value into the group store, with bounds, locks and an audit entry', async () => {
    const { app, store, audits } = settingsApp({ 'sla.maxEscalations': { value: 2, locked: true } });
    const saved = await put(app, '/api/settings/registry/sla.pickupTargetMinutes', { value: 25 });
    expect(saved.status).toBe(200);
    expect((await json(saved)).setting).toMatchObject({ value: 25, source: 'business' });
    expect(store.getSettings().pickupTargetMinutes).toBe(25);
    expect(audits).toMatchObject([{ resourceId: 'registry:sla.pickupTargetMinutes', before: { 'sla.pickupTargetMinutes': 15 }, after: { 'sla.pickupTargetMinutes': 25 } }]);

    expect((await put(app, '/api/settings/registry/sla.pickupTargetMinutes', { value: -1 })).status).toBe(400);
    expect((await put(app, '/api/settings/registry/sla.maxEscalations', { value: 5 })).status).toBe(409);
    expect((await put(app, '/api/settings/registry/sla.nothing', { value: 5 })).status).toBe(404);
    expect((await put(app, '/api/settings/registry/sla.pickupTargetMinutes', { nope: 1 })).status).toBe(400);
    expect(store.getSettings().maxEscalations).toBe(DEFAULT_SLA_SETTINGS.maxEscalations);
  });

  it('holds the install lock on the SLA route as well', async () => {
    const { app, store } = settingsApp({ 'sla.maxEscalations': { value: 2, locked: true } });
    expect((await put(app, '/api/sla/settings', { maxEscalations: 7 })).status).toBe(409);
    expect((await put(app, '/api/sla/settings', { pickupTargetMinutes: 20 })).status).toBe(200);
    expect(store.getSettings()).toMatchObject({ maxEscalations: DEFAULT_SLA_SETTINGS.maxEscalations, pickupTargetMinutes: 20 });
  });

  it('reads the install file the env names, and reports a broken one without using it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'install-layer-'));
    dirs.push(dir);
    const file = join(dir, 'install.json');
    writeFileSync(file, JSON.stringify({ 'sla.enabled': { value: true, locked: true } }));
    expect(loadInstallLayer(SETTINGS_REGISTRY, { [SETTINGS_INSTALL_FILE_ENV]: file }).values).toEqual({ 'sla.enabled': { value: true, locked: true } });
    writeFileSync(file, '{ not json');
    expect(loadInstallLayer(SETTINGS_REGISTRY, { [SETTINGS_INSTALL_FILE_ENV]: file })).toMatchObject({ values: {}, error: expect.stringContaining('JSON') });
    expect(loadInstallLayer(SETTINGS_REGISTRY, {})).toEqual({ values: {}, unknownKeys: [] });
    expect(parseInstallLayer({ 'sla.enabled': true }, SETTINGS_REGISTRY).error).toContain('object with a value');
  });
});
