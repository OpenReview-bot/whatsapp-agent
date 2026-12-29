import { readFileSync } from 'node:fs';
import { isRecord } from '../mcp/records';
import { describeError, logEvent } from '../observability/safe-log';
import type { LayerValue, SettingsRegistry } from './settings-registry';

/**
 * #928: the install layer is a JSON file whoever runs the deployment points to with
 * WA_SETTINGS_INSTALL_FILE, kept outside the account's data directory so a backup or restore never
 * carries it. Each entry is `"group.name": { "value": ..., "locked": true }`; a locked value is one
 * the business owner cannot change. Unknown keys are reported and left out; a value that breaks its
 * bounds is kept here and skipped when the setting resolves, so the report shows it.
 */
export const SETTINGS_INSTALL_FILE_ENV = 'WA_SETTINGS_INSTALL_FILE';
const MAX_INSTALL_BYTES = 64 * 1024;

export interface InstallLayer {
  readonly values: Readonly<Record<string, LayerValue>>;
  /** Keys in the file that no declared setting has. */
  readonly unknownKeys: readonly string[];
  /** Why the file could not be used, when it could not. */
  readonly error?: string;
}

const EMPTY: InstallLayer = { values: {}, unknownKeys: [] };

/** Reads the layer from parsed JSON. */
export function parseInstallLayer(raw: unknown, registry: SettingsRegistry): InstallLayer {
  if (!isRecord(raw)) return { ...EMPTY, error: 'the install settings file must hold a JSON object' };
  const values: Record<string, LayerValue> = {};
  const unknownKeys: string[] = [];
  for (const [key, entry] of Object.entries(raw)) {
    if (!registry.get(key)) {
      unknownKeys.push(key);
      continue;
    }
    if (!isRecord(entry) || !('value' in entry)) return { ...EMPTY, error: `${key} must be an object with a value` };
    values[key] = { value: entry.value, ...(entry.locked === true ? { locked: true } : {}) };
  }
  return { values, unknownKeys };
}

/** Reads the layer from the file the env names; no env means no install layer. */
export function loadInstallLayer(registry: SettingsRegistry, env: NodeJS.ProcessEnv = process.env): InstallLayer {
  const path = env[SETTINGS_INSTALL_FILE_ENV]?.trim();
  if (!path) return EMPTY;
  try {
    const text = readFileSync(path, 'utf8');
    if (Buffer.byteLength(text) > MAX_INSTALL_BYTES) return { ...EMPTY, error: 'the install settings file is larger than 64 KB' };
    const layer = parseInstallLayer(JSON.parse(text), registry);
    if (layer.error || layer.unknownKeys.length) {
      logEvent('warn', 'settings_install_layer_issue', { error: layer.error, unknownKeys: layer.unknownKeys.length });
    }
    return layer;
  } catch (error) {
    logEvent('warn', 'settings_install_layer_unreadable', { error: describeError(error) });
    return { ...EMPTY, error: 'the install settings file could not be read as JSON' };
  }
}
