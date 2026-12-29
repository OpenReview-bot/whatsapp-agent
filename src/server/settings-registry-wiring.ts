import type { Hono } from 'hono';
import type { ConversationSlaSettings } from '../domain/conversation-sla';
import { SETTINGS_REGISTRY } from '../domain/settings-registry-catalog';
import { loadInstallLayer, type InstallLayer } from '../domain/settings-install-layer';
import type { SettingValue } from '../domain/settings-registry';
import type { AuditRecorder } from '../observability/settings-audit';
import { registerSettingsRegistryRoutes, type SettingsGroupAdapter } from './settings-registry-routes';

interface SlaSettingsStore {
  getSettings(): ConversationSlaSettings;
  saveSettings(patch: Partial<ConversationSlaSettings>): ConversationSlaSettings;
}

const SLA_PREFIX = 'sla.';

/** The SLA group's values stay in the SLA store; the registry reads and writes them there. */
export function slaSettingsAdapter(store: () => SlaSettingsStore): SettingsGroupAdapter {
  return {
    read: () => {
      const settings: Record<string, unknown> = { ...store().getSettings() };
      return Object.fromEntries(SETTINGS_REGISTRY.group('sla').map((definition) => [definition.key, settings[definition.key.slice(SLA_PREFIX.length)]]));
    },
    write: (key: string, value: SettingValue) => {
      store().saveSettings({ [key.slice(SLA_PREFIX.length)]: value });
    },
  };
}

/**
 * #928: registers the owner settings registry and returns the install layer, read once at start, for
 * routes that write a group directly and must honour its locks.
 */
export function registerOwnerSettingsRegistry(app: Hono, deps: {
  slaStore?: () => SlaSettingsStore;
  settingsAudit?: AuditRecorder;
  install?: InstallLayer;
}): () => InstallLayer {
  const install = deps.install ?? loadInstallLayer(SETTINGS_REGISTRY);
  registerSettingsRegistryRoutes(app, {
    registry: SETTINGS_REGISTRY,
    install: () => install,
    groups: deps.slaStore ? { sla: slaSettingsAdapter(deps.slaStore) } : {},
    settingsAudit: deps.settingsAudit,
  });
  return () => install;
}
