import type { Hono } from 'hono';
import type { InstallLayer } from '../domain/settings-install-layer';
import {
  checkBusinessWrite,
  resolveSetting,
  type LayerValue,
  type SettingDefinition,
  type SettingsRegistry,
  type SettingValue,
} from '../domain/settings-registry';
import { isRecord } from '../mcp/records';
import { emitAuditSafely, type AuditRecorder } from '../observability/settings-audit';

/**
 * #928: the owner's view of every declared setting, resolved through its layers, and one write path
 * that respects the bounds and the install's locks. A group keeps its values where it always has; an
 * adapter reads and writes them, so adopting the registry moves no data.
 */
export interface SettingsGroupAdapter {
  /** The owner's current values for the group, keyed by full setting key. */
  read(): Readonly<Record<string, unknown>>;
  write(key: string, value: SettingValue): void;
}

export interface SettingsRegistryRouteDeps {
  registry: SettingsRegistry;
  install: () => InstallLayer;
  groups: Readonly<Record<string, SettingsGroupAdapter>>;
  settingsAudit?: AuditRecorder;
}

const businessLayer = (deps: SettingsRegistryRouteDeps): Record<string, LayerValue> => {
  const values: Record<string, LayerValue> = {};
  for (const adapter of Object.values(deps.groups)) {
    for (const [key, value] of Object.entries(adapter.read())) values[key] = { value };
  }
  return values;
};

function view(definition: SettingDefinition, deps: SettingsRegistryRouteDeps, business: Record<string, LayerValue>) {
  const resolved = resolveSetting(definition, { install: deps.install().values, business });
  return { ...definition, value: resolved.value, source: resolved.source, locked: resolved.locked, rejected: resolved.rejected, writable: definition.group in deps.groups };
}

/** The keys a patch names that the install has locked, for routes that write a group directly. */
export function lockedKeys(registry: SettingsRegistry, install: InstallLayer, keys: readonly string[]): string[] {
  return keys.filter((key) => {
    const definition = registry.get(key);
    return definition !== undefined && resolveSetting(definition, { install: install.values }).locked;
  });
}

export function registerSettingsRegistryRoutes(app: Hono, deps: SettingsRegistryRouteDeps): void {
  app.get('/api/settings/registry', (c) => {
    const business = businessLayer(deps);
    const install = deps.install();
    return c.json({
      settings: deps.registry.definitions.map((definition) => view(definition, deps, business)),
      install: { unknownKeys: install.unknownKeys, ...(install.error ? { error: install.error } : {}) },
    });
  });

  app.put('/api/settings/registry/:key', async (c) => {
    const key = c.req.param('key');
    const body: unknown = await c.req.json().catch(() => null);
    if (!isRecord(body) || !('value' in body)) return c.json({ error: 'Body must be { "value": ... }' }, 400);
    const check = checkBusinessWrite(deps.registry, { install: deps.install().values }, key, body.value);
    if (!check.ok) return c.json({ error: check.error }, check.reason === 'unknown' ? 404 : check.reason === 'locked' ? 409 : 400);
    const definition = deps.registry.get(key);
    const adapter = definition ? deps.groups[definition.group] : undefined;
    if (!definition || !adapter) return c.json({ error: `${key} is read-only here` }, 409);
    const before = adapter.read()[key];
    adapter.write(key, check.value);
    emitAuditSafely(deps.settingsAudit, {
      actor: 'owner', resourceType: 'settings', resourceId: `registry:${key}`, action: 'update',
      before: { [key]: before }, after: { [key]: check.value }, summary: `Setting ${key}`,
    });
    return c.json({ setting: view(definition, deps, businessLayer(deps)) });
  });
}
