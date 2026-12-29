/**
 * #928: runtime owner settings declared once, with their type, default, bounds, group and label, so a
 * reader resolves a value through one function and the cockpit can draw a settings group from this
 * metadata alone. A value resolves through layers: the declared default, then the install (set by
 * whoever runs the deployment, which may lock a value), then the business owner. A locked install
 * value cannot be changed by the owner. Guardrails (send limits, fail-closed policies, the actor
 * gate) stay code constants and can never be declared here. Inspired by matheusmongarde/zapflow (MIT).
 */
export type SettingLayer = 'default' | 'install' | 'business';
export type SettingValue = number | boolean | string;

interface BaseDefinition {
  readonly key: string;
  readonly group: string;
  readonly label: { readonly ar: string; readonly en: string };
  readonly help?: { readonly ar: string; readonly en: string };
}
export interface NumberSetting extends BaseDefinition {
  readonly type: 'number';
  readonly default: number;
  readonly min: number;
  readonly max: number;
  readonly integer: boolean;
  readonly unit?: 'minutes' | 'seconds' | 'count' | 'percent';
}
export interface BooleanSetting extends BaseDefinition { readonly type: 'boolean'; readonly default: boolean }
export interface EnumSetting extends BaseDefinition {
  readonly type: 'enum';
  readonly default: string;
  readonly options: readonly string[];
}
export type SettingDefinition = NumberSetting | BooleanSetting | EnumSetting;

/** A layer's value for one key; an install value may lock it against the owner. */
export interface LayerValue {
  readonly value: unknown;
  readonly locked?: boolean;
}
export interface SettingLayers {
  readonly install?: Readonly<Record<string, LayerValue>>;
  readonly business?: Readonly<Record<string, LayerValue>>;
}

export interface ResolvedSetting {
  readonly key: string;
  readonly value: SettingValue;
  readonly source: SettingLayer;
  readonly locked: boolean;
  /** Layer values that were present but invalid, so they were skipped rather than used. */
  readonly rejected: readonly SettingLayer[];
}

/**
 * Words that name a guardrail. A registry key containing one is refused when the registry is built,
 * so a send limit or a fail-closed policy can never become an owner-tunable setting.
 */
export const GUARDRAIL_KEY_PATTERNS: readonly RegExp[] = [
  /\bsend ledger\b/, /\brate limits?\b/, /\bdedup/, /\bfail (closed|open)\b/, /\bactor\b/, /\bclaim gate\b/,
  /\bconsent\b/, /\bban\b/, /\bmax sends?\b/, /\boutbound budget\b/,
];

/** "sla.maxSendsPerHour" reads as "sla max sends per hour", so the patterns match whole words. */
export const keyWords = (key: string): string =>
  key.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[._-]+/g, ' ').toLowerCase();

export type SettingCheck = { ok: true; value: SettingValue } | { ok: false; error: string };

/** Whether a value is allowed for a setting; the same check guards every layer and every write. */
export function checkSettingValue(definition: SettingDefinition, value: unknown): SettingCheck {
  if (definition.type === 'boolean') {
    return typeof value === 'boolean' ? { ok: true, value } : { ok: false, error: `${definition.key} must be true or false` };
  }
  if (definition.type === 'enum') {
    return typeof value === 'string' && definition.options.includes(value)
      ? { ok: true, value }
      : { ok: false, error: `${definition.key} must be one of ${definition.options.join(', ')}` };
  }
  const fits = typeof value === 'number' && Number.isFinite(value) && value >= definition.min && value <= definition.max &&
    (!definition.integer || Number.isInteger(value));
  return fits
    ? { ok: true, value }
    : { ok: false, error: `${definition.key} must be ${definition.integer ? 'an integer' : 'a number'} between ${definition.min} and ${definition.max}` };
}

export interface SettingsRegistry {
  readonly definitions: readonly SettingDefinition[];
  get(key: string): SettingDefinition | undefined;
  /** The definitions of one group, in declared order, for a generic settings screen. */
  group(name: string): readonly SettingDefinition[];
}

/** Builds a registry, refusing duplicate keys, guardrail keys and defaults that break their own bounds. */
export function createSettingsRegistry(definitions: readonly SettingDefinition[]): SettingsRegistry {
  const byKey = new Map<string, SettingDefinition>();
  for (const definition of definitions) {
    if (!/^[a-z][a-zA-Z0-9]*(\.[a-z][a-zA-Z0-9]*)+$/.test(definition.key)) throw new Error(`Setting key ${definition.key} must be group.name in camelCase`);
    if (byKey.has(definition.key)) throw new Error(`Setting ${definition.key} is declared twice`);
    if (GUARDRAIL_KEY_PATTERNS.some((pattern) => pattern.test(keyWords(definition.key)))) {
      throw new Error(`Setting ${definition.key} names a guardrail; guardrails stay code constants`);
    }
    if (definition.type === 'number' && definition.min > definition.max) throw new Error(`Setting ${definition.key} has min above max`);
    if (!checkSettingValue(definition, definition.default).ok) throw new Error(`Setting ${definition.key} has a default outside its own bounds`);
    byKey.set(definition.key, definition);
  }
  const ordered = [...byKey.values()];
  return {
    definitions: ordered,
    get: (key) => byKey.get(key),
    group: (name) => ordered.filter((definition) => definition.group === name),
  };
}

/** Resolves one setting through its layers. An invalid layer value is skipped and reported. */
export function resolveSetting(definition: SettingDefinition, layers: SettingLayers): ResolvedSetting {
  const rejected: SettingLayer[] = [];
  let value: SettingValue = definition.default;
  let source: SettingLayer = 'default';
  const install = layers.install?.[definition.key];
  const installCheck = install ? checkSettingValue(definition, install.value) : undefined;
  if (installCheck?.ok) {
    value = installCheck.value;
    source = 'install';
  } else if (installCheck) rejected.push('install');
  // A lock holds only with a valid install value behind it, so a broken install value cannot freeze the default.
  const locked = install?.locked === true && installCheck?.ok === true;
  const business = layers.business?.[definition.key];
  if (business && !locked) {
    const businessCheck = checkSettingValue(definition, business.value);
    if (businessCheck.ok) {
      value = businessCheck.value;
      source = 'business';
    } else rejected.push('business');
  }
  return { key: definition.key, value, source, locked, rejected };
}

export type BusinessWrite = { ok: true; value: SettingValue } | { ok: false; error: string; reason: 'unknown' | 'locked' | 'invalid' };

/** Checks an owner's write before it is stored: known key, not locked by the install, within bounds. */
export function checkBusinessWrite(registry: SettingsRegistry, layers: SettingLayers, key: string, value: unknown): BusinessWrite {
  const definition = registry.get(key);
  if (!definition) return { ok: false, error: `Unknown setting ${key}`, reason: 'unknown' };
  if (resolveSetting(definition, { install: layers.install }).locked) {
    return { ok: false, error: `${key} is locked by the install`, reason: 'locked' };
  }
  const check = checkSettingValue(definition, value);
  return check.ok ? check : { ok: false, error: check.error, reason: 'invalid' };
}
