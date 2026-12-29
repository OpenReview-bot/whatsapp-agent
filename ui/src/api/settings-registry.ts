import { BASE_URL, handleResponse, isRecordObj } from './http';
import { array, boolean, fields, number, oneOf, optional, optionalString, strings, string, type ContractOutput } from './response-contract-primitives';

/** #928: every declared runtime setting, resolved, as GET /api/settings/registry returns it. */
const label = fields({ ar: string, en: string });
const base = {
  key: string, group: string, label, help: optional(label),
  source: oneOf('default', 'install', 'business'), locked: boolean, rejected: array(oneOf('default', 'install', 'business')), writable: boolean,
};
const numberSetting = fields({ ...base, type: oneOf('number'), default: number, value: number, min: number, max: number, integer: boolean, unit: optionalString });
const booleanSetting = fields({ ...base, type: oneOf('boolean'), default: boolean, value: boolean });
const enumSetting = fields({ ...base, type: oneOf('enum'), default: string, value: string, options: strings });

export type RegistrySettingView = ContractOutput<typeof numberSetting> | ContractOutput<typeof booleanSetting> | ContractOutput<typeof enumSetting>;
const setting = (value: unknown): value is RegistrySettingView => numberSetting(value) || booleanSetting(value) || enumSetting(value);
const registry = fields({ settings: array(setting), install: (v: unknown): v is { unknownKeys: string[]; error?: string } => isRecordObj(v) && strings(v.unknownKeys) });

export const settingsRegistryApi = {
  async list() {
    const res = await fetch(`${BASE_URL}/settings/registry`, { cache: 'no-store' });
    return handleResponse(res, 'Failed to load settings', registry);
  },
  async write(key: string, value: number | boolean | string) {
    const res = await fetch(`${BASE_URL}/settings/registry/${encodeURIComponent(key)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ value }),
    });
    return handleResponse(res, 'Failed to save the setting', fields({ setting }));
  },
};
